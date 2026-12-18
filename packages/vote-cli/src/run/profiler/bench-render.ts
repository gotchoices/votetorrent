// The bench's Markdown reports (P10): the main report and the six topic reports, rendered from the
// bench data. Every number carries its kind: [m] measured, [h] histogram estimate, [e] estimate;
// "unavailable" is written out with its reason. Times of day are Nepal time (NPT, UTC+05:45).

import type { BenchData, StepStats } from './bench.js'
import { CLASSES, CLASS_TITLES, GC_VERDICT_SHARE, SETUP_PER_USE, STALL_VERDICT_SHARE, UNCLASSIFIED_VERDICT_SHARE } from './classify.js'
import type { RunSummary } from './run-summary.js'
import type { Stats } from './stats.js'

const LEGEND = 'Marks: **[m]** measured (read or summed from the traces), **[h]** histogram estimate (bucket midpoints, about ±9%; min and max exact), **[e]** estimate (clock corrections from matched request/handler pairs; the profiler\'s overhead from its calibration × call counts). "unavailable" means the traces do not hold it; the reason is given. Times of day are Nepal time (NPT).'

export function fmtMs (ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'unavailable'
  const a = Math.abs(ms)
  if (a >= 59500) {
    const sec = Math.round(ms / 1000)
    return `${Math.floor(sec / 60)} m ${sec % 60} s`
  }
  if (a >= 10000) return `${(ms / 1000).toFixed(1)} s`
  if (a >= 1000) return `${(ms / 1000).toFixed(2)} s`
  if (a >= 100) return `${ms.toFixed(0)} ms`
  if (a >= 1) return `${ms.toFixed(1)} ms`
  return `${ms.toFixed(2)} ms`
}
const us = (v: number | null | undefined): string => (v === null || v === undefined ? 'unavailable' : fmtMs(v / 1000))
const pct = (a: number, b: number): string => {
  if (b <= 0) return '0%'
  const v = (100 * a) / b
  return v > 0 && v < 9.95 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`
}
const bytes = (b: number | null | undefined): string => (b === null || b === undefined ? 'unavailable' : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${(b / 1e3).toFixed(1)} kB` : `${b} B`)

/** Nepal time of a timeline ms (host wall clock). */
export function nptOf (ms: number): string {
  return new Date(ms + (5 * 60 + 45) * 60000).toISOString().slice(11, 19)
}

const sd = (s: Stats): string => (s.stddev === null ? `n/a (n=${s.n})` : fmtMs(s.stddev))

function statsCells (s: Stats): string {
  return `${s.n} | ${fmtMs(s.min)} | ${fmtMs(s.median)} | ${fmtMs(s.mean)} | ${fmtMs(s.p90)} | ${fmtMs(s.p95)} | ${fmtMs(s.p99)} | ${fmtMs(s.max)} | ${sd(s)}`
}
const STATS_HEAD = 'n | min | median | mean | P90 | P95 | P99 | max | std dev'
const STATS_SEP = '---:|---:|---:|---:|---:|---:|---:|---:|---:'

function lastFacts (data: BenchData): RunSummary['devices'] {
  const by = new Map<string, RunSummary['devices'][number]>()
  for (const r of data.runs) for (const d of r.devices) by.set(d.label, d)
  return [...by.values()]
}

function patchedCell (d: RunSummary['devices'][number]): string {
  if (d.processes !== undefined) return d.processes.map((p) => (p.patchedMethods === null ? 'not recorded' : `${p.patchedMethods} [m]`)).join(' / ')
  return d.patchedMethods === null ? 'not recorded (no end record: the trace was pulled while the app ran)' : `${d.patchedMethods} [m]`
}

/** Trace processes in a run: a phone whose app restarted has one per app process. */
const processCount = (r: RunSummary): number => r.devices.reduce((a, d) => a + (d.processes?.length ?? 1), 0)

function unavailableList (data: BenchData): string[] {
  const out: string[] = []
  const facts = lastFacts(data)
  for (const d of facts) {
    if (d.platform === 'node') continue
    if (d.threadSamples > 0 && d.threadSamplesWithCpu === 0) out.push(`${d.label}: per-thread CPU: ${d.threadSamples} host-side samples were taken but none carries per-thread CPU (top -H gave no parsable thread rows), so JS-thread and native-thread CPU are not recorded.`)
    else if (d.threadSamples === 0) out.push(`${d.label}: per-thread CPU: no host-side thread samples (vt profile device threads was not run${/iOS/.test(d.os ?? '') ? '; not reachable on iOS without native code' : ''}).`)
    if (/iOS/.test(d.os ?? '')) out.push(`${d.label}: process RSS, battery, thermal state and process start before JS: unavailable on iOS without native code or Instruments.`)
    if (!d.endRecorded) out.push(`${d.label}: the end record (methods instrumented, final tracer counters) is not recorded: the trace was pulled while the app ran.`)
  }
  out.push('JS-thread busy share per step: not recorded unless a Hermes CPU profile was taken over Metro (debug builds only); release-build runs report it as unavailable.')
  out.push('Per-call CPU time: Hermes has no per-call CPU clock; leaf wall time on the JS thread stands in for it.')
  out.push('Bytes per individual peer: not recorded (libp2p connections are not wrapped); the Noise totals per device are.')
  out.push('GC and JS stalls on host peers: host traces carry no runtime samples.')
  return out
}

function rawTable (data: BenchData): string[] {
  const L = ['| Run | Device | Kind | Size | SHA-256 | Copy |', '|---|---|---|---:|---|---|']
  for (const f of data.raw) L.push(`| ${f.run} | ${f.label} | ${f.kind} | ${bytes(f.bytes)} | \`${f.sha256}\` | ${f.copy ?? '(not copied)'} |`)
  return L
}

function classTotals (data: BenchData): Map<string, Record<string, number>> {
  const out = new Map<string, Record<string, number>>()
  for (const s of data.steps) {
    const rec = out.get(s.device) ?? {}
    for (const c of CLASSES) {
      const v = s.classMs[c]
      if (typeof v === 'number') rec[c] = (rec[c] ?? 0) + v * (s.runsPresent / Math.max(1, s.totalRuns))
    }
    rec.unclassified = (rec.unclassified ?? 0) + s.unclassifiedMs * (s.runsPresent / Math.max(1, s.totalRuns))
    out.set(s.device, rec)
  }
  return out
}

function mainReport (data: BenchData): string {
  const L: string[] = []
  L.push('# Mobile election profiling: benchmark report', '')
  L.push(`Generated ${data.generated} by \`vt profile bench\` over ${data.runs.length} run${data.runs.length === 1 ? '' : 's'} (n = ${data.runs.length}).${data.runs.length < 5 ? ' Fewer than 5 runs: the statistics across runs are thin, and with one run there is no spread.' : ''}`, '', LEGEND, '')
  L.push('Topic reports: [device comparison](device-comparison.md), [bottlenecks](bottlenecks.md), [critical path](critical-path.md), [network](network.md), [crypto](crypto.md), [optimization](optimization.md). Machine-readable: `../metrics/`. Pages: `../visualizations/`.', '')
  L.push('## Runs', '', '| Run | Source | Trace id | Processes | Steps | Critical path span | Ends at |', '|---|---|---|---:|---:|---:|---|')
  for (const r of data.runs) L.push(`| ${r.run} | \`${r.source}\` | \`${r.traceId}\` | ${processCount(r)} | ${r.steps.length} | ${fmtMs(r.critical.spanMs)} [m+e] | ${r.critical.terminal === undefined ? '—' : `${r.critical.terminal.label} ${r.critical.terminal.step} (${r.critical.terminalReason})`} |`)
  if (data.skipped.length > 0) L.push('', `Skipped: ${data.skipped.map((s) => `\`${s.dir}\` (${s.reason})`).join('; ')}.`)
  L.push('')
  L.push('## Devices and peers', '', '| Label | Role | Platform | Model | OS | Build | App | Trace length | Methods instrumented | Runtime samples | Thread samples (with CPU) |', '|---|---|---|---|---|---|---|---:|---|---:|---:|')
  for (const d of lastFacts(data)) L.push(`| ${d.label} | ${d.role} | ${d.platform} | ${d.model ?? '—'} | ${d.os ?? '—'} | ${d.build ?? '—'} | ${d.appVersion ?? '—'} | ${fmtMs(d.traceMs)}${d.processes === undefined ? '' : ` in ${d.processes.length} app processes`} | ${patchedCell(d)} | ${d.runtimeSamples} | ${d.threadSamples} (${d.threadSamplesWithCpu}) |`)
  const restarted = lastFacts(data).filter((d) => d.processes !== undefined)
  if (restarted.length > 0) L.push('', `${restarted.map((d) => d.label).join(', ')}: the app restarted during the run, so the phone left one trace per app process; its trace length, samples and the overhead and network rows cover all of them, and methods instrumented are listed per process.`)
  L.push('', 'Each phone plays a different role, so phones are compared on the steps they share and against the host peers running the same code, not as three devices doing the same work.', '')
  L.push('## Where each device\'s step time goes, by bottleneck class (mean per run) [m]', '')
  L.push(`| Device | ${CLASSES.map((c) => CLASS_TITLES[c]).join(' | ')} | Unclassified |`, `|---|${CLASSES.map(() => '---:').join('|')}|---:|`)
  for (const [dev, rec] of classTotals(data)) {
    const isHost = lastFacts(data).find((d) => d.label === dev)?.platform === 'node'
    L.push(`| ${dev} | ${CLASSES.map((c) => (rec[c] === undefined ? (isHost && (c === 'memory' || c === 'runtime') ? 'unavailable' : '0') : fmtMs(rec[c]))).join(' | ')} | ${fmtMs(rec.unclassified ?? 0)} |`)
  }
  L.push('', 'Memory (GC) and runtime (JS stalls) overlap the other classes; the others partition the step time. Details and evidence: [bottlenecks](bottlenecks.md).', '')
  L.push('## Slowest steps per device (median per run) [m]', '')
  const byDev = new Map<string, StepStats[]>()
  for (const s of data.steps) byDev.set(s.device, [...(byDev.get(s.device) ?? []), s])
  for (const [dev, list] of byDev) {
    const top = [...list].sort((a, b) => b.perRunMs.median - a.perRunMs.median).slice(0, 5)
    L.push(`- **${dev}**: ${top.map((s) => `${s.step} ${fmtMs(s.perRunMs.median)} (${CLASS_TITLES[s.verdict].toLowerCase()}${s.unfinished > 0 ? `, ${s.unfinished} unfinished` : ''})`).join('; ')}.`)
  }
  L.push('')
  L.push('## Critical path, per run', '')
  for (const r of data.runs) {
    const top = [...r.critical.entries].sort((a, b) => b.node.wallUs - a.node.wallUs).slice(0, 5)
    L.push(`- **${r.run}**: ${fmtMs(r.critical.spanMs)} from the first step on the path to ${r.critical.terminal?.label ?? '?'} ${r.critical.terminal?.step ?? ''}; steps ${fmtMs(r.critical.stepMs)} [m], gaps with no path step running ${fmtMs(r.critical.gapMs)} [m+e]. Longest on the path: ${top.map((e) => `${e.node.label} ${e.node.step} ${us(e.node.wallUs)}${waitedOn(e.peer)}`).join('; ')}.`)
  }
  L.push('', 'Details: [critical path](critical-path.md).', '')
  L.push('## Instrumentation overhead', '')
  L.push('Never subtracted from any time above. Calibration per call is measured on the device at install; the overhead is that cost × the calls the trace counts [e]. The trace sink\'s own write time is measured on the device [m].', '')
  L.push('| Run | Device | Leaf ns | Fold ns | Emit ns | Then ns | Folded+leaf calls | Spans | Carried thens | Overhead [e] | Share of trace | Sink write [m] | Share |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|')
  for (const r of data.runs) {
    for (const o of r.overhead) {
      const c = o.calibration
      L.push(`| ${r.run} | ${o.device} | ${c?.leafNs ?? 'unavailable'} | ${c?.foldNs ?? 'unavailable'} | ${c?.emitNs ?? 'unavailable'} | ${c?.thenNs ?? 'unavailable'} | ${o.aggCalls} | ${o.emittedSpans} | ${o.carriedThens} | ${us(o.estUs)} | ${o.estUs === null ? 'unavailable' : pct(o.estUs / 1000, o.traceMs)} | ${us(o.sinkWriteUs)} | ${o.sinkWriteUs === null ? 'unavailable' : pct(o.sinkWriteUs / 1000, o.traceMs)} |`)
    }
  }
  L.push('')
  L.push(...measuredOverheadSection(data))
  L.push('## Not recorded / unavailable', '')
  for (const u of unavailableList(data)) L.push(`- ${u}`)
  L.push('', '## Raw inputs', '', 'Kept locally under `raw-traces/` and `execution-logs/` (git-ignored). Check a copy against its SHA-256 before re-using it.', '', ...rawTable(data), '')
  return L.join('\n') + '\n'
}

/** Profiled vs unprofiled runs of the same verbs, from commands.log [m] (baseline.ts). */
function measuredOverheadSection (data: BenchData): string[] {
  const m = data.measuredOverhead
  const L: string[] = ['### Measured: the same commands with and without the profiler [m]', '']
  if (m.unavailable !== null) {
    L.push(`Unavailable: ${m.unavailable}. The estimate above is all there is.`, '')
    return L
  }
  const pct = (v: number | null): string => (v === null ? 'n/a' : `${v >= 0 ? '+' : '−'}${Math.abs(v * 100).toFixed(1)}%`)
  const sign = (v: number | null): string => (v === null ? 'n/a' : `${v >= 0 ? '+' : '−'}${fmtMs(Math.abs(v))}`)
  const med = (s: Stats | undefined): string => (s === undefined ? 'not run' : `${fmtMs(s.median)} (n=${s.n}${s.stddev === null ? '' : `, sd ${fmtMs(s.stddev)}`})`)
  const all = [...m.profiledRuns, ...m.baselineRuns]
  const unreadable = all.reduce((a, r) => a + r.unreadable, 0)
  L.push(`Both sides are read from each run's ev/commands.log, which \`vt run\` writes whether or not it profiles: ${m.profiledRuns.length} profiled run(s), ${m.baselineRuns.length} unprofiled. A difference is each command's median total per run, profiled minus unprofiled; nothing is subtracted anywhere. A difference no larger than the spread (the larger standard deviation), or with fewer than 2 runs on a side, is marked "within noise": it is not evidence of overhead. Many commands wait on other peers, so their time is the network's as much as this peer's.`, '')
  L.push(`Whole run (first command to last): profiled ${med(m.span.profiled)}, unprofiled ${med(m.span.baseline)}, difference ${sign(m.span.diffMs)} (${pct(m.span.diffShare)}).`, '')
  const failedP = m.profiledRuns.reduce((a, r) => a + r.failed, 0)
  const failedB = m.baselineRuns.reduce((a, r) => a + r.failed, 0)
  L.push(`Commands that returned ok=false: profiled ${failedP}, unprofiled ${failedB} (counted in every time below, never dropped).${unreadable > 0 ? ` Lines that did not parse: ${unreadable} (not shown).` : ''}`, '')
  L.push('| Peer | Command | Profiled median per run | Unprofiled median per run | Difference | Share | Calls (p / u) | Failed (p / u) | Verdict |', '|---|---|---:|---:|---:|---:|---:|---:|---|')
  for (const r of m.rows) {
    const verdict = r.diffMs === null ? (r.profiled === undefined ? 'only unprofiled' : 'only profiled') : r.withinSpread ? 'within noise' : r.diffMs > 0 ? 'slower profiled' : 'faster profiled'
    L.push(`| ${r.peer} | ${r.verb} | ${med(r.profiled)} | ${med(r.baseline)} | ${sign(r.diffMs)} | ${pct(r.diffShare)} | ${r.calls.profiled} / ${r.calls.baseline} | ${r.failed.profiled} / ${r.failed.baseline} | ${verdict} |`)
  }
  L.push('', `Sources: ${all.map((r) => `\`${r.source}\``).join(', ')}.`, '')
  return L
}

function waitedOn (peer: { byServer: Record<string, { n: number, peerUs: number, transitUs: number }> } | undefined): string {
  if (peer === undefined) return ''
  const top = Object.entries(peer.byServer).sort((a, b) => (b[1].peerUs + b[1].transitUs) - (a[1].peerUs + a[1].transitUs)).slice(0, 2)
  if (top.length === 0) return ''
  return ` (waited on ${top.map(([l, v]) => `${l}: ${v.n} requests, processing ${us(v.peerUs)}, transit ${us(v.transitUs)}`).join('; ')})`
}

function deviceComparison (data: BenchData): string {
  const L: string[] = []
  L.push('# Device comparison', '', LEGEND, '')
  L.push(`Per step and device: the step's total wall time in a run, across runs (n = runs where the step ran), then across individual calls. ${data.runs.length} run(s).`, '')
  const steps = [...new Set(data.steps.map((s) => s.step))].sort()
  for (const step of steps) {
    const rows = data.steps.filter((s) => s.step === step)
    L.push(`## ${step}`, '', `| Device | Role | Runs | Calls | ${STATS_HEAD} | Per call: median | Per call: P90 | Verdict |`, `|---|---|---:|---:|${STATS_SEP}|---:|---:|---|`)
    for (const s of rows) L.push(`| ${s.device} | ${s.role} | ${s.runsPresent}/${s.totalRuns} | ${s.calls} | ${statsCells(s.perRunMs)} | ${fmtMs(s.perCallMs.median)} | ${fmtMs(s.perCallMs.p90)} | ${CLASS_TITLES[s.verdict]}${s.unfinished > 0 ? ` (${s.unfinished} unfinished)` : ''}${s.threw > 0 ? ` (${s.threw} threw)` : ''} |`)
    L.push('')
  }
  L.push('## Startup', '')
  L.push('| Run | Device | Cold launch (am start -W) [m] | JS start to profiler ready [m] |', '|---|---|---:|---:|')
  for (const r of data.runs) {
    for (const d of r.devices) {
      if (d.platform === 'node') continue
      const launches = d.launches.filter((l) => typeof l.totalMs === 'number').map((l) => `${l.totalMs} ms${l.launchState === undefined ? '' : ` (${String(l.launchState)})`}`)
      const readyOf = (su: Record<string, number> | null): string => (su !== null && typeof su.profilerReadyUs === 'number' && typeof su.executeJavaScriptBundleEntryPointStart === 'number' ? fmtMs((su.profilerReadyUs - su.executeJavaScriptBundleEntryPointStart) / 1000) : 'unavailable')
      const ready = d.processes === undefined ? readyOf(d.startup) : d.processes.map((p) => readyOf(p.startup)).join(' / ')
      L.push(`| ${r.run} | ${d.label} | ${launches.length > 0 ? launches.join(', ') : (/iOS/.test(d.os ?? '') ? 'unavailable on iOS' : 'not recorded')} | ${ready} |`)
    }
  }
  L.push('')
  return L.join('\n') + '\n'
}

function bottlenecks (data: BenchData): string {
  const L: string[] = []
  L.push('# Bottlenecks', '', LEGEND, '')
  L.push('Every significant operation gets one of the eight classes. Each step is split exactly like the step report (the deepest instrumented call wins each instant; leaf time moves out of its host span); categories map to classes:', '')
  L.push('- **CPU-bound**: crypto, encode/decode, SQL, transaction build, local reads, app code.')
  L.push('- **Network-bound**: dial, rpc, remote reads, consensus round trips, sync transfers, cadre strand/relay waits, minus the matched peer processing.')
  L.push('- **Peer-bound**: the answering peers\' handler time behind the step\'s matched keyed requests (capped at the network time it is inside of), and the vote pool\'s long-poll for other voters.')
  L.push('- **Storage-bound**: key-value store leaves (LevelDB), block storage, disk flushes.')
  L.push('- **Synchronization-bound**: time queued behind a lock (SQL exec mutex, optimystic latches).')
  L.push(`- **Initialization-bound**: setup repeated per use: key generation, key derivation or SQL planning at ${SETUP_PER_USE} or more per use.`)
  L.push(`- **Memory-bound** / **Runtime-bound**: GC time / JS-thread stalls from the device's 1 s samples. They overlap the other classes, so they decide the verdict only at ${Math.round(GC_VERDICT_SHARE * 100)}% (GC) / ${Math.round(STALL_VERDICT_SHARE * 100)}% (stalls) of the wall and at least half the largest other class. Unavailable on host peers.`)
  L.push(`- **Unclassified**: time no instrumented call covers and timer waits set outside network or pool work; a row that is at least ${Math.round(UNCLASSIFIED_VERDICT_SHARE * 100)}% unclassified gets no class.`, '')
  const cols = [...CLASSES, 'unclassified']
  const head = `| What | Runs | Calls | Mean wall/run | Verdict | Share | ${cols.map((c) => (c === 'unclassified' ? 'Uncl.' : CLASS_TITLES[c as keyof typeof CLASS_TITLES].replace('-bound', ''))).join(' | ')} |`
  const sep = `|---|---:|---:|---:|---|---:|${cols.map(() => '---:').join('|')}|`
  const devices = [...new Set(data.bottlenecks.map((b) => b.device))]
  for (const dev of devices) {
    L.push(`## ${dev}`, '')
    for (const kind of ['step', 'inbound', 'operation'] as const) {
      const rows = data.bottlenecks.filter((b) => b.device === dev && b.kind === kind && b.wallMs >= 10)
      if (rows.length === 0) continue
      L.push(`### ${kind === 'step' ? 'Steps' : kind === 'inbound' ? 'Work for other peers (inbound protocols; a handler stays open for its stream\'s life)' : 'Heaviest operations by own time (span names, every root kind; summed over concurrent calls, so it can exceed the run)'}`, '', head, sep)
      for (const b of rows.slice(0, kind === 'operation' ? 25 : 60)) L.push(`| ${b.what} | ${b.runs} | ${b.n} | ${fmtMs(b.wallMs)} | ${CLASS_TITLES[b.verdict]} | ${Math.round(b.share * 100)}% | ${cols.map((c) => (c === 'unclassified' ? fmtMs(b.unclassifiedMs) : fmtMs(b.classMs[c] ?? null))).join(' | ')} |`)
      L.push('')
      if (kind === 'step') {
        for (const b of rows.filter((x) => x.wallMs >= 100)) {
          L.push(`**${b.what}** (${CLASS_TITLES[b.verdict]}):`, '')
          for (const e of b.evidence) L.push(`- ${e}`)
          for (const u of b.unavailable) L.push(`- unavailable: ${u}`)
          L.push('')
        }
      }
    }
  }
  return L.join('\n') + '\n'
}

function criticalPathReport (data: BenchData): string {
  const L: string[] = []
  L.push('# Critical path', '', LEGEND, '')
  L.push('Walked back from the terminal step (certification when the run reached it, else the tally, else the results read, else the last step to end): each step\'s predecessor is the step that ended last before it began, preferring what the election lifecycle says it waits for (the last keyholder release before certification, the last vote before a release...). The precedence comes from timing and those rules, not from a recorded causal link (the wire carries no trace context). A gap is time when no step on the path ran: a person tapping, the run script, or a wait outside any profiled step.', '')
  for (const r of data.runs) {
    const c = r.critical
    L.push(`## ${r.run}`, '', c.clock, '')
    L.push(`Terminal: ${c.terminal === undefined ? 'none' : `${c.terminal.label} ${c.terminal.step}`} (${c.terminalReason}). Span ${fmtMs(c.spanMs)} [m+e]; steps on the path ${fmtMs(c.stepMs)} [m]; gaps ${fmtMs(c.gapMs)} [m+e].`, '')
    L.push('| # | Start (NPT) [e] | Device | Step | Wall [m] | Gap before [e] | Chosen by | Keyed requests (matched) | Waited on: processing / transit [m] | Class |', '|---:|---|---|---|---:|---:|---|---:|---|---|')
    const verdictOf = new Map<string, string>()
    for (const s of r.steps) verdictOf.set(`${s.device}|${s.startMs.toFixed(3)}`, CLASS_TITLES[s.verdict])
    c.entries.forEach((e, i) => {
      const p = e.peer
      const by = p === undefined ? '' : Object.entries(p.byServer).sort((a, b) => (b[1].peerUs + b[1].transitUs) - (a[1].peerUs + a[1].transitUs)).slice(0, 3).map(([l, v]) => `${l} ${us(v.peerUs)} / ${us(v.transitUs)}`).join('; ')
      L.push(`| ${i + 1} | ${nptOf(e.node.startMs)} | ${e.node.label} | ${e.node.step}${e.node.ended ? '' : ' (unfinished)'} | ${us(e.node.wallUs)} | ${fmtMs(e.gapBeforeMs)} | ${e.rule}${e.ruleWhy !== undefined && e.rule !== 'terminal' ? ` (${e.ruleWhy})` : ''} | ${p === undefined ? '—' : `${p.calls} (${p.matched})`} | ${by || '—'} | ${verdictOf.get(`${e.node.label}|${e.node.startMs.toFixed(3)}`) ?? '—'} |`)
    })
    L.push('')
  }
  L.push('## Across runs', '', `Path span: ${data.pathSpanMs === undefined ? 'unavailable' : `median ${fmtMs(data.pathSpanMs.median)}, min ${fmtMs(data.pathSpanMs.min)}, max ${fmtMs(data.pathSpanMs.max)} (n=${data.pathSpanMs.n})`}.`, '')
  L.push('| Device | Step | Runs on the path | Occurrences | Median wall | Max wall |', '|---|---|---:|---:|---:|---:|')
  for (const f of data.pathFrequency.slice(0, 40)) L.push(`| ${f.device} | ${f.step} | ${f.runs}/${data.runs.length} | ${f.occurrences} | ${fmtMs(f.wallMs.median)} | ${fmtMs(f.wallMs.max)} |`)
  L.push('')
  return L.join('\n') + '\n'
}

function network (data: BenchData): string {
  const L: string[] = []
  L.push('# Network', '', LEGEND, '')
  L.push('Requests are matched to the handler that answered them on the other process by the 8-hex join key the request and the handler both record (RepoClient get/pend/commit and ClusterClient update against CoordinatorRepo get/pend/commit and ClusterService processRecord). Per request: the wait (the request call), the answering peer\'s processing (its handler span) and the remainder (transit and queueing: network, relay, the peer\'s inbound queue). Each is a duration on one clock.', '')
  for (const r of data.runs) {
    L.push(`## ${r.run}`, '')
    L.push(`Keyed requests ${r.matches.clientCalls}, handler spans ${r.matches.serverCalls}, matched ${r.matches.matched} (${r.matches.crossDomain} across clock domains). Peer suffixes resolved to a process: ${Object.keys(r.peerOwners).length}.`, '')
    L.push('### Clock corrections [e]', '', `Reference: ${r.reference} clock. A request contains its handler, so each candidate pair bounds the clock difference; the correction is the value inside the most bounds at once.`, '')
    L.push('| Domain | Correction | Interval | Pairs behind it | Via | Status |', '|---|---:|---|---:|---|---|')
    for (const o of Object.values(r.offsets)) L.push(`| ${o.domain} | ${o.offsetMs === null ? 'unavailable' : `${o.offsetMs.toFixed(1)} ms`} | ${o.loMs === null ? '—' : `${o.loMs.toFixed(1)} .. ${(o.hiMs as number).toFixed(1)} ms`} | ${o.pairs} | ${o.via.join(' → ') || '—'} | ${o.status} |`)
    L.push('', '| Pair | Direct estimate | Interval | Pairs (of candidates) | Residual vs solved |', '|---|---:|---|---:|---:|')
    for (const p of r.pairs) L.push(`| ${p.a} ↔ ${p.b} | ${p.deltaMs.toFixed(1)} ms | ${p.loMs.toFixed(1)} .. ${p.hiMs.toFixed(1)} | ${p.cover} (${p.candidates}) | ${p.residualMs === null ? '—' : `${p.residualMs.toFixed(1)} ms`} |`)
    L.push('', 'A large residual means the two devices\' clocks drifted during the run, or one direct estimate rests on few pairs; durations are unaffected.', '')
    L.push('### Who waited on whom [m]', '', '| Requester | Answered by | Requests | Wait median | Wait P90 | Processing median | Processing P90 | Transit median | Transit P90 | Transit max |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|')
    for (const m of r.matrix) L.push(`| ${m.client} | ${m.server} | ${m.n} | ${fmtMs(m.wait.median)} | ${fmtMs(m.wait.p90)} | ${fmtMs(m.peer.median)} | ${fmtMs(m.peer.p90)} | ${fmtMs(m.transit.median)} | ${fmtMs(m.transit.p90)} | ${fmtMs(m.transit.max)} |`)
    L.push('', '### Per device [m]', '', '| Device | Open connections (min / mean / max) | Dial spans (threw) | Dials folded | Noise frames out / in | Noise bytes out / in |', '|---|---|---:|---:|---|---|')
    for (const n of r.network) L.push(`| ${n.label} | ${n.connections === null ? 'unavailable (host: not sampled)' : `${n.connections.min} / ${n.connections.mean.toFixed(1)} / ${n.connections.max}`} | ${n.dials.spans} (${n.dials.threw}) | ${n.dials.folded} | ${n.noiseFramesOut ?? 'unavailable'} / ${n.noiseFramesIn ?? 'unavailable'} | ${bytes(n.noiseBytesOut)} / ${bytes(n.noiseBytesIn)} |`)
    L.push('', 'Noise bytes are the ciphertext out of the link encrypt and the plaintext out of the link decrypt (sized leaves); per-peer bytes are unavailable.', '')
  }
  return L.join('\n') + '\n'
}

function crypto (data: BenchData): string {
  const L: string[] = []
  L.push('# Crypto', '', LEGEND, '')
  L.push('Exact totals per category come from the folded leaf time [m]. Per operation, call counts, min and max are exact [m]; quantiles and the mean are histogram estimates [h]. `crypto.encrypt` / `crypto.decrypt` are the Noise link; `.data` is ballots, envelopes and pool votes. An async call\'s time to settle is listed apart from its JS time.', '')
  const devices = [...new Set(data.crypto.map((c) => c.device))]
  for (const dev of devices) {
    L.push(`## ${dev}`, '')
    const totals = new Map<string, { calls: number, us: number, threw: number }>()
    for (const r of data.runs) for (const c of r.cryptoCats) {
      if (c.device !== dev) continue
      const t = totals.get(c.cat) ?? { calls: 0, us: 0, threw: 0 }
      t.calls += c.calls
      t.us += c.us
      t.threw += c.threw
      totals.set(c.cat, t)
    }
    const enc = [...totals.entries()].filter(([c]) => c.startsWith('crypto.encrypt')).reduce((a, [, t]) => a + t.us, 0)
    const dec = [...totals.entries()].filter(([c]) => c.startsWith('crypto.decrypt')).reduce((a, [, t]) => a + t.us, 0)
    L.push(`Encryption ${us(enc / data.runs.length)} vs decryption ${us(dec / data.runs.length)} per run [m].`, '')
    L.push('| Category | Calls (all runs) | Self time per run [m] | Threw |', '|---|---:|---:|---:|')
    for (const [c, t] of [...totals.entries()].sort((a, b) => b[1].us - a[1].us)) L.push(`| ${c} | ${t.calls} | ${us(t.us / data.runs.length)} | ${t.threw} |`)
    L.push('', '| Operation | Category | Runs | Calls [m] | Min [m] | Median [h] | Mean [h] | P90 [h] | P95 [h] | P99 [h] | Max [m] | Bytes in / out [m] |', '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|')
    for (const c of data.crypto.filter((x) => x.device === dev && x.hist.n > 0).slice(0, 40)) {
      const h = c.hist
      L.push(`| ${c.name}${c.settle ? ' (time to settle)' : ''} | ${c.cat} | ${c.runs} | ${h.n} | ${us(h.min)} | ${us(h.p50Est)} | ${us(h.meanEst)} | ${us(h.p90Est)} | ${us(h.p95Est)} | ${us(h.p99Est)} | ${us(h.max)} | ${bytes(h.bytesIn)} / ${bytes(h.bytesOut)} |`)
    }
    L.push('')
  }
  if (devices.length === 0) L.push('No crypto histograms in the traces (format v1 traces carry none).', '')
  return L.join('\n') + '\n'
}

function optimization (data: BenchData): string {
  const L: string[] = []
  L.push('# Optimization candidates', '', LEGEND, '')
  L.push('Ranked by measured time, each with the class and the measurements behind it. This lists where the time measurably goes; it does not claim a fix would recover it.', '')
  L.push('## Steps, by mean wall per run', '', '| # | Device | Step | Mean wall/run | Class | What dominates |', '|---:|---|---|---:|---|---|')
  const steps = data.bottlenecks.filter((b) => b.kind === 'step').sort((a, b) => b.wallMs - a.wallMs).slice(0, 20)
  steps.forEach((b, i) => L.push(`| ${i + 1} | ${b.device} | ${b.what} | ${fmtMs(b.wallMs)} | ${CLASS_TITLES[b.verdict]} (${Math.round(b.share * 100)}%) | ${(b.evidence[0] ?? '').replace(/\|/g, '/')} |`))
  L.push('', '## Operations, by own time per run', '', '| # | Device | Operation | Own time/run | Calls | Class |', '|---:|---|---|---:|---:|---|')
  const ops = data.bottlenecks.filter((b) => b.kind === 'operation').sort((a, b) => b.wallMs - a.wallMs).slice(0, 25)
  ops.forEach((b, i) => L.push(`| ${i + 1} | ${b.device} | ${b.what} | ${fmtMs(b.wallMs)} | ${b.n} | ${CLASS_TITLES[b.verdict]} |`))
  const init = data.bottlenecks.filter((b) => b.evidence.some((e) => e.startsWith('Initialization:')))
  L.push('', '## Setup repeated per use', '')
  if (init.length === 0) L.push('None found: no key generation, key derivation or SQL planning ran at the repeated-per-use rate in any significant operation.')
  for (const b of init) for (const e of b.evidence.filter((x) => x.startsWith('Initialization:'))) L.push(`- ${b.device} ${b.what}: ${e}`)
  const stalls = data.bottlenecks.filter((b) => b.kind === 'step' && typeof b.classMs.runtime === 'number' && (b.classMs.runtime as number) >= 0.1 * b.wallMs && b.wallMs >= 100).sort((a, b) => (b.classMs.runtime as number) - (a.classMs.runtime as number))
  L.push('', '## JS-thread stalls of 10% or more of a step', '')
  if (stalls.length === 0) L.push('None.')
  for (const b of stalls) L.push(`- ${b.device} ${b.what}: stalled ${fmtMs(b.classMs.runtime)} of ${fmtMs(b.wallMs)} per run [m].`)
  L.push('')
  return L.join('\n') + '\n'
}

export function renderReports (data: BenchData): Record<string, string> {
  return {
    'main-report.md': mainReport(data),
    'device-comparison.md': deviceComparison(data),
    'bottlenecks.md': bottlenecks(data),
    'critical-path.md': criticalPathReport(data),
    'network.md': network(data),
    'crypto.md': crypto(data),
    'optimization.md': optimization(data)
  }
}
