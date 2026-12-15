// The profiler's own cost, measured on the machine it runs on (P8a of the mobile profiling plan). At
// install the profiler times a no-op called bare and called through each kind of wrapper, on a
// private tracer whose records go nowhere, and writes the per-call differences as one `c` record. The
// report multiplies them by each step's counts (leaves, folded and emitted spans, context-carrying
// callbacks) and shows the profiler's share of the step next to the step's time. Nothing is ever
// subtracted from a measured time: the overhead is a separate, labelled estimate.
//
// Every value is nanoseconds per call (an integer), the minimum over `rounds` rounds of `iterations`
// calls, so a GC or an interrupt in one round does not inflate it. `calUs` is how long calibration
// itself took, so the startup report can show it apart from the app's start.
//
// Portable: no Node builtin, no react-native import.

import type { PromiseContextStore } from './promise-context.js'
import { Tracer, type Span, type SpanStore } from './tracer.js'
import { wrapFunction } from './wrap.js'

export interface CalibrationOptions {
  nowUs: () => number
  iterations?: number
  rounds?: number
}

export const CALIBRATION_ITERATIONS = 2000
export const CALIBRATION_ROUNDS = 3

/** A synchronous store for the private tracer: it never touches the process's real context. */
function syncStore (): SpanStore {
  let cur: Span | undefined
  return {
    getStore: () => cur,
    run<R> (span: Span, fn: () => R): R {
      const prev = cur
      cur = span
      try {
        return fn()
      } finally {
        cur = prev
      }
    }
  }
}

// the measured callees: tiny, with a result the loop keeps, so nothing is optimised away
function noop (this: unknown, x: unknown): unknown {
  return x
}
function bytesOut (this: unknown, x: Uint8Array): Uint8Array {
  return x
}

/** ns per call of `body`, minimum over rounds. `body` runs `n` calls itself and returns a sink value. */
function timeLoop (nowUs: () => number, n: number, rounds: number, body: (n: number) => unknown): number {
  let best = Infinity
  let keep: unknown
  for (let r = 0; r < rounds; r++) {
    const t0 = nowUs()
    keep = body(n)
    const dt = nowUs() - t0
    if (dt < best) best = dt
  }
  if (keep === Symbol.for('never')) throw new Error('unreachable')
  return (best * 1000) / n
}

/**
 * The synchronous part: clock read, bare call, and the leaf, sized-leaf, folded-span and
 * emitted-span wrappers. Each wrapper value is the extra cost over the bare call.
 */
export function calibrateSync (opts: CalibrationOptions): Record<string, number> {
  const t0 = opts.nowUs()
  const n = opts.iterations ?? CALIBRATION_ITERATIONS
  const rounds = opts.rounds ?? CALIBRATION_ROUNDS
  const nowUs = opts.nowUs
  let lines = 0
  const sink = {
    write (line: string) {
      lines += line.length > 0 ? 1 : 0
    }
  }
  const store = syncStore()
  const folding = new Tracer({ sink, label: 'calibrate', nowUs, store })
  const emitting = new Tracer({ sink, label: 'calibrate', nowUs, store, foldUs: 0 })
  const leaf = wrapFunction(folding, noop, { name: 'cal.leaf', cat: 'cal', mode: 'leaf' })
  const sized = wrapFunction(folding, bytesOut, { name: 'cal.sized', cat: 'crypto.cal', mode: 'leaf' })
  const folded = wrapFunction(folding, noop, { name: 'cal.fold', cat: 'cal' })
  const emitted = wrapFunction(emitting, noop, { name: 'cal.emit', cat: 'cal' })
  const foldParent = folding.startRoot('bg', 'calibrate', folding.nameId('cal.root', 'bg'))
  const emitParent = emitting.startRoot('bg', 'calibrate', emitting.nameId('cal.root', 'bg'))
  const buf = new Uint8Array(32)

  const clock = timeLoop(nowUs, n, rounds, (k) => {
    let s = 0
    for (let i = 0; i < k; i++) s += nowUs()
    return s
  })
  const bare = timeLoop(nowUs, n, rounds, (k) => {
    let r: unknown
    for (let i = 0; i < k; i++) r = noop.call(undefined, i)
    return r
  })
  const bareBytes = timeLoop(nowUs, n, rounds, (k) => {
    let r: unknown
    for (let i = 0; i < k; i++) r = bytesOut.call(undefined, buf)
    return r
  })
  const inSpan = (parent: Span, fn: (k: number) => unknown) => (k: number) => store.run(parent, () => fn(k))
  const leafNs = timeLoop(nowUs, n, rounds, inSpan(foldParent, (k) => {
    let r: unknown
    for (let i = 0; i < k; i++) r = leaf.call(undefined, i)
    return r
  }))
  const sizedNs = timeLoop(nowUs, n, rounds, inSpan(foldParent, (k) => {
    let r: unknown
    for (let i = 0; i < k; i++) r = sized.call(undefined, buf)
    return r
  }))
  const foldNs = timeLoop(nowUs, n, rounds, inSpan(foldParent, (k) => {
    let r: unknown
    for (let i = 0; i < k; i++) r = folded.call(undefined, i)
    return r
  }))
  const emitNs = timeLoop(nowUs, n, rounds, inSpan(emitParent, (k) => {
    let r: unknown
    for (let i = 0; i < k; i++) r = emitted.call(undefined, i)
    return r
  }))
  const pos = (v: number): number => Math.max(0, Math.round(v))
  return {
    iterations: n,
    rounds,
    clockNs: pos(clock),
    bareNs: pos(bare),
    leafNs: pos(leafNs - bare),
    sizedLeafNs: pos(sizedNs - bareBytes),
    foldNs: pos(foldNs - bare),
    emitNs: pos(emitNs - bare),
    calLines: lines,
    calUs: pos(opts.nowUs() - t0)
  }
}

/**
 * The asynchronous part (devices only): the extra cost of a `then` that carries a span through the
 * Promise-chain store, against the same `then` with no span open. The store's per-step counter is
 * switched off meanwhile, so calibration never counts against a real step.
 */
export async function calibrateThen (store: PromiseContextStore, nowUs: () => number, n = CALIBRATION_ITERATIONS, rounds = CALIBRATION_ROUNDS): Promise<Record<string, number>> {
  const fake = { id: -1, parent: null, nameId: -1, t0: 0, end: -1, agg: null, emitted: true, hasEmittedChild: false } as unknown as Span
  ;(fake as { root: Span }).root = fake
  const saved = store.onCarry
  store.onCarry = undefined
  const once = async (carry: boolean): Promise<number> => {
    const t0 = nowUs()
    // a counter, not Promise.all: Promise.all's own internal thens would be carried too
    const run = (): Promise<unknown> => new Promise<void>((resolve) => {
      let left = n
      const done = (): void => {
        left--
        if (left === 0) resolve()
      }
      const p = Promise.resolve(0)
      for (let i = 0; i < n; i++) void p.then(done)
    })
    await (carry ? store.run(fake, run) : run())
    return nowUs() - t0
  }
  try {
    let plain = Infinity
    let carried = Infinity
    for (let r = 0; r < rounds; r++) {
      plain = Math.min(plain, await once(false))
      carried = Math.min(carried, await once(true))
    }
    return { thenNs: Math.max(0, Math.round(((carried - plain) * 1000) / n)) }
  } finally {
    store.onCarry = saved
  }
}
