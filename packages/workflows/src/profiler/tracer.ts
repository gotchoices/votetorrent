// The wall-clock span tracer shared by `vt run --profile` (Node daemons) and the on-device profiler
// (Hermes, both apps). It records where each step's time goes: every instrumented call becomes a span,
// nested by an async-context store (Node: AsyncLocalStorage; Hermes: the Promise-chain store in
// promise-context.ts), and short or synchronous hot calls (hashes, signatures, SQL functions) are folded
// into the nearest open span as per-category counts and self time. Nothing here ever records an
// argument, a return value or an error message: only names, categories, timestamps, counts and the
// short join keys the caller supplies (8 hex characters of a SHA-256 over an id).
//
// Timestamps are microseconds on a monotonic clock the caller supplies. On the host it is process.hrtime,
// which every process on the machine shares, so spans from different daemons line up and match V8
// CPU-profile timestamps; on a device it is performance.now(), mapped to wall time by the meta record.
//
// This file is portable: no Node builtin, no react-native import (the workflows purity guard checks).
//
// Record lines (one JSON array per line, written by the sink):
//   ["n", nameId, name, cat]                                         a name, once
//   ["r", id, kind, label, nameId, t0, end|null, agg|0]              a root (verb, inbound, boot, bg)
//   ["s", id, parent, root, nameId, t0, dur, agg|0]                  a span
//   ["i", id, parent, root, nameId, segments, agg|0]                 an iterator span: busy [t0, dur] segments
//   ["a", id, parent]                                                a folded span that had emitted children
//   ["k", id, key, peer8|""]                                         a join key on span id
//   ["m", meta]                                                      process meta (written first)
//   ["u", agg, tUs]                                                  leaf time with no open span (cumulative, as of tUs)
//   ["x", tUs, {p, gc, gcn, stall, lag, heap, conn}]                 a device runtime sample (device.ts)
//   ["h", tUs, {"<rootNameId>|<cat>|<nameId>[|a]": Hist}, {root: n}]  per-call histograms of leaves and
//                                                                    folded spans (|a: an async crypto call's
//                                                                    time to settle), and the context-carrying
//                                                                    callbacks per step (cumulative; last wins)
//   ["c", {...}]                                                     the profiler's own per-call cost
//                                                                    (calibrate(), written once)
//
// Format v2 (meta.v === 2) adds, all backward compatible with v1 readers:
//   - a trailing 1 on an `r`, `s` or `i` record whose call threw or rejected (no error text, ever);
//   - a third element on an agg cell: [count, self µs, threw] when any folded call threw;
//   - the `h` and `c` records.
// A call that threw is not necessarily a failure of the step: libraries throw for control flow (a
// timeout raced against a reply, a probe that finds nothing). The report says "threw", never "failed".

export type RootKind = 'verb' | 'inbound' | 'boot' | 'bg'

// Captured when this module loads, before the profiler wraps JSON.stringify as a codec leaf
// (patches.ts installGlobalCodecs): the tracer's own record writing is profiler time, never app time.
const rawStringify: (v: unknown) => string = JSON.stringify.bind(JSON)

/** The async-context store the tracer nests spans by: AsyncLocalStorage has this shape. */
export interface SpanStore {
  getStore (): Span | undefined
  run<R> (store: Span, fn: () => R): R
}

/** cat -> [count, self microseconds, threw?] */
export type Agg = Record<string, [number, number] | [number, number, number]>

/**
 * A histogram of per-call durations (µs) and, for sized categories, byte lengths. `b` and `sb` map a
 * bucket index to a count; bucket i holds values in [2^(i/4), 2^((i+1)/4)), so about ±9% around its
 * midpoint, and index -1 holds zero. min and max are exact.
 */
export interface Hist {
  n: number
  lo: number
  hi: number
  b: Record<string, number>
  /** Sized categories: total input and output bytes, and the size histogram of the input. */
  bi?: number
  bo?: number
  sb?: Record<string, number>
  /** Calls that threw. */
  f?: number
}

/** The histogram line is written at most this often (µs), except on a forced flush. */
export const HIST_FLUSH_US = 10_000_000

/** Buckets per doubling. */
export const HIST_STEPS = 4

/** The histogram bucket of a value: -1 for zero or less. */
export function histBucket (v: number): number {
  return v <= 0 ? -1 : Math.floor(Math.log2(v) * HIST_STEPS)
}

/** The midpoint of a bucket (geometric), 0 for the zero bucket. */
export function bucketMid (i: number): number {
  return i < 0 ? 0 : Math.pow(2, (i + 0.5) / HIST_STEPS)
}

/** Categories whose leaves record byte lengths: crypto, encode/decode, key-value storage. */
export const SIZED_CAT_RE = /^(crypto|codec|kv)(\.|$)/

/** The byte length of a value, if it is bytes (a typed array, ArrayBuffer or Uint8ArrayList) or a string. */
export function byteLengthOf (v: unknown): number | undefined {
  try {
    if (typeof v === 'string') return v.length
    if (v === null || typeof v !== 'object') return undefined
    if (ArrayBuffer.isView(v)) return v.byteLength
    if (v instanceof ArrayBuffer) return v.byteLength
    const bl = (v as { byteLength?: unknown }).byteLength
    if (typeof bl === 'number' && typeof (v as { subarray?: unknown }).subarray === 'function') return bl
    return undefined
  } catch {
    return undefined
  }
}

export interface Span {
  readonly id: number
  readonly parent: Span | null
  readonly root: Span
  /** Settable until the span ends: a call named by its outcome (relays.ts) is renamed when it settles. */
  nameId: number
  readonly t0: number
  end: number
  agg: Agg | null
  emitted: boolean
  hasEmittedChild: boolean
  /** The call threw or rejected. */
  failed?: boolean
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
  /** The monotonic clock, µs. */
  nowUs: () => number
  /** The async-context store. */
  store: SpanStore
}

export const DEFAULT_FOLD_US = 50
/** Iterator spans keep at most this many segments; past it the gaps are closed. */
export const MAX_SEGMENTS = 64
/** Segments closer than this (µs) merge. */
export const SEGMENT_MERGE_US = 100

const KEY_RE = /^[0-9a-f]{8}$/
const PEER8_RE = /^[A-Za-z0-9_-]{8}$/
const NAME_RE = /^[A-Za-z0-9_.:<>/#$@ -]{1,120}$/
const CAT_RE = /^[a-z0-9.]{1,32}$/

export class Tracer {
  readonly als: SpanStore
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
  /** root name id -> "cat|nameId" -> histogram (root 0 = no open span; nameId 0 = an unnamed leaf) */
  private readonly hists = new Map<number, Map<string, Hist>>()
  private histDirty = false
  private lastHistUs = -Infinity
  private readonly sizedCats = new Map<string, boolean>()
  /** root name id -> context-carrying thens and timer callbacks (promise-context onCarry) */
  private readonly carried = new Map<number, number>()
  /** Counters for the self-check line in the report. */
  readonly stats = { spans: 0, folded: 0, roots: 0, leaves: 0, iterators: 0, dropped: 0 }

  constructor (opts: TracerOptions) {
    this.sink = opts.sink
    this.label = opts.label
    this.foldUs = opts.foldUs ?? DEFAULT_FOLD_US
    this.nowUs = opts.nowUs
    this.als = opts.store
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
      const ownCat = this.nameCats[span.nameId] ?? 'other'
      const cats: Array<[string, number, number, number]> = [[ownCat, 1, dur, span.failed === true ? 1 : 0]]
      if (span.agg !== null) for (const [cat, cell] of Object.entries(span.agg)) cats.push([cat, cell[0], cell[1], cell[2] ?? 0])
      for (const [cat, n, us, f] of cats) {
        if (host !== undefined) this.addAgg(host, cat, us, n, true, f)
        else this.addUnscoped(cat, us, n, f)
      }
      this.record(host, ownCat, span.nameId, dur, span.failed === true)
      this.stats.folded++
      return
    }
    this.emitSpan(span)
  }

  /** Marks the root's end without emitting (an inbound root whose handler returned before its work). */
  private emitRoot (span: Span): void {
    span.emitted = true
    const rec: unknown[] = ['r', span.id, span.kind, span.label, span.nameId, span.t0, span.end >= 0 ? span.end : null, span.agg ?? 0]
    if (span.failed === true) rec.push(1)
    this.put(rec)
  }

  private emitSpan (span: Span): void {
    span.emitted = true
    const parent = span.parent as Span
    parent.hasEmittedChild = true
    if (span.segs !== undefined) {
      this.stats.iterators++
      const rec: unknown[] = ['i', span.id, parent.id, span.root.id, span.nameId, span.segs, span.agg ?? 0]
      if (span.failed === true) rec.push(1)
      this.put(rec)
    } else {
      this.stats.spans++
      const rec: unknown[] = ['s', span.id, parent.id, span.root.id, span.nameId, span.t0, span.end - span.t0, span.agg ?? 0]
      if (span.failed === true) rec.push(1)
      this.put(rec)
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

  private addUnscoped (cat: string, us: number, n: number, threw = 0): void {
    addCell(this.unscoped, cat, n, us, threw)
    this.unscopedDirty = true
  }

  addAgg (span: Span, cat: string, us: number, n = 1, merge = false, threw = 0): void {
    addCell(span.agg ?? (span.agg = {}), cat, n, us, threw)
    if (!merge) this.stats.leaves++
  }

  /** Counts one context-carrying callback against the span's step (the promise-context store calls it). */
  carry (span: Span): void {
    const id = span.root.nameId
    this.carried.set(id, (this.carried.get(id) ?? 0) + 1)
    this.histDirty = true
  }

  /** Whether leaves of `cat` record byte lengths. */
  isSized (cat: string): boolean {
    let v = this.sizedCats.get(cat)
    if (v === undefined) {
      v = SIZED_CAT_RE.test(cat)
      this.sizedCats.set(cat, v)
    }
    return v
  }

  /** Adds one call to the histogram of (host's root, cat, the call's name id or 0 when unnamed). */
  private record (host: Span | undefined, cat: string, nameId: number, us: number, threw: boolean, bytesIn?: number, bytesOut?: number, settle = false): void {
    const rootId = host === undefined ? 0 : host.root.nameId
    let byCat = this.hists.get(rootId)
    if (byCat === undefined) {
      byCat = new Map()
      this.hists.set(rootId, byCat)
    }
    const key = settle ? `${cat}|${nameId}|a` : `${cat}|${nameId}`
    let h = byCat.get(key)
    if (h === undefined) {
      h = { n: 0, lo: us, hi: us, b: {} }
      byCat.set(key, h)
    }
    h.n++
    if (us < h.lo) h.lo = us
    if (us > h.hi) h.hi = us
    const k = histBucket(us)
    h.b[k] = (h.b[k] ?? 0) + 1
    if (threw) h.f = (h.f ?? 0) + 1
    if (bytesIn !== undefined) {
      h.bi = (h.bi ?? 0) + bytesIn
      const sb = h.sb ?? (h.sb = {})
      const sk = histBucket(bytesIn)
      sb[sk] = (sb[sk] ?? 0) + 1
    }
    if (bytesOut !== undefined) h.bo = (h.bo ?? 0) + bytesOut
    this.histDirty = true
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
  leaf<T> (cat: string, fn: (...a: any[]) => T, self: unknown, args: ArrayLike<unknown>, nameId = 0): T {
    const stack = this.leafStack
    stack.push(0)
    const t0 = this.nowUs()
    let threw = true
    let result: T | undefined
    let host: Span | undefined
    try {
      result = Reflect.apply(fn, self, args) as T
      threw = false
    } finally {
      const dur = this.nowUs() - t0
      const nested = stack.pop() as number
      if (stack.length > 0) stack[stack.length - 1] = (stack[stack.length - 1] as number) + dur
      host = this.openHost(this.als.getStore())
      const own = Math.max(0, dur - nested)
      const f = threw ? 1 : 0
      if (host !== undefined) this.addAgg(host, cat, own, 1, false, f)
      else {
        this.addUnscoped(cat, own, 1, f)
        this.stats.leaves++
      }
      // measured after the clock stopped: the length reads are profiler time, not the call's
      if (this.isSized(cat)) {
        let bin = 0
        let seen = false
        for (let i = 0; i < args.length; i++) {
          const l = byteLengthOf(args[i])
          if (l !== undefined) {
            bin += l
            seen = true
          }
        }
        this.record(host, cat, nameId, own, threw, seen ? bin : undefined, threw ? undefined : byteLengthOf(result))
      } else this.record(host, cat, nameId, own, threw)
    }
    // An async crypto call (WebCrypto subtle, a native async hash) returns quickly and does its work
    // off the JS thread: the leaf above is its JS time only. Its time to settle is recorded apart, as
    // the `<cat>|<nameId>|a` histogram, so the report can show both. Chained like runIn, so an
    // unhandled rejection stays unhandled and the value is the original's.
    if (result instanceof Promise && result.constructor === Promise && cat.startsWith('crypto')) {
      const settleHost = host
      const t1 = t0
      const done = (failed: boolean): void => {
        try {
          this.recordSettle(settleHost, cat, nameId, this.nowUs() - t1, failed)
        } catch {
          // never change the call
        }
      }
      return result.then((v) => {
        done(false)
        return v
      }, (e: unknown) => {
        done(true)
        throw e
      }) as T
    }
    return result as T
  }

  /** Adds an async crypto call's time to settle to its `|a` histogram. */
  private recordSettle (host: Span | undefined, cat: string, nameId: number, us: number, failed: boolean): void {
    this.record(host, cat, nameId, us, failed, undefined, undefined, true)
  }

  /** Runs `fn` inside a new span; a returned promise ends the span when it settles. */
  span<T> (nameId: number, fn: (...a: any[]) => T, self: unknown, args: ArrayLike<unknown>, onSpan?: (s: Span) => void): T {
    if (this.leafStack.length > 0) return this.leaf(this.nameCats[nameId] ?? 'other', fn, self, args, nameId)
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
      span.failed = true
      this.endSpan(span)
      throw e
    }
    if (result !== null && typeof result === 'object' && typeof (result as { then?: unknown }).then === 'function') {
      const end = (): void => this.endSpan(span)
      const fail = (): void => {
        span.failed = true
        this.endSpan(span)
      }
      if (result instanceof Promise && result.constructor === Promise) {
        // chained, so an unhandled rejection stays unhandled
        return result.then((v) => {
          end()
          return v
        }, (e: unknown) => {
          fail()
          throw e
        }) as T
      }
      try {
        ;(result as unknown as PromiseLike<unknown>).then(end, fail)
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
        span.failed = true
        close()
        throw e
      }
      return Promise.resolve(p).then((r) => {
        record()
        if (r.done === true || method !== 'next') close()
        return r
      }, (e: unknown) => {
        record()
        span.failed = true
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

  /** A device runtime sample (GC, stalls, heap) at `tUs`: numbers only. */
  metric (tUs: number, values: Record<string, number>): void {
    const clean: Record<string, number> = {}
    for (const [k, v] of Object.entries(values)) if (/^[a-z]{1,8}$/.test(k) && Number.isFinite(v)) clean[k] = v
    this.put(['x', tUs, clean])
  }

  /**
   * Writes the leaf time that had no open span and, at most every HIST_FLUSH_US unless `force`, the
   * histograms (both cumulative; the last line wins). The histogram line is large, so a run that is
   * flushed every second still writes it only every 10 s; the final flush forces it.
   */
  flushUnscoped (force = false): void {
    if (this.unscopedDirty) {
      this.unscopedDirty = false
      this.put(['u', this.unscoped, this.nowUs()])
    }
    this.flushHists(force)
  }

  /** Writes the histograms (cumulative; the last `h` line wins). */
  flushHists (force = false): void {
    if (!this.histDirty) return
    const now = this.nowUs()
    if (!force && now - this.lastHistUs < HIST_FLUSH_US) return
    this.lastHistUs = now
    this.histDirty = false
    const out: Record<string, Hist> = {}
    for (const [rootId, byCat] of this.hists) for (const [cat, h] of byCat) out[`${rootId}|${cat}`] = h
    this.put(['h', now, out, Object.fromEntries(this.carried)])
  }

  /** Writes the calibration record (calibrate.ts). Numbers only. */
  calibration (values: Record<string, number>): void {
    const clean: Record<string, number> = {}
    for (const [k, v] of Object.entries(values)) if (/^[a-zA-Z]{1,24}$/.test(k) && Number.isFinite(v)) clean[k] = v
    this.put(['c', clean])
  }

  private put (rec: unknown[]): void {
    try {
      this.sink.write(rawStringify(rec) + '\n')
    } catch {
      this.stats.dropped++
    }
  }
}

function addCell (agg: Agg, cat: string, n: number, us: number, threw: number): void {
  const cell = agg[cat]
  if (cell === undefined) agg[cat] = threw > 0 ? [n, us, threw] : [n, us]
  else {
    cell[0] += n
    cell[1] += us
    if (threw > 0) (cell as number[])[2] = ((cell as number[])[2] ?? 0) + threw
  }
}
