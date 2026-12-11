// The wall-clock span tracer of `vt run --profile`. It runs inside a daemon (loaded by the profiler
// preload) and records where each step's time goes: every instrumented call becomes a span, nested by
// AsyncLocalStorage, and short or synchronous hot calls (hashes, signatures, SQL functions) are folded
// into the nearest open span as per-category counts and self time. Nothing here ever records an
// argument, a return value or an error message: only names, categories, timestamps, counts and the
// short join keys the caller supplies (8 hex characters of a SHA-256 over an id).
//
// Timestamps are microseconds on the host's monotonic clock (process.hrtime), which every process on
// the machine shares, so spans from different daemons line up and match V8 CPU-profile timestamps.
//
// Record lines (one JSON array per line, written by the sink):
//   ["n", nameId, name, cat]                                         a name, once
//   ["r", id, kind, label, nameId, t0, end|null, agg|0]              a root (verb, inbound, boot, bg)
//   ["s", id, parent, root, nameId, t0, dur, agg|0]                  a span
//   ["i", id, parent, root, nameId, segments, agg|0]                 an iterator span: busy [t0, dur] segments
//   ["a", id, parent]                                                a folded span that had emitted children
//   ["k", id, key, peer8|""]                                         a join key on span id
//   ["m", meta]                                                      process meta (written first)
//   ["u", agg]                                                       leaf time with no open span (cumulative)

import { AsyncLocalStorage } from 'node:async_hooks'
import { performance } from 'node:perf_hooks'

export type RootKind = 'verb' | 'inbound' | 'boot' | 'bg'

/** cat -> [count, self microseconds] */
export type Agg = Record<string, [number, number]>

export interface Span {
  readonly id: number
  readonly parent: Span | null
  readonly root: Span
  readonly nameId: number
  readonly t0: number
  end: number
  agg: Agg | null
  emitted: boolean
  hasEmittedChild: boolean
  /** Roots only. */
  kind?: RootKind
  label?: string
  /** Iterator spans: busy segments. */
  segs?: number[][]
}

export interface TracerSink {
  write (line: string): void
}

export interface TracerOptions {
  sink: TracerSink
  label: string
  /** Spans shorter than this (µs) fold into their parent; roots always emit. */
  foldUs?: number
  /** Overridable clock (µs), for tests. */
  nowUs?: () => number
}

export const DEFAULT_FOLD_US = 50
/** Iterator spans keep at most this many segments; past it the gaps are closed. */
export const MAX_SEGMENTS = 64
/** Segments closer than this (µs) merge. */
export const SEGMENT_MERGE_US = 100

/** µs on the host monotonic clock: performance.now() offset onto process.hrtime once. */
export function hostClockUs (): () => number {
  const hr0 = Number(process.hrtime.bigint() / 1000n)
  const pn0 = performance.now()
  return () => hr0 + Math.round((performance.now() - pn0) * 1000)
}

const KEY_RE = /^[0-9a-f]{8}$/
const PEER8_RE = /^[A-Za-z0-9_-]{8}$/
const NAME_RE = /^[A-Za-z0-9_.:<>/#$@ -]{1,120}$/
const CAT_RE = /^[a-z0-9.]{1,32}$/

export class Tracer {
  readonly als = new AsyncLocalStorage<Span>()
  readonly label: string
  readonly nowUs: () => number
  private readonly sink: TracerSink
  private readonly foldUs: number
  private nextId = 1
  private readonly names = new Map<string, number>()
  private readonly nameCats: string[] = []
  private readonly leafStack: number[] = []
  private unscoped: Agg = {}
  private unscopedDirty = false
  /** Counters for the self-check line in the report. */
  readonly stats = { spans: 0, folded: 0, roots: 0, leaves: 0, iterators: 0, dropped: 0 }

  constructor (opts: TracerOptions) {
    this.sink = opts.sink
    this.label = opts.label
    this.foldUs = opts.foldUs ?? DEFAULT_FOLD_US
    this.nowUs = opts.nowUs ?? hostClockUs()
  }

  meta (meta: Record<string, unknown>): void {
    this.put(['m', meta])
  }

  /** The interned id of a span name; the name and category are written once. */
  nameId (name: string, cat: string): number {
    const key = `${cat}\u0000${name}`
    let id = this.names.get(key)
    if (id === undefined) {
      id = this.names.size + 1
      this.names.set(key, id)
      this.nameCats[id] = cat
      const safeName = NAME_RE.test(name) ? name : name.replace(/[^A-Za-z0-9_.:<>/#$@ -]/g, '_').slice(0, 120) || '_'
      const safeCat = CAT_RE.test(cat) ? cat : 'other'
      this.put(['n', id, safeName, safeCat])
    }
    return id
  }

  current (): Span | undefined {
    return this.als.getStore()
  }

  /** True while a synchronous leaf is on the stack: anything called inside it is a leaf too. */
  inLeaf (): boolean {
    return this.leafStack.length > 0
  }

  /** Starts a root that ignores the caller's context (a verb, an inbound request, a boot). */
  startRoot (kind: RootKind, label: string, nameId: number): Span {
    const id = this.nextId++
    const span = { id, parent: null, nameId, t0: this.nowUs(), end: -1, agg: null, emitted: false, hasEmittedChild: false, kind, label } as unknown as Span
    ;(span as { root: Span }).root = span
    this.stats.roots++
    return span
  }

  /** A child of the current span, or a `bg` root when nothing is open. */
  startSpan (nameId: number): Span {
    const parent = this.als.getStore()
    if (parent === undefined) return this.startRoot('bg', this.label, nameId)
    const id = this.nextId++
    return { id, parent, root: parent.root, nameId, t0: this.nowUs(), end: -1, agg: null, emitted: false, hasEmittedChild: false }
  }

  /** A child of `parent` that started at `t0` (a timer wait, recorded when it fires). */
  childAt (parent: Span, nameId: number, t0: number): Span {
    const id = this.nextId++
    return { id, parent, root: parent.root, nameId, t0, end: -1, agg: null, emitted: false, hasEmittedChild: false }
  }

  /** Ends a span: a root always emits; a short span folds into its parent's aggregate. */
  endSpan (span: Span): void {
    if (span.end >= 0) return
    const end = this.nowUs()
    span.end = end
    if (span.parent === null) {
      this.emitRoot(span)
      return
    }
    const dur = end - span.t0
    const isIter = span.segs !== undefined
    if (!isIter && dur < this.foldUs && !span.hasEmittedChild) {
      // the parent may have ended already (a callback that outlived its span): its record is written,
      // so the time goes to the nearest open ancestor, or to the no-open-span bucket
      const host = this.openHost(span.parent)
      const cats: Array<[string, number, number]> = [[this.nameCats[span.nameId] ?? 'other', 1, dur]]
      if (span.agg !== null) for (const [cat, [n, us]] of Object.entries(span.agg)) cats.push([cat, n, us])
      for (const [cat, n, us] of cats) {
        if (host !== undefined) this.addAgg(host, cat, us, n, true)
        else this.addUnscoped(cat, us, n)
      }
      this.stats.folded++
      return
    }
    this.emitSpan(span)
  }

  /** Marks the root's end without emitting (an inbound root whose handler returned before its work). */
  private emitRoot (span: Span): void {
    span.emitted = true
    this.put(['r', span.id, span.kind, span.label, span.nameId, span.t0, span.end >= 0 ? span.end : null, span.agg ?? 0])
  }

  private emitSpan (span: Span): void {
    span.emitted = true
    const parent = span.parent as Span
    parent.hasEmittedChild = true
    if (span.segs !== undefined) {
      this.stats.iterators++
      this.put(['i', span.id, parent.id, span.root.id, span.nameId, span.segs, span.agg ?? 0])
    } else {
      this.stats.spans++
      this.put(['s', span.id, parent.id, span.root.id, span.nameId, span.t0, span.end - span.t0, span.agg ?? 0])
    }
    // a folded ancestor that already ended will never write its alias: write it now
    let a: Span | null = parent
    while (a !== null && a.parent !== null && a.end >= 0 && !a.emitted) {
      a.emitted = true
      this.put(['a', a.id, a.parent.id])
      a.parent.hasEmittedChild = true
      a = a.parent
    }
  }

  /** The nearest span from `span` up that has not ended (an ended span's record is already written). */
  private openHost (span: Span | undefined): Span | undefined {
    let s: Span | null | undefined = span
    while (s !== undefined && s !== null && s.end >= 0) s = s.parent
    return s ?? undefined
  }

  private addUnscoped (cat: string, us: number, n: number): void {
    const cell = this.unscoped[cat]
    if (cell === undefined) this.unscoped[cat] = [n, us]
    else {
      cell[0] += n
      cell[1] += us
    }
    this.unscopedDirty = true
  }

  addAgg (span: Span, cat: string, us: number, n = 1, merge = false): void {
    const agg = span.agg ?? (span.agg = {})
    const cell = agg[cat]
    if (cell === undefined) agg[cat] = [n, us]
    else {
      cell[0] += n
      cell[1] += us
    }
    if (!merge) this.stats.leaves++
  }

  /** A join key (8 hex characters) and the remote peer's last 8 characters, on a span. */
  key (span: Span, key: string, peer8 = ''): void {
    if (!KEY_RE.test(key)) return
    this.put(['k', span.id, key, PEER8_RE.test(peer8) ? peer8 : ''])
  }

  /**
   * Runs `fn` as a synchronous leaf of `cat`: its self time (minus nested leaves) goes into the open
   * span's aggregate. Anything `fn` returns, a promise included, is passed through untouched.
   */
  leaf<T> (cat: string, fn: (...a: any[]) => T, self: unknown, args: ArrayLike<unknown>): T {
    const stack = this.leafStack
    stack.push(0)
    const t0 = this.nowUs()
    try {
      return Reflect.apply(fn, self, args)
    } finally {
      const dur = this.nowUs() - t0
      const nested = stack.pop() as number
      if (stack.length > 0) stack[stack.length - 1] = (stack[stack.length - 1] as number) + dur
      const host = this.openHost(this.als.getStore())
      const own = Math.max(0, dur - nested)
      if (host !== undefined) this.addAgg(host, cat, own)
      else {
        this.addUnscoped(cat, own, 1)
        this.stats.leaves++
      }
    }
  }

  /** Runs `fn` inside a new span; a returned promise ends the span when it settles. */
  span<T> (nameId: number, fn: (...a: any[]) => T, self: unknown, args: ArrayLike<unknown>, onSpan?: (s: Span) => void): T {
    if (this.leafStack.length > 0) return this.leaf(this.nameCats[nameId] ?? 'other', fn, self, args)
    const span = this.startSpan(nameId)
    if (onSpan !== undefined) {
      try {
        onSpan(span)
      } catch {
        // a key failure never changes the call
      }
    }
    return this.runIn(span, fn, self, args)
  }

  /** Runs `fn` as a new root (ignoring the caller's context). */
  root<T> (kind: RootKind, label: string, nameId: number, fn: (...a: any[]) => T, self: unknown, args: ArrayLike<unknown>, onSpan?: (s: Span) => void): T {
    const span = this.startRoot(kind, label, nameId)
    if (onSpan !== undefined) {
      try {
        onSpan(span)
      } catch {
        // a key failure never changes the call
      }
    }
    return this.runIn(span, fn, self, args)
  }

  private runIn<T> (span: Span, fn: (...a: any[]) => T, self: unknown, args: ArrayLike<unknown>): T {
    let result: T
    try {
      result = this.als.run(span, () => Reflect.apply(fn, self, args) as T)
    } catch (e) {
      this.endSpan(span)
      throw e
    }
    if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
      const end = (): void => this.endSpan(span)
      if (result instanceof Promise && result.constructor === Promise) {
        // chained, so an unhandled rejection stays unhandled
        return result.then((v) => {
          end()
          return v
        }, (e: unknown) => {
          end()
          throw e
        }) as T
      }
      try {
        ;(result as unknown as PromiseLike<unknown>).then(end, end)
      } catch {
        end()
      }
      return result
    }
    if (result !== null && typeof result === 'object' && typeof (result as { next?: unknown }).next === 'function' &&
      typeof (result as Record<symbol, unknown>)[Symbol.asyncIterator] === 'function') {
      return this.iterate(span, result as unknown as AsyncIterator<unknown>) as T
    }
    this.endSpan(span)
    return result
  }

  /**
   * Turns a span around an async iterator into an iterator span: only the time inside next(), return()
   * and throw() counts (as busy segments), each run in the span's context so the work it pulls (reads,
   * SQL functions) nests under it. The span ends when the iterator finishes, throws or is returned.
   */
  iterate<T> (span: Span, it: AsyncIterator<T>): AsyncIterableIterator<T> {
    span.segs = []
    const segs = span.segs
    let open = true
    const close = (): void => {
      if (!open) return
      open = false
      this.endSpan(span)
    }
    const step = (method: 'next' | 'return' | 'throw', arg: unknown): Promise<IteratorResult<T>> => {
      const fn = (it as unknown as Record<string, ((v?: unknown) => Promise<IteratorResult<T>>) | undefined>)[method]
      if (typeof fn !== 'function') {
        close()
        if (method === 'throw') return Promise.reject(arg)
        return Promise.resolve({ done: true, value: arg as T })
      }
      const t0 = this.nowUs()
      const record = (): void => {
        const t1 = this.nowUs()
        const last = segs[segs.length - 1]
        if (last !== undefined && t0 - ((last[0] as number) + (last[1] as number)) < SEGMENT_MERGE_US) last[1] = t1 - (last[0] as number)
        else if (segs.length >= MAX_SEGMENTS && last !== undefined) last[1] = t1 - (last[0] as number)
        else segs.push([t0, t1 - t0])
      }
      let p: Promise<IteratorResult<T>>
      try {
        p = this.als.run(span, () => Reflect.apply(fn, it, [arg]))
      } catch (e) {
        record()
        close()
        throw e
      }
      return Promise.resolve(p).then((r) => {
        record()
        if (r.done === true || method !== 'next') close()
        return r
      }, (e: unknown) => {
        record()
        close()
        throw e
      })
    }
    const wrapped: AsyncIterableIterator<T> = {
      next: (v?: unknown) => step('next', v),
      return: (v?: unknown) => step('return', v),
      throw: (e?: unknown) => step('throw', e),
      [Symbol.asyncIterator] () {
        return wrapped
      }
    }
    return wrapped
  }

  /** Writes the leaf time that had no open span (cumulative; the last line wins). */
  flushUnscoped (): void {
    if (!this.unscopedDirty) return
    this.unscopedDirty = false
    this.put(['u', this.unscoped])
  }

  private put (rec: unknown[]): void {
    try {
      this.sink.write(JSON.stringify(rec) + '\n')
    } catch {
      this.stats.dropped++
    }
  }
}
