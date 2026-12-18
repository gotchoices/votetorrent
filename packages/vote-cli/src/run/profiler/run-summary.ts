// One run, reduced to the numbers the bench (P10) compares across runs: every step with its P14 class
// split and its P9 peer waiting, the critical path, the network and crypto summaries, the device facts
// and the profiler's own overhead. Plain JSON: the run model (hundreds of MB) is dropped after this.
//
// Every number keeps its kind: values read or summed from the traces are measured; quantiles of folded
// leaves come from the tracer's histograms (histogram estimate); clock corrections and the profiler's
// overhead are estimates; what the traces do not hold is null plus a reason, never a 0.
//
// A phone whose app restarted during the run left one trace per app process under its label: it is one
// device (one entry in devices, network and overhead, its numbers summed over the processes), and its
// steps keep their own times. Its thread samples are all of its thread files (run-model.ts).

import { nameOf, type Agg, type TraceHist } from './analyze.js'
import { classify, inputOfRoot, sumInputs, type BottleneckClass, type Classification, type ClassifyInput } from './classify.js'
import { criticalPath, type CriticalPath } from './critical-path.js'
import { matchRun, peerWaitOf, timelineMs, type CrossDevice, type DomainOffset, type PairEstimate } from './cross-device.js'
import { procsByLabel, stepNameOf, type ProcModel, type RunModel } from './run-model.js'
import { histStats, mergeHist, stats, type HistStats, type Stats } from './stats.js'
import { runTraceId } from './otel.js'

export interface DeviceFacts {
  label: string
  role: string
  domain: string
  platform: string
  model: string | null
  os: string | null
  build: string | null
  appVersion: string | null
  traceFile: string
  traceBytes: number
  traceMs: number
  roots: number
  spans: number
  /** The trace's end record: written when the profiler stops; absent if the trace was pulled live. */
  endRecorded: boolean
  /** Methods the profiler patched: from the end record; null when there is none (not recorded). */
  patchedMethods: number | null
  calibration: Record<string, number> | null
  sink: Record<string, number> | null
  startup: Record<string, number> | null
  launches: Array<Record<string, unknown>>
  runtimeSamples: number
  threadSamples: number
  /** Host thread samples that actually carry per-thread CPU (top -H parsed). */
  threadSamplesWithCpu: number
  /**
   * The app's processes (one trace each), oldest first, when the app restarted during the run (2+ traces
   * with this label). traceBytes, traceMs, roots, spans and runtimeSamples are then their sums,
   * endRecorded and patchedMethods hold only if every process has them, and the rest is the first's.
   */
  processes?: ProcessFacts[]
}

export interface ProcessFacts {
  traceFile: string
  traceBytes: number
  traceMs: number
  /** Epoch ms of the trace's start (the process's own meta record). */
  startEpochMs: number
  roots: number
  spans: number
  endRecorded: boolean
  patchedMethods: number | null
  startup: Record<string, number> | null
}

export interface StepRec {
  device: string
  role: string
  step: string
  name: string
  /** Timeline ms, host clock (phones corrected by the estimated offset). */
  startMs: number
  wallUs: number
  ended: boolean
  threw: boolean
  verdict: BottleneckClass | 'unclassified'
  share: number
  classUs: Record<string, number | null>
  unclassifiedUs: number
  peer: { calls: number, matched: number, waitUs: number, peerUs: number, transitUs: number, unmatchedWaitUs: number }
  /** Profiler overhead inside the step from calibration × counts (estimate); null without calibration. */
  overheadEstUs: number | null
  leafCalls: number
}

export interface ClassRow {
  device: string
  what: string
  kind: 'step' | 'inbound' | 'operation'
  n: number
  wallUs: number
  classification: Classification
}

export interface MatrixCell {
  client: string
  server: string
  n: number
  wait: Stats
  peer: Stats
  transit: Stats
}

export interface NetworkDevice {
  label: string
  connections: { samples: number, min: number, max: number, mean: number } | null
  dials: { spans: number, threw: number, folded: number }
  /** Noise link payload: ciphertext out of encrypt, plaintext out of decrypt (sized leaves; measured). */
  noiseBytesOut: number | null
  noiseBytesIn: number | null
  noiseFramesOut: number | null
  noiseFramesIn: number | null
}

export interface CryptoRow {
  device: string
  cat: string
  name: string
  /** Async crypto: time to settle (`|a`) rather than JS time. */
  settle: boolean
  hist: HistStats
  /** The merged histogram itself, so runs can be merged again. */
  raw: TraceHist
}

export interface CryptoCat { device: string, cat: string, calls: number, us: number, threw: number }

export interface OverheadRow {
  device: string
  calibration: Record<string, number> | null
  aggCalls: number
  emittedSpans: number
  roots: number
  carriedThens: number
  /** calibration × counts, µs (estimate); null without calibration. */
  estUs: number | null
  /** Trace sink's own write time, µs (measured on the device); null when not recorded. */
  sinkWriteUs: number | null
  sinkChars: number | null
  traceMs: number
}

export interface RunSummary {
  run: string
  source: string
  traceId: string
  devices: DeviceFacts[]
  reference: string
  offsets: Record<string, DomainOffset>
  pairs: Array<PairEstimate & { residualMs: number | null }>
  peerOwners: Record<string, { label: string, votes: number, total: number }>
  matches: { clientCalls: number, serverCalls: number, matched: number, crossDomain: number }
  steps: StepRec[]
  critical: CriticalPath
  matrix: MatrixCell[]
  network: NetworkDevice[]
  crypto: CryptoRow[]
  cryptoCats: CryptoCat[]
  overhead: OverheadRow[]
  bottlenecks: ClassRow[]
  badLines: number
}

const sum = <T>(xs: readonly T[], f: (x: T) => number): number => xs.reduce((a, x) => a + f(x), 0)

function aggCallsOf (agg: Agg | null): number {
  if (agg === null) return 0
  let n = 0
  for (const c of Object.values(agg)) n += c[0]
  return n
}

const NATIVE_RE = /^(plugin-crypto|vote-engine-ecdh|subtle\.|native|quick)/

/** Per root name id: native-bridge leaf calls and their estimated µs (from the histograms). */
function nativeByRootName (p: ProcModel): Map<number, { n: number, estUs: number }> {
  const out = new Map<number, { n: number, estUs: number }>()
  const h = p.trace.hists?.h
  if (h === undefined) return out
  for (const [k, hist] of Object.entries(h)) {
    const parts = k.split('|')
    if (parts.length < 3 || parts[3] === 'a') continue
    const nameId = Number(parts[2])
    const name = p.trace.names.get(nameId)?.name ?? ''
    if (!NATIVE_RE.test(name)) continue
    const rootName = Number(parts[0])
    const cell = out.get(rootName) ?? { n: 0, estUs: 0 }
    cell.n += hist.n
    cell.estUs += histStats(hist).totalEstUs
    out.set(rootName, cell)
  }
  return out
}

function deviceFacts (model: RunModel, p: ProcModel): DeviceFacts {
  const t = p.trace
  let maxEnd = t.startUs
  for (const w of p.windows.values()) maxEnd = Math.max(maxEnd, w.end)
  const pm = (t.endStats as { patchedMethods?: unknown } | undefined)?.patchedMethods
  const threads = model.threads[t.label] ?? []
  const dv = t.device ?? {}
  return {
    label: t.label,
    role: t.role,
    domain: p.domain,
    platform: t.device === undefined ? 'node' : String(dv.engine ?? 'hermes'),
    model: typeof dv.model === 'string' ? dv.model : null,
    os: typeof dv.os === 'string' ? dv.os : null,
    build: typeof dv.build === 'string' ? dv.build : null,
    appVersion: typeof t.app?.version === 'string' ? t.app.version : null,
    traceFile: p.fileName,
    traceBytes: p.fileBytes,
    traceMs: ((t.endUs ?? maxEnd) - t.startUs) / 1000,
    roots: t.roots.size,
    spans: t.spans.size,
    endRecorded: t.endStats !== undefined,
    patchedMethods: typeof pm === 'number' ? pm : null,
    calibration: t.calibration ?? null,
    sink: t.sink ?? null,
    startup: t.startup ?? null,
    launches: model.startup[t.label] ?? [],
    runtimeSamples: t.metrics.length,
    threadSamples: threads.length,
    threadSamplesWithCpu: threads.filter((s) => s.threads !== null && typeof s.threads === 'object' && Object.keys(s.threads).length > 0).length
  }
}

/** One device's facts from its processes' (oldest first); a single process's are returned as they are. */
function mergeFacts (ps: readonly ProcModel[], list: readonly DeviceFacts[]): DeviceFacts {
  const first = list[0] as DeviceFacts
  if (list.length === 1) return first
  return {
    ...first,
    traceBytes: sum(list, (d) => d.traceBytes),
    traceMs: sum(list, (d) => d.traceMs),
    roots: sum(list, (d) => d.roots),
    spans: sum(list, (d) => d.spans),
    runtimeSamples: sum(list, (d) => d.runtimeSamples),
    endRecorded: list.every((d) => d.endRecorded),
    patchedMethods: list.every((d) => d.patchedMethods !== null) ? (list[list.length - 1] as DeviceFacts).patchedMethods : null,
    processes: list.map((d, i) => ({ traceFile: d.traceFile, traceBytes: d.traceBytes, traceMs: d.traceMs, startEpochMs: (ps[i] as ProcModel).trace.epochMs, roots: d.roots, spans: d.spans, endRecorded: d.endRecorded, patchedMethods: d.patchedMethods, startup: d.startup }))
  }
}

/** Sum of the values present; null when none is. */
const sumPresent = (xs: ReadonlyArray<number | null>): number | null => (xs.every((x) => x === null) ? null : sum(xs, (x) => x ?? 0))
/** Sum when every value is present; null otherwise (a part is missing, so the total is not known). */
const sumAll = (xs: ReadonlyArray<number | null>): number | null => (xs.some((x) => x === null) ? null : sum(xs, (x) => x ?? 0))

/** Per-call profiler cost (ns) of one folded or leaf call, an emitted span, a carried then. */
function costs (cal: Record<string, number> | undefined): { agg: number, emit: number, then: number } | undefined {
  if (cal === undefined || typeof cal.emitNs !== 'number') return undefined
  return { agg: Math.max(cal.leafNs ?? 0, cal.foldNs ?? 0), emit: cal.emitNs, then: cal.thenNs ?? 0 }
}

export function summarizeRun (model: RunModel, run: string, source: string, cross: CrossDevice = matchRun(model)): RunSummary {
  const procs = model.procs
  // one device per label: an app restart leaves 2+ processes (traces) under one label
  const groups = procsByLabel(procs)
  const perProc = procs.map((p) => deviceFacts(model, p))
  const devices = groups.map((ps) => mergeFacts(ps, ps.map((p) => perProc[p.i] as DeviceFacts)))
  // pair residuals: how far each direct pair estimate is from the solved offsets (clock drift, noise)
  const pairs = cross.pairs.map((pe) => {
    const a = cross.offsets[pe.a]?.offsetMs
    const b = cross.offsets[pe.b]?.offsetMs
    return { ...pe, residualMs: typeof a === 'number' && typeof b === 'number' ? pe.deltaMs - (b - a) : null }
  })

  // steps, classified
  const steps: StepRec[] = []
  const classRows: ClassRow[] = []
  const stepInputs = new Map<string, { device: string, what: string, inputs: ClassifyInput[] }>()
  for (const p of procs) {
    const native = nativeByRootName(p)
    const cost = costs(p.trace.calibration)
    const inbound = new Map<string, ClassifyInput[]>()
    for (const r of p.trace.roots.values()) {
      const name = nameOf(p.trace, r.name)
      if (r.kind === 'inbound') {
        const list = inbound.get(name) ?? []
        list.push(inputOfRoot(p, r.id))
        inbound.set(name, list)
        continue
      }
      if (r.kind !== 'verb' || /\.stop$/.test(name)) continue
      const win = p.windows.get(r.id) as { t0: number, end: number }
      const peer = peerWaitOf(cross, procs, p.i, r.id)
      const input = inputOfRoot(p, r.id, peer)
      const cl = classify(input)
      const spans = p.idx.byRoot.get(r.id) ?? []
      const leafCalls = aggCallsOf(r.agg) + sum(spans, (s) => aggCallsOf(s.agg))
      steps.push({
        device: p.trace.label,
        role: p.trace.role,
        step: stepNameOf(name),
        name,
        startMs: timelineMs(p, win.t0, cross),
        wallUs: win.end - win.t0,
        ended: r.end !== null,
        threw: r.threw === true,
        verdict: cl.verdict,
        share: cl.share,
        classUs: cl.classUs,
        unclassifiedUs: cl.unclassifiedUs,
        peer: { calls: peer.calls, matched: peer.matched, waitUs: peer.waitUs, peerUs: peer.peerUs, transitUs: peer.transitUs, unmatchedWaitUs: peer.unmatchedWaitUs },
        overheadEstUs: cost === undefined ? null : (leafCalls * cost.agg + (spans.length + 1) * cost.emit) / 1000,
        leafCalls
      })
      const key = `${p.trace.label}\u0000${stepNameOf(name)}`
      const cell = stepInputs.get(key) ?? { device: p.trace.label, what: stepNameOf(name), inputs: [] }
      cell.inputs.push({ ...input, native: native.get(r.name) })
      stepInputs.set(key, cell)
    }
    for (const [name, inputs] of inbound) {
      const s = sumInputs(inputs)
      if (s.wallUs < 10_000) continue
      // an inbound root stays open for its stream's life: its runtime window would be the stream's, not the work's
      delete s.runtime
      s.runtimeUnavailable = p.isDevice ? 'not split per inbound request (a handler stays open for its stream\'s life, so the 1 s samples cannot be pinned to its work)' : undefined
      classRows.push({ device: p.trace.label, what: name, kind: 'inbound', n: inputs.length, wallUs: s.wallUs, classification: classify(s) })
    }
    // heaviest operations by own time (span names), every root kind
    const ops = new Map<string, { n: number, us: Record<string, number>, calls: Record<string, number>, wall: number }>()
    for (const r of p.trace.roots.values()) {
      const ex = p.excl.get(r.id)
      if (ex === undefined) continue
      for (const s of p.idx.byRoot.get(r.id) ?? []) {
        const name = nameOf(p.trace, s.name)
        const cell = ops.get(name) ?? { n: 0, us: {}, calls: {}, wall: 0 }
        cell.n++
        let own = ex.get(s.id) ?? 0
        cell.wall += own
        if (s.agg !== null) {
          for (const [lc, c] of Object.entries(s.agg)) {
            cell.calls[lc] = (cell.calls[lc] ?? 0) + c[0]
            const moved = Math.min(c[1], own)
            if (moved > 0) {
              cell.us[lc] = (cell.us[lc] ?? 0) + moved
              own -= moved
            }
          }
        }
        const cat = p.trace.names.get(s.name)?.cat ?? 'other'
        if (own > 0) cell.us[cat] = (cell.us[cat] ?? 0) + own
        cell.calls[cat] = (cell.calls[cat] ?? 0) + 1
        ops.set(name, cell)
      }
    }
    const topOps = [...ops.entries()].filter(([, c]) => c.wall >= 100_000).sort((a, b) => b[1].wall - a[1].wall).slice(0, 25)
    for (const [name, c] of topOps) classRows.push({ device: p.trace.label, what: name, kind: 'operation', n: c.n, wallUs: c.wall, classification: classify({ wallUs: c.wall, times: { us: c.us, n: c.calls }, runtimeUnavailable: p.isDevice ? 'not split per operation (the 1 s runtime samples cover windows, not calls)' : undefined }) })
  }
  for (const cell of stepInputs.values()) {
    const s = sumInputs(cell.inputs)
    classRows.push({ device: cell.device, what: cell.what, kind: 'step', n: cell.inputs.length, wallUs: s.wallUs, classification: classify(s) })
  }
  steps.sort((a, b) => a.startMs - b.startMs)

  // request matrix: client label -> answering label
  const cells = new Map<string, { client: string, server: string, wait: number[], peer: number[], transit: number[] }>()
  for (const m of cross.matches) {
    const client = (procs[m.c.p] as ProcModel).trace.label
    const server = (procs[m.s.p] as ProcModel).trace.label
    const k = `${client}\u0000${server}`
    const c = cells.get(k) ?? { client, server, wait: [], peer: [], transit: [] }
    c.wait.push(m.waitUs / 1000)
    c.peer.push(m.peerUs / 1000)
    c.transit.push(m.transitUs / 1000)
    cells.set(k, c)
  }
  const matrix: MatrixCell[] = [...cells.values()].map((c) => ({ client: c.client, server: c.server, n: c.wait.length, wait: stats(c.wait) as Stats, peer: stats(c.peer) as Stats, transit: stats(c.transit) as Stats })).sort((a, b) => a.client.localeCompare(b.client) || b.n - a.n)

  // network per device
  const networkOf = (p: ProcModel): NetworkDevice => {
    const t = p.trace
    const conns = t.metrics.filter((m) => typeof m.conn === 'number').map((m) => m.conn as number)
    let dialSpans = 0
    let dialThrew = 0
    let folded = 0
    for (const s of t.spans.values()) {
      if (t.names.get(s.name)?.cat !== 'net.dial') continue
      dialSpans++
      if (s.threw === true) dialThrew++
    }
    const addFolded = (agg: Agg | null): void => {
      const c = agg?.['net.dial']
      if (c !== undefined) folded += c[0]
    }
    for (const s of t.spans.values()) addFolded(s.agg)
    for (const r of t.roots.values()) addFolded(r.agg)
    let out: number | null = null
    let inn: number | null = null
    let fo: number | null = null
    let fi: number | null = null
    for (const [k, h] of Object.entries(t.hists?.h ?? {})) {
      const parts = k.split('|')
      if (parts[3] === 'a') continue
      if (parts[1] === 'crypto.encrypt' && typeof h.bo === 'number') {
        out = (out ?? 0) + h.bo
        fo = (fo ?? 0) + h.n
      }
      if (parts[1] === 'crypto.decrypt' && typeof h.bo === 'number') {
        inn = (inn ?? 0) + h.bo
        fi = (fi ?? 0) + h.n
      }
    }
    return {
      label: t.label,
      connections: conns.length === 0 ? null : { samples: conns.length, min: Math.min(...conns), max: Math.max(...conns), mean: sum(conns, (x) => x) / conns.length },
      dials: { spans: dialSpans, threw: dialThrew, folded },
      noiseBytesOut: out,
      noiseBytesIn: inn,
      noiseFramesOut: fo,
      noiseFramesIn: fi
    }
  }
  const network: NetworkDevice[] = groups.map((ps) => {
    const list = ps.map(networkOf)
    const first = list[0] as NetworkDevice
    if (list.length === 1) return first
    const conns = list.map((n) => n.connections).filter((c): c is NonNullable<NetworkDevice['connections']> => c !== null)
    const samples = sum(conns, (c) => c.samples)
    return {
      label: first.label,
      connections: conns.length === 0 ? null : { samples, min: Math.min(...conns.map((c) => c.min)), max: Math.max(...conns.map((c) => c.max)), mean: sum(conns, (c) => c.mean * c.samples) / samples },
      dials: { spans: sum(list, (n) => n.dials.spans), threw: sum(list, (n) => n.dials.threw), folded: sum(list, (n) => n.dials.folded) },
      noiseBytesOut: sumPresent(list.map((n) => n.noiseBytesOut)),
      noiseBytesIn: sumPresent(list.map((n) => n.noiseBytesIn)),
      noiseFramesOut: sumPresent(list.map((n) => n.noiseFramesOut)),
      noiseFramesIn: sumPresent(list.map((n) => n.noiseFramesIn))
    }
  })

  // crypto: histograms per (device, cat, name), and exact totals per cat
  const crypto: CryptoRow[] = []
  const cryptoCats: CryptoCat[] = []
  for (const p of procs) {
    const t = p.trace
    const merged = new Map<string, { cat: string, name: string, settle: boolean, h: TraceHist }>()
    for (const [k, h] of Object.entries(t.hists?.h ?? {})) {
      const parts = k.split('|')
      const cat = parts[1] ?? ''
      if (!cat.startsWith('crypto')) continue
      const name = t.names.get(Number(parts[2]))?.name ?? '(unnamed leaf)'
      const settle = parts[3] === 'a'
      const mk = `${cat}|${name}|${settle ? 'a' : ''}`
      const cell = merged.get(mk)
      if (cell === undefined) merged.set(mk, { cat, name, settle, h: mergeHist(undefined, h) })
      else mergeHist(cell.h, h)
    }
    for (const c of merged.values()) crypto.push({ device: t.label, cat: c.cat, name: c.name, settle: c.settle, hist: histStats(c.h), raw: c.h })
    const tot = new Map<string, { calls: number, us: number, threw: number }>()
    const addAgg = (agg: Agg | null): void => {
      if (agg === null) return
      for (const [c, cell] of Object.entries(agg)) {
        if (!c.startsWith('crypto')) continue
        const x = tot.get(c) ?? { calls: 0, us: 0, threw: 0 }
        x.calls += cell[0]
        x.us += cell[1]
        x.threw += (cell as number[])[2] ?? 0
        tot.set(c, x)
      }
    }
    for (const s of t.spans.values()) addAgg(s.agg)
    for (const r of t.roots.values()) addAgg(r.agg)
    addAgg(t.unscoped)
    for (const [cat, x] of tot) cryptoCats.push({ device: t.label, cat, ...x })
  }
  crypto.sort((a, b) => a.device.localeCompare(b.device) || b.hist.totalEstUs - a.hist.totalEstUs)

  // overhead
  const overheadOf = (p: ProcModel): OverheadRow => {
    const t = p.trace
    let aggCalls = aggCallsOf(t.unscoped)
    for (const s of t.spans.values()) aggCalls += aggCallsOf(s.agg)
    for (const r of t.roots.values()) aggCalls += aggCallsOf(r.agg)
    const carried = sum(Object.values(t.hists?.carried ?? {}), (x) => Number(x) || 0)
    const cost = costs(t.calibration)
    const facts = perProc[p.i] as DeviceFacts
    return {
      device: t.label,
      calibration: t.calibration ?? null,
      aggCalls,
      emittedSpans: t.spans.size,
      roots: t.roots.size,
      carriedThens: carried,
      estUs: cost === undefined ? null : (aggCalls * cost.agg + (t.spans.size + t.roots.size) * cost.emit + carried * cost.then) / 1000,
      sinkWriteUs: typeof t.sink?.writeUs === 'number' ? t.sink.writeUs : null,
      sinkChars: typeof t.sink?.chars === 'number' ? t.sink.chars : null,
      traceMs: facts.traceMs
    }
  }
  const overhead: OverheadRow[] = groups.map((ps) => {
    const list = ps.map(overheadOf)
    const first = list[0] as OverheadRow
    if (list.length === 1) return first
    return {
      device: first.device,
      calibration: first.calibration,
      aggCalls: sum(list, (o) => o.aggCalls),
      emittedSpans: sum(list, (o) => o.emittedSpans),
      roots: sum(list, (o) => o.roots),
      carriedThens: sum(list, (o) => o.carriedThens),
      estUs: sumAll(list.map((o) => o.estUs)),
      sinkWriteUs: sumAll(list.map((o) => o.sinkWriteUs)),
      sinkChars: sumAll(list.map((o) => o.sinkChars)),
      traceMs: sum(list, (o) => o.traceMs)
    }
  })

  return {
    run,
    source,
    traceId: runTraceId(procs),
    devices,
    reference: cross.reference,
    offsets: cross.offsets,
    pairs,
    peerOwners: cross.peerOwners,
    matches: { clientCalls: cross.callsByRoot.size === 0 ? 0 : sum([...cross.callsByRoot.values()], (l) => l.length), serverCalls: cross.serverCalls, matched: cross.matches.length, crossDomain: cross.matches.filter((m) => !m.sameDomain).length },
    steps,
    critical: criticalPath(model, cross),
    matrix,
    network,
    crypto,
    cryptoCats,
    overhead,
    bottlenecks: classRows,
    badLines: model.badLines
  }
}
