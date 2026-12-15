// The Node side of the span tracer of `vt run --profile`: the portable tracer
// (@votetorrent/workflows/profiler, shared with the on-device profiler) bound to AsyncLocalStorage and
// the host's monotonic clock (process.hrtime), which every process on the machine shares, so spans from
// different daemons line up and match V8 CPU-profile timestamps. The record format is documented in the
// shared tracer.

import { AsyncLocalStorage } from 'node:async_hooks'
import { performance } from 'node:perf_hooks'
import { Tracer as PortableTracer, type Span, type TracerOptions as PortableOptions } from '@votetorrent/workflows/profiler'

export { DEFAULT_FOLD_US, MAX_SEGMENTS, SEGMENT_MERGE_US } from '@votetorrent/workflows/profiler'
export type { Agg, RootKind, Span, SpanStore, TracerSink } from '@votetorrent/workflows/profiler'

export interface TracerOptions extends Omit<PortableOptions, 'nowUs' | 'store'> {
  /** Overridable clock (µs), for tests. */
  nowUs?: () => number
}

/** µs on the host monotonic clock: performance.now() offset onto process.hrtime once. */
export function hostClockUs (): () => number {
  const hr0 = Number(process.hrtime.bigint() / 1000n)
  const pn0 = performance.now()
  return () => hr0 + Math.round((performance.now() - pn0) * 1000)
}

export class Tracer extends PortableTracer {
  constructor (opts: TracerOptions) {
    super({ ...opts, nowUs: opts.nowUs ?? hostClockUs(), store: new AsyncLocalStorage<Span>() })
  }
}
