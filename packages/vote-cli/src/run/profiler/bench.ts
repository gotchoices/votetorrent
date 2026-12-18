// P10, `vt profile bench <run dirs…> --out <dir>`: analyses every run (cross-device matching, critical
// path, bottleneck classes, network, crypto, overhead) and writes the deliverables layout of the mobile
// profiling plan:
//
//   reports/          main-report.md and six topic reports: device-comparison, bottlenecks,
//                     critical-path, network, crypto, optimization
//   metrics/          device-comparison.json, bottlenecks.json, critical-path.json, benchmark-summary.json
//                     (every run individually plus the statistics across runs)
//   visualizations/   timeline, device-comparison, operation-breakdown, network-propagation: one
//                     self-contained HTML file each (inline SVG and CSS, no script, font or fetch)
//   raw-traces/<label>/run-NNN.jsonl and execution-logs/<label>/: copies of the inputs, git-ignored (a
//                     .gitignore is written into each); every report lists each raw file's size and SHA-256.
//                     A phone whose app restarted has run-NNN-process-<k>.jsonl per app process, and the
//                     sampler's numbered re-runs (<label>-<n>.threads.jsonl) are run-NNN-<n>.threads.jsonl
//
// Statistics are over runs (per step per device: min, max, mean, median, P90, P95, P99, standard
// deviation) and over individual calls; each table says n. With one run there is no spread: the
// standard deviation is "n/a (n=1)", never 0. Every number is marked: [m] measured, [h] histogram
// estimate, [e] estimate (clock corrections, profiler overhead from calibration), and what the traces
// do not hold is written as "unavailable" with the reason.

import { createHash } from 'node:crypto'
import { constants, copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'
import { CLASSES, decideVerdict, type BottleneckClass } from './classify.js'
import { matchRun } from './cross-device.js'
import { writeOtlp } from './otel.js'
import { SAMPLE_FILE, loadRun, procsByLabel, resolveTraceDir, type ProcModel } from './run-model.js'
import { summarizeRun, type ClassRow, type RunSummary } from './run-summary.js'
import { histStats, mergeHist, stats, type HistStats, type Stats } from './stats.js'
import type { TraceHist } from './analyze.js'
import { renderReports } from './bench-render.js'
import { renderVisualizations } from './bench-viz.js'
import { compareRuns, findCommandsLog, readCommandRun, type CommandRun, type MeasuredOverhead } from './baseline.js'

export interface BenchOptions {
  runs: readonly string[]
  out: string
  /** Copy the traces into raw-traces/ (default true). */
  raw?: boolean
  /** Copy the host peers' logs into execution-logs/host/ (default false: logs are free text). */
  logs?: boolean
  /** Also write raw-traces/otel/run-NNN.otlp.json (default false). */
  otel?: boolean
  otelMinUs?: number
  /**
   * Run dirs of the same election run WITHOUT the profiler: their ev/commands.log is compared with the
   * profiled runs' for the measured overhead (baseline.ts). No trace is read from them.
   */
  baseline?: readonly string[]
  /** For tests. */
  now?: () => Date
}

export interface RawFile {
  run: string
  label: string
  kind: 'trace' | 'threads' | 'startup' | 'log' | 'otel'
  source: string
  /** Path under the bench out dir, when copied. */
  copy: string | null
  bytes: number
  sha256: string
}

export interface StepStats {
  device: string
  role: string
  step: string
  runsPresent: number
  totalRuns: number
  calls: number
  /** Per run: the step's total wall on that device in that run (ms) [m]. */
  perRunMs: Stats
  /** Per call (ms) [m]. */
  perCallMs: Stats
  unfinished: number
  threw: number
  verdicts: Record<string, number>
  /** Mean per run present, ms [m]; memory and runtime overlap the others; null = unavailable. */
  classMs: Record<string, number | null>
  unclassifiedMs: number
  verdict: BottleneckClass | 'unclassified'
  peer: { calls: number, matched: number, waitMs: number, peerMs: number, transitMs: number }
}

export interface BottleneckAgg {
  device: string
  kind: ClassRow['kind']
  what: string
  runs: number
  n: number
  wallMs: number
  classMs: Record<string, number | null>
  unclassifiedMs: number
  verdict: BottleneckClass | 'unclassified'
  share: number
  /** From the run where this row took longest. */
  evidence: string[]
  unavailable: string[]
}

export interface PathFrequency { device: string, step: string, runs: number, occurrences: number, wallMs: Stats }

export interface CryptoAgg { device: string, cat: string, name: string, settle: boolean, runs: number, hist: HistStats }

export interface BenchData {
  generated: string
  out: string
  runs: RunSummary[]
  skipped: Array<{ dir: string, reason: string }>
  raw: RawFile[]
  steps: StepStats[]
  bottlenecks: BottleneckAgg[]
  pathFrequency: PathFrequency[]
  pathSpanMs: Stats | undefined
  crypto: CryptoAgg[]
  overhead: Array<{ device: string, runs: number, estShare: Stats | undefined, sinkShare: Stats | undefined }>
  /** Profiled vs unprofiled runs, from commands.log [m]. */
  measuredOverhead: MeasuredOverhead
}

export interface BenchResult {
  out: string
  data: BenchData
  files: string[]
}

async function sha256Of (file: string): Promise<string> {
  const h = createHash('sha256')
  await new Promise<void>((res, rej) => {
    const s = createReadStream(file)
    s.on('data', (c) => h.update(c))
    s.on('end', () => res())
    s.on('error', rej)
  })
  return h.digest('hex')
}

function copyClone (src: string, dst: string): void {
  // APFS clone when the volume supports it (instant, no extra space), else a plain copy
  copyFileSync(src, dst, constants.COPYFILE_FICLONE)
}

const IGNORE_ALL = '# raw profiler data: kept locally, never committed\n*\n!.gitignore\n'

function aggregateSteps (runs: readonly RunSummary[]): StepStats[] {
  interface Acc { device: string, role: string, step: string, perRun: Map<string, number>, calls: number[], unfinished: number, threw: number, verdicts: Record<string, number>, classUs: Record<string, number>, has: Set<string>, unclassifiedUs: number, peer: { calls: number, matched: number, waitUs: number, peerUs: number, transitUs: number } }
  const acc = new Map<string, Acc>()
  for (const r of runs) {
    for (const s of r.steps) {
      const k = `${s.device}\u0000${s.step}`
      let a = acc.get(k)
      if (a === undefined) {
        a = { device: s.device, role: s.role, step: s.step, perRun: new Map(), calls: [], unfinished: 0, threw: 0, verdicts: {}, classUs: {}, has: new Set(), unclassifiedUs: 0, peer: { calls: 0, matched: 0, waitUs: 0, peerUs: 0, transitUs: 0 } }
        acc.set(k, a)
      }
      a.perRun.set(r.run, (a.perRun.get(r.run) ?? 0) + s.wallUs / 1000)
      a.calls.push(s.wallUs / 1000)
      if (!s.ended) a.unfinished++
      if (s.threw) a.threw++
      a.verdicts[s.verdict] = (a.verdicts[s.verdict] ?? 0) + 1
      for (const c of CLASSES) {
        const v = s.classUs[c]
        if (typeof v !== 'number') continue
        a.classUs[c] = (a.classUs[c] ?? 0) + v
        a.has.add(c)
      }
      a.unclassifiedUs += s.unclassifiedUs
      a.peer.calls += s.peer.calls
      a.peer.matched += s.peer.matched
      a.peer.waitUs += s.peer.waitUs
      a.peer.peerUs += s.peer.peerUs
      a.peer.transitUs += s.peer.transitUs
    }
  }
  const out: StepStats[] = []
  for (const a of acc.values()) {
    const present = a.perRun.size
    const classMs: Record<string, number | null> = {}
    for (const c of CLASSES) classMs[c] = a.has.has(c) ? (a.classUs[c] ?? 0) / 1000 / present : null
    const wallMeanUs = (a.calls.reduce((x, y) => x + y, 0) / present) * 1000
    const d = decideVerdict(Object.fromEntries(CLASSES.map((c) => [c, classMs[c] === null ? null : (classMs[c] as number) * 1000])) as Record<BottleneckClass, number | null>, a.unclassifiedUs / present, wallMeanUs)
    out.push({
      device: a.device,
      role: a.role,
      step: a.step,
      runsPresent: present,
      totalRuns: runs.length,
      calls: a.calls.length,
      perRunMs: stats([...a.perRun.values()]) as Stats,
      perCallMs: stats(a.calls) as Stats,
      unfinished: a.unfinished,
      threw: a.threw,
      verdicts: a.verdicts,
      classMs,
      unclassifiedMs: a.unclassifiedUs / 1000 / present,
      verdict: d.verdict,
      peer: { calls: a.peer.calls, matched: a.peer.matched, waitMs: a.peer.waitUs / 1000, peerMs: a.peer.peerUs / 1000, transitMs: a.peer.transitUs / 1000 }
    })
  }
  return out.sort((a, b) => a.device.localeCompare(b.device) || b.perRunMs.median - a.perRunMs.median)
}

function aggregateBottlenecks (runs: readonly RunSummary[]): BottleneckAgg[] {
  interface Acc { row: BottleneckAgg, classUs: Record<string, number>, has: Set<string>, unclassifiedUs: number, wallUs: number, bestWall: number, runs: Set<string> }
  const acc = new Map<string, Acc>()
  for (const r of runs) {
    for (const b of r.bottlenecks) {
      const k = `${b.device}\u0000${b.kind}\u0000${b.what}`
      let a = acc.get(k)
      if (a === undefined) {
        a = { row: { device: b.device, kind: b.kind, what: b.what, runs: 0, n: 0, wallMs: 0, classMs: {}, unclassifiedMs: 0, verdict: 'unclassified', share: 0, evidence: [], unavailable: [] }, classUs: {}, has: new Set(), unclassifiedUs: 0, wallUs: 0, bestWall: -1, runs: new Set() }
        acc.set(k, a)
      }
      a.runs.add(r.run)
      a.row.n += b.n
      a.wallUs += b.wallUs
      a.unclassifiedUs += b.classification.unclassifiedUs
      for (const c of CLASSES) {
        const v = b.classification.classUs[c]
        if (typeof v !== 'number') continue
        a.classUs[c] = (a.classUs[c] ?? 0) + v
        a.has.add(c)
      }
      if (b.wallUs > a.bestWall) {
        a.bestWall = b.wallUs
        a.row.evidence = b.classification.evidence
        a.row.unavailable = b.classification.unavailable
      }
    }
  }
  const out: BottleneckAgg[] = []
  for (const a of acc.values()) {
    const n = a.runs.size
    a.row.runs = n
    a.row.wallMs = a.wallUs / 1000 / n
    const classUs = Object.fromEntries(CLASSES.map((c) => [c, a.has.has(c) ? (a.classUs[c] ?? 0) : null])) as Record<BottleneckClass, number | null>
    for (const c of CLASSES) a.row.classMs[c] = classUs[c] === null ? null : (classUs[c] as number) / 1000 / n
    a.row.unclassifiedMs = a.unclassifiedUs / 1000 / n
    const d = decideVerdict(classUs, a.unclassifiedUs, a.wallUs)
    a.row.verdict = d.verdict
    a.row.share = a.wallUs > 0 ? d.best / a.wallUs : 0
    out.push(a.row)
  }
  return out.sort((x, y) => y.wallMs - x.wallMs)
}

function aggregatePaths (runs: readonly RunSummary[]): { freq: PathFrequency[], span: Stats | undefined } {
  const acc = new Map<string, { device: string, step: string, runs: Set<string>, walls: number[] }>()
  for (const r of runs) {
    for (const e of r.critical.entries) {
      const k = `${e.node.label}\u0000${e.node.step}`
      const a = acc.get(k) ?? { device: e.node.label, step: e.node.step, runs: new Set<string>(), walls: [] }
      a.runs.add(r.run)
      a.walls.push(e.node.wallUs / 1000)
      acc.set(k, a)
    }
  }
  const freq = [...acc.values()].map((a) => ({ device: a.device, step: a.step, runs: a.runs.size, occurrences: a.walls.length, wallMs: stats(a.walls) as Stats })).sort((x, y) => y.wallMs.max * y.occurrences - x.wallMs.max * x.occurrences)
  return { freq, span: stats(runs.filter((r) => r.critical.entries.length > 0).map((r) => r.critical.spanMs)) }
}

function aggregateCrypto (runs: readonly RunSummary[]): CryptoAgg[] {
  const acc = new Map<string, { device: string, cat: string, name: string, settle: boolean, runs: Set<string>, h: TraceHist | undefined }>()
  for (const r of runs) {
    for (const c of r.crypto) {
      const k = `${c.device}|${c.cat}|${c.name}|${c.settle ? 'a' : ''}`
      const a = acc.get(k) ?? { device: c.device, cat: c.cat, name: c.name, settle: c.settle, runs: new Set<string>(), h: undefined }
      a.runs.add(r.run)
      a.h = mergeHist(a.h, c.raw)
      acc.set(k, a)
    }
  }
  return [...acc.values()].map((a) => ({ device: a.device, cat: a.cat, name: a.name, settle: a.settle, runs: a.runs.size, hist: histStats(a.h as TraceHist) })).sort((x, y) => x.device.localeCompare(y.device) || y.hist.totalEstUs - x.hist.totalEstUs)
}

function aggregateOverhead (runs: readonly RunSummary[]): BenchData['overhead'] {
  const acc = new Map<string, { est: number[], sink: number[], runs: number }>()
  for (const r of runs) {
    for (const o of r.overhead) {
      const a = acc.get(o.device) ?? { est: [], sink: [], runs: 0 }
      a.runs++
      if (o.estUs !== null && o.traceMs > 0) a.est.push(o.estUs / 1000 / o.traceMs)
      if (o.sinkWriteUs !== null && o.traceMs > 0) a.sink.push(o.sinkWriteUs / 1000 / o.traceMs)
      acc.set(o.device, a)
    }
  }
  return [...acc.entries()].map(([device, a]) => ({ device, runs: a.runs, estShare: stats(a.est), sinkShare: stats(a.sink) }))
}

export async function runBench (opts: BenchOptions): Promise<BenchResult> {
  const out = resolve(opts.out)
  const now = opts.now ?? (() => new Date())
  for (const d of ['reports', 'metrics', 'visualizations', 'raw-traces', 'execution-logs']) mkdirSync(join(out, d), { recursive: true, mode: 0o700 })
  const files: string[] = []
  const write = (rel: string, text: string): void => {
    const path = join(out, rel)
    writeFileSync(path, text, { mode: 0o600 })
    files.push(path)
  }
  if (!existsSync(join(out, 'raw-traces', '.gitignore'))) write('raw-traces/.gitignore', IGNORE_ALL)
  if (!existsSync(join(out, 'execution-logs', '.gitignore'))) write('execution-logs/.gitignore', IGNORE_ALL)
  const runs: RunSummary[] = []
  const skipped: Array<{ dir: string, reason: string }> = []
  const raw: RawFile[] = []
  const profiledCommands: CommandRun[] = []
  let seq = 0
  for (const dir of opts.runs) {
    const traceDir = resolveTraceDir(resolve(dir))
    if (traceDir === undefined) {
      skipped.push({ dir: relative(out, resolve(dir)), reason: 'no *.trace.jsonl in <dir>, <dir>/ev/profile or <dir>/vt/ev/profile' })
      continue
    }
    seq++
    const run = `run-${String(seq).padStart(3, '0')}`
    const model = await loadRun(traceDir)
    if (model.procs.length === 0) {
      skipped.push({ dir: relative(out, resolve(dir)), reason: 'no readable trace' })
      seq--
      continue
    }
    const cross = matchRun(model)
    const cmdLog = findCommandsLog(traceDir)
    if (cmdLog !== undefined) profiledCommands.push(readCommandRun(cmdLog, relative(out, cmdLog)))
    // the source is kept relative to the out dir: no absolute home path in the outputs
    const summary = summarizeRun(model, run, relative(out, traceDir), cross)
    runs.push(summary)
    // inputs: hash every one; copy unless told not to
    const entries = readdirSync(traceDir)
    // a phone whose app restarted has one trace per process under its label: each keeps its own copy
    const groupOf = new Map(procsByLabel(model.procs).flatMap((ps) => ps.map((p) => [p, ps] as const)))
    for (const p of model.procs) {
      const src = join(traceDir, p.fileName)
      const label = p.trace.label
      const ps = groupOf.get(p) as ProcModel[]
      let copy: string | null = null
      if (opts.raw !== false) {
        mkdirSync(join(out, 'raw-traces', label), { recursive: true, mode: 0o700 })
        copy = join('raw-traces', label, ps.length > 1 ? `${run}-process-${ps.indexOf(p) + 1}.jsonl` : `${run}.jsonl`)
        copyClone(src, join(out, copy))
      }
      raw.push({ run, label, kind: 'trace', source: src, copy, bytes: statSync(src).size, sha256: await sha256Of(src) })
    }
    // a device's numbered thread files (the sampler re-run as <label>-<n>) are filed under the device
    const threadOwner = new Map(Object.entries(model.threadFiles).flatMap(([label, fs]) => fs.map((f) => [f, label] as const)))
    for (const f of entries) {
      const m = SAMPLE_FILE.exec(f)
      if (m === null) continue
      const src = join(traceDir, f)
      const label = (m[2] === 'threads' ? threadOwner.get(f) : undefined) ?? (m[1] as string)
      let copy: string | null = null
      if (opts.raw !== false) {
        mkdirSync(join(out, 'execution-logs', label), { recursive: true, mode: 0o700 })
        copy = join('execution-logs', label, `${run}${(m[1] as string).slice(label.length)}.${m[2]}.jsonl`)
        copyClone(src, join(out, copy))
      }
      raw.push({ run, label, kind: m[2] as 'threads' | 'startup', source: src, copy, bytes: statSync(src).size, sha256: await sha256Of(src) })
    }
    if (opts.logs === true) {
      const evDir = resolve(traceDir, '..')
      for (const f of existsSync(evDir) ? readdirSync(evDir) : []) {
        if (!f.endsWith('.log')) continue
        const src = join(evDir, f)
        mkdirSync(join(out, 'execution-logs', 'host'), { recursive: true, mode: 0o700 })
        const copy = join('execution-logs', 'host', `${run}-${basename(f)}`)
        copyClone(src, join(out, copy))
        raw.push({ run, label: 'host', kind: 'log', source: src, copy, bytes: statSync(src).size, sha256: await sha256Of(src) })
      }
    }
    if (opts.otel === true) {
      mkdirSync(join(out, 'raw-traces', 'otel'), { recursive: true, mode: 0o700 })
      const rel = join('raw-traces', 'otel', `${run}.otlp.json`)
      writeOtlp(model, cross, join(out, rel), { minUs: opts.otelMinUs })
      files.push(join(out, rel))
      raw.push({ run, label: 'all', kind: 'otel', source: rel, copy: rel, bytes: statSync(join(out, rel)).size, sha256: await sha256Of(join(out, rel)) })
    }
  }
  const baselineCommands: CommandRun[] = []
  for (const dir of opts.baseline ?? []) {
    const f = findCommandsLog(resolve(dir))
    if (f === undefined) skipped.push({ dir: relative(out, resolve(dir)), reason: 'baseline: no commands.log in <dir>/ev, <dir>/vt/ev or <dir>' })
    else baselineCommands.push(readCommandRun(f, relative(out, f)))
  }
  const paths = aggregatePaths(runs)
  const data: BenchData = {
    generated: now().toISOString(),
    out: '.',
    runs,
    skipped,
    raw: raw.map((r) => ({ ...r, source: r.kind === 'otel' ? r.source : relative(out, r.source) })),
    steps: aggregateSteps(runs),
    bottlenecks: aggregateBottlenecks(runs),
    pathFrequency: paths.freq,
    pathSpanMs: paths.span,
    crypto: aggregateCrypto(runs),
    overhead: aggregateOverhead(runs),
    measuredOverhead: compareRuns(profiledCommands, baselineCommands)
  }
  // metrics
  const legend = { m: 'measured', h: 'histogram estimate (bucket midpoints, about ±9%; min and max exact)', e: 'estimate (clock corrections from matched request/handler pairs; profiler overhead from calibration × counts)', unavailable: 'not in the traces; the reason is given' }
  const runIndex = runs.map((r) => ({ run: r.run, source: r.source, traceId: r.traceId }))
  const json = (v: unknown): string => JSON.stringify(v, (_k, x) => (typeof x === 'number' && !Number.isInteger(x) ? Math.round(x * 1000) / 1000 : x), 1) + '\n'
  write('metrics/device-comparison.json', json({ generated: data.generated, legend, runs: runIndex, devices: runs.map((r) => ({ run: r.run, devices: r.devices })), steps: data.steps }))
  write('metrics/bottlenecks.json', json({ generated: data.generated, legend, runs: runIndex, classes: CLASSES, aggregate: data.bottlenecks, perRun: runs.map((r) => ({ run: r.run, steps: r.steps.map((s) => ({ device: s.device, step: s.step, startMs: s.startMs, wallUs: s.wallUs, verdict: s.verdict, share: s.share, classUs: s.classUs, unclassifiedUs: s.unclassifiedUs })), rows: r.bottlenecks })) }))
  write('metrics/critical-path.json', json({ generated: data.generated, legend, runs: runIndex, spanMs: data.pathSpanMs, frequency: data.pathFrequency, perRun: runs.map((r) => ({ run: r.run, clock: r.critical.clock, terminal: r.critical.terminal, terminalReason: r.critical.terminalReason, spanMs: r.critical.spanMs, stepMs: r.critical.stepMs, gapMs: r.critical.gapMs, entries: r.critical.entries })) }))
  write('metrics/benchmark-summary.json', json({ tool: 'vt-profile-bench', generated: data.generated, legend, n: runs.length, skipped, raw: data.raw, runs: runs.map((r) => ({ ...r, crypto: r.crypto.map(({ raw: _raw, ...rest }) => rest) })), statistics: { steps: data.steps, criticalPathSpanMs: data.pathSpanMs, crypto: data.crypto, overhead: data.overhead, measuredOverhead: data.measuredOverhead } }))
  for (const [name, text] of Object.entries(renderReports(data))) write(`reports/${name}`, text)
  for (const [name, text] of Object.entries(renderVisualizations(data))) write(`visualizations/${name}`, text)
  return { out, data, files }
}
