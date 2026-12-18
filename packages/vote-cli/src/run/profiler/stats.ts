// Statistics for the bench (P10): exact order statistics over measured values, and quantiles from the
// tracer's leaf histograms (labelled "histogram estimate": bucket i holds [2^(i/4), 2^((i+1)/4)), so a
// bucket midpoint is within about ±9% of any value in it; min and max stay exact).

import type { TraceHist } from './analyze.js'

export interface Stats {
  n: number
  min: number
  max: number
  mean: number
  median: number
  p90: number
  p95: number
  p99: number
  /** Sample standard deviation; null for n < 2 (one run has no spread). */
  stddev: number | null
}

/** Quantile by linear interpolation between order statistics (the common "type 7" definition). */
export function quantile (sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0
  const h = (sorted.length - 1) * q
  const lo = Math.floor(h)
  const hi = Math.ceil(h)
  const a = sorted[lo] as number
  const b = sorted[hi] as number
  return a + (b - a) * (h - lo)
}

export function stats (xs: readonly number[]): Stats | undefined {
  if (xs.length === 0) return undefined
  const s = [...xs].sort((a, b) => a - b)
  const n = s.length
  const mean = s.reduce((a, v) => a + v, 0) / n
  const stddev = n < 2 ? null : Math.sqrt(s.reduce((a, v) => a + (v - mean) * (v - mean), 0) / (n - 1))
  return { n, min: s[0] as number, max: s[n - 1] as number, mean, median: quantile(s, 0.5), p90: quantile(s, 0.9), p95: quantile(s, 0.95), p99: quantile(s, 0.99), stddev }
}

export function bucketMid (i: number): number {
  return i < 0 ? 0 : Math.pow(2, (i + 0.5) / 4)
}

/** Adds `b` into `a` (bucket counts, n, min, max, bytes, threw). */
export function mergeHist (a: TraceHist | undefined, b: TraceHist): TraceHist {
  if (a === undefined) return { n: b.n, lo: b.lo, hi: b.hi, b: { ...b.b }, ...(b.bi !== undefined ? { bi: b.bi } : {}), ...(b.bo !== undefined ? { bo: b.bo } : {}), ...(b.f !== undefined ? { f: b.f } : {}) }
  a.n += b.n
  a.lo = Math.min(a.lo, b.lo)
  a.hi = Math.max(a.hi, b.hi)
  for (const [k, v] of Object.entries(b.b)) a.b[k] = (a.b[k] ?? 0) + v
  if (b.bi !== undefined) a.bi = (a.bi ?? 0) + b.bi
  if (b.bo !== undefined) a.bo = (a.bo ?? 0) + b.bo
  if (b.f !== undefined) a.f = (a.f ?? 0) + b.f
  return a
}

export interface HistStats {
  n: number
  /** Exact. */
  min: number
  max: number
  /** Histogram estimates (bucket midpoints, clamped to [min, max]). */
  meanEst: number
  p50Est: number
  p90Est: number
  p95Est: number
  p99Est: number
  totalEstUs: number
  threw: number
  bytesIn: number | null
  bytesOut: number | null
}

export function histStats (h: TraceHist): HistStats {
  const buckets = Object.entries(h.b).map(([k, v]) => [Number(k), v] as [number, number]).sort((x, y) => x[0] - y[0])
  const clamp = (v: number): number => Math.min(h.hi, Math.max(h.lo, v))
  const total = buckets.reduce((a, [, c]) => a + c, 0)
  const at = (q: number): number => {
    if (total === 0) return 0
    const target = q * total
    let cum = 0
    for (const [i, c] of buckets) {
      cum += c
      if (cum >= target) return clamp(bucketMid(i))
    }
    return h.hi
  }
  let sum = 0
  for (const [i, c] of buckets) sum += clamp(bucketMid(i)) * c
  return {
    n: h.n,
    min: h.lo,
    max: h.hi,
    meanEst: total === 0 ? 0 : sum / total,
    p50Est: at(0.5),
    p90Est: at(0.9),
    p95Est: at(0.95),
    p99Est: at(0.99),
    totalEstUs: sum,
    threw: h.f ?? 0,
    bytesIn: h.bi ?? null,
    bytesOut: h.bo ?? null
  }
}
