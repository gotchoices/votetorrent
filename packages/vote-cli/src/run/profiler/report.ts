// `vt profile report <state>`: reads a profiled run's traces (<state>/ev/profile/*.trace.jsonl), CPU
// profiles (<state>/profile-cpu/<label>/*.cpuprofile) and results.json, and writes into
// <state>/ev/profile/report/:
//   PROFILE-REPORT.md   per-step breakdowns, leg rollups, run-wide totals, slowest-step narratives
//   steps.csv           one row per verb call with its category breakdown
//   summary.json        the same numbers, machine readable
//   trace.perfetto.json chrome-trace JSON (open in ui.perfetto.dev)
// Every output holds names, categories, durations and counts only.

import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync } from 'node:fs'
import { basename, join } from 'node:path'
import { renderRelaySection } from './relay-report.js'
import {
  UNATTRIBUTED,
  breakdownOf,
  catOf,
  cpuInWindow,
  effectiveCat,
  indexCpu,
  indexTrace,
  nameOf,
  profileIntervalUs,
  readCpuProfile,
  readTrace,
  rootWindow,
  sweepRoot,
  type Breakdown,
  type CpuIndex,
  type ProcessTrace,
  type TraceIndex,
  type TraceRoot,
  type TraceSpan
} from './analyze.js'

/** Report columns: span categories grouped into the families the question asks about. */
export const FAMILIES: ReadonlyArray<{ family: string, title: string, test: (cat: string) => boolean }> = [
  { family: 'sign', title: 'Signing', test: (c) => c === 'crypto.sign' },
  { family: 'verify', title: 'Signature checks', test: (c) => c === 'crypto.verify' },
  { family: 'ecdh', title: 'Key exchange (ECDH)', test: (c) => c === 'crypto.ecdh' || c === 'crypto.keygen' },
  // crypto.encrypt = the Noise link (phones), crypto.encrypt.data = ballots, envelopes, pool votes
  { family: 'encrypt', title: 'Encryption', test: (c) => c === 'crypto.encrypt' || c.startsWith('crypto.encrypt.') },
  { family: 'decrypt', title: 'Decryption', test: (c) => c === 'crypto.decrypt' || c.startsWith('crypto.decrypt.') },
  // older traces recorded both directions as crypto.cipher
  { family: 'cipher', title: 'Encryption + decryption (older trace) and key derivation', test: (c) => c === 'crypto.cipher' || c === 'crypto.kdf' },
  { family: 'hash', title: 'Hashing', test: (c) => c === 'crypto.hash' },
  { family: 'sql', title: 'SQL run', test: (c) => c === 'sql.exec' || c === 'sql.engine' || c === 'sql.maint' || c === 'sql.watch' },
  { family: 'sqlplan', title: 'SQL planning', test: (c) => c === 'sql.plan' },
  { family: 'sqlcheck', title: 'SQL checks + functions', test: (c) => c === 'sql.check' || c === 'sql.udf' },
  { family: 'sqlcommit', title: 'SQL commit', test: (c) => c === 'sql.commit' },
  { family: 'rows', title: 'Row read/write (vtab)', test: (c) => c === 'sql.vtab' },
  { family: 'txn', title: 'Transaction build', test: (c) => c === 'txn.tree' || c === 'txn.collection' || c === 'txn.session' || c === 'txn.transact' || c === 'txn.coord' },
  { family: 'readlocal', title: 'Local reads + storage', test: (c) => c === 'read.cache' || c === 'read.source' || c === 'storage' },
  { family: 'flush', title: 'Disk flush waits', test: (c) => c === 'storage.flush' },
  { family: 'readremote', title: 'Reads from peers + consults', test: (c) => c === 'read.remote' || c === 'repo.get' || c === 'read.consult' },
  { family: 'pend', title: 'Pend round trips', test: (c) => c === 'rpc.pend' || c === 'repo.pend' },
  { family: 'commit', title: 'Commit round trips', test: (c) => c === 'rpc.commit' || c === 'repo.commit' || c === 'rpc.cancel' },
  { family: 'consensus', title: 'Cluster consensus (incl. waiting on peers)', test: (c) => c.startsWith('cluster.') || c === 'txn.cluster' || c === 'rpc.cluster' || c === 'txn.net' || c === 'txn.validate' || c.startsWith('repo.') },
  { family: 'net', title: 'Network (dial/rpc)', test: (c) => c.startsWith('net.') || c === 'rpc.repo' },
  { family: 'sync', title: 'Sync / backfill', test: (c) => c === 'sync' },
  { family: 'cadre', title: 'Cadre (strand/control/join)', test: (c) => c.startsWith('cadre') },
  { family: 'poolwait', title: 'Vote pool waiting (long-poll for other voters)', test: (c) => c === 'pool.wait' },
  { family: 'pool', title: 'Vote pool work', test: (c) => c === 'pool' },
  { family: 'timer', title: 'Timer waits', test: (c) => c === 'timer' },
  { family: 'app', title: 'App logic (engine/workflow/core)', test: (c) => c === 'engine' || c === 'workflow' || c === 'core' },
  { family: 'unattributed', title: 'Unattributed', test: (c) => c === UNATTRIBUTED },
  { family: 'other', title: 'Other', test: () => true }
]

export function familyOf (cat: string): string {
  for (const f of FAMILIES) if (f.test(cat)) return f.family
  return 'other'
}

/** Families that are an open handler or a wait, not work. */
const IDLE_FAMILIES: ReadonlySet<string> = new Set(['unattributed', 'timer', 'poolwait'])

const CRYPTO_CATS = { has: (c: string): boolean => c.startsWith('crypto.') }

export interface StepRow {
  label: string
  role: string
  verb: string
  leg: string
  startEpochMs: number
  wallUs: number
  families: Record<string, number>
  cats: Record<string, number>
  counts: Record<string, number>
  cpu?: { busyUs: number, byCat: Record<string, number>, cryptoUs: number }
  remote?: { us: Record<string, number>, rpcs: number, matched: number, waitUs: number }
  detached: { spans: number, us: number }
  top: { name: string, n: number, inclUs: number, exclUs: number }[]
}

interface ProcData {
  trace: ProcessTrace
  idx: TraceIndex
  cpu?: CpuIndex
  intervalUs: number
  excl: Map<number, Map<number, number>>
  windows: Map<number, { t0: number, end: number }>
}

function familiesOf (b: Breakdown): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [cat, us] of Object.entries(b.us)) {
    const f = familyOf(cat)
    out[f] = (out[f] ?? 0) + us
  }
  return out
}

function addInto (a: Record<string, number>, b: Record<string, number>, scale = 1): void {
  for (const [k, v] of Object.entries(b)) a[k] = (a[k] ?? 0) + v * scale
}

const ms = (us: number): string => (us / 1000).toFixed(us >= 100000 ? 0 : 1)
const pct = (part: number, whole: number): string => (whole <= 0 ? '0' : ((100 * part) / whole).toFixed(part / whole >= 0.1 ? 0 : 1))

interface LegWindow { leg: string, startMs: number, endMs: number }

function legWindows (state: string): LegWindow[] {
  try {
    const r = JSON.parse(readFileSync(join(state, 'ev', 'results.json'), 'utf8')) as { legs?: { leg: string }[], steps?: { name: string, startMs: number, endMs: number }[] }
    const legs = new Set((r.legs ?? []).map((l) => l.leg))
    return (r.steps ?? []).filter((s) => legs.has(s.name)).map((s) => ({ leg: s.name, startMs: s.startMs, endMs: s.endMs }))
  } catch {
    return []
  }
}

function legAt (legs: readonly LegWindow[], epochMs: number): string {
  for (const l of legs) if (epochMs >= l.startMs && epochMs <= l.endMs) return l.leg
  return '(between legs)'
}

function toEpochMs (t: ProcessTrace, us: number): number {
  return t.epochMs + (us - t.startUs) / 1000
}

/** The descendants of a span (by resolved parent), itself included. */
function subtree (idx: TraceIndex, id: number): number[] {
  const out: number[] = [id]
  for (let i = 0; i < out.length; i++) for (const c of idx.children.get(out[i] as number) ?? []) out.push(c)
  return out
}

export interface ReportResult {
  dir: string
  steps: StepRow[]
  files: string[]
}

export async function buildReport (state: string, opts: { baseline?: string, out?: string } = {}): Promise<ReportResult> {
  const traceDir = join(state, 'ev', 'profile')
  const outDir = opts.out ?? join(traceDir, 'report')
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const traceFiles = readdirSync(traceDir).filter((f) => f.endsWith('.trace.jsonl')).sort()
  const procs: ProcData[] = []
  let badLines = 0
  for (const f of traceFiles) {
    const { trace, bad } = await readTrace(join(traceDir, f))
    badLines += bad
    // phone traces run on their own clock: the device report (device-report.ts) reads them
    if (trace.device !== undefined) continue
    procs.push({ trace, idx: indexTrace(trace), intervalUs: 1000, excl: new Map(), windows: new Map() })
  }
  // CPU profiles: main thread (tid 0) of each pid
  const cpuRoot = join(state, 'profile-cpu')
  const anchorReport: { label: string, pid: number, found: boolean, offsetUs: number }[] = []
  if (existsSync(cpuRoot)) {
    for (const label of readdirSync(cpuRoot)) {
      for (const f of readdirSync(join(cpuRoot, label))) {
        const m = /\.(\d+)\.0\.\d+\.cpuprofile$/.exec(f)
        if (m === null) continue
        const pid = Number(m[1])
        const proc = procs.find((p) => p.trace.pid === pid)
        if (proc === undefined) continue
        try {
          const prof = readCpuProfile(join(cpuRoot, label, f))
          proc.cpu = indexCpu(prof, proc.trace.anchor)
          proc.intervalUs = profileIntervalUs(prof)
          anchorReport.push({ label: proc.trace.label, pid, found: proc.cpu.anchorFound, offsetUs: Math.round(proc.cpu.offset) })
        } catch {
          // an unreadable profile leaves CPU columns empty for that process
        }
      }
    }
  }
  // sweep every root
  for (const p of procs) {
    for (const root of p.trace.roots.values()) {
      const spans = p.idx.byRoot.get(root.id) ?? []
      const win = rootWindow(root, spans)
      p.windows.set(root.id, win)
      p.excl.set(root.id, sweepRoot(p.trace, p.idx, root, spans, win))
    }
  }
  // remote join index: key -> server spans (repo.*, cluster.serve) across processes
  const serverByKey = new Map<string, { p: ProcData, span: TraceSpan }[]>()
  for (const p of procs) {
    for (const [spanId, keys] of p.trace.keys) {
      const span = p.trace.spans.get(spanId)
      if (span === undefined) continue
      const cat = catOf(p.trace, span.name)
      if (!(cat.startsWith('repo.') || cat === 'cluster.serve')) continue
      const root = p.trace.roots.get(span.root)
      if (root?.kind !== 'inbound') continue
      for (const k of keys) {
        const list = serverByKey.get(k.key) ?? []
        list.push({ p, span })
        serverByKey.set(k.key, list)
      }
    }
  }
  const remoteBreakdown = (p: ProcData, span: TraceSpan): Record<string, number> => {
    const excl = p.excl.get(span.root)
    const out: Record<string, number> = {}
    if (excl === undefined) return out
    for (const id of subtree(p.idx, span.id)) {
      const s = p.trace.spans.get(id)
      if (s === undefined) continue
      let own = excl.get(id) ?? 0
      if (s.agg !== null) {
        for (const [lc, [, us]] of Object.entries(s.agg)) {
          const moved = Math.min(us, own)
          if (moved > 0) {
            out[lc] = (out[lc] ?? 0) + moved
            own -= moved
          }
        }
      }
      if (own > 0) {
        const c = effectiveCat(p.trace, p.idx, s)
        out[c] = (out[c] ?? 0) + own
      }
    }
    return out
  }

  const legs = legWindows(state)
  const steps: StepRow[] = []
  for (const p of procs) {
    // verb roots active per instant on this process, to split CPU among concurrent verbs
    const verbRoots = [...p.trace.roots.values()].filter((r) => r.kind === 'verb' && r.end !== null)
    for (const root of verbRoots) {
      const spans = p.idx.byRoot.get(root.id) ?? []
      const win = p.windows.get(root.id) as { t0: number, end: number }
      const excl = p.excl.get(root.id) as Map<number, number>
      const b = breakdownOf(p.trace, root, spans, excl, p.idx)
      const [role, ...rest] = nameOf(p.trace, root.name).split('.')
      const verb = rest.join('.')
      const row: StepRow = {
        label: root.label,
        role: role ?? '',
        verb,
        leg: legAt(legs, toEpochMs(p.trace, root.t0)),
        startEpochMs: Math.round(toEpochMs(p.trace, root.t0)),
        wallUs: win.end - win.t0,
        families: familiesOf(b),
        cats: b.us,
        counts: b.n,
        detached: { spans: 0, us: 0 },
        top: []
      }
      // detached: spans of this root that started after it returned
      for (const s of spans) {
        if (s.t0 >= win.end) {
          row.detached.spans++
          row.detached.us += s.dur
        }
      }
      // top child operations by inclusive time (direct and nested), excluding detached
      const byName = new Map<string, { n: number, inclUs: number, exclUs: number }>()
      for (const s of spans) {
        if (s.t0 >= win.end) continue
        const key = nameOf(p.trace, s.name)
        const cell = byName.get(key) ?? { n: 0, inclUs: 0, exclUs: 0 }
        cell.n++
        cell.inclUs += Math.min(s.t0 + s.dur, win.end) - s.t0
        cell.exclUs += excl.get(s.id) ?? 0
        byName.set(key, cell)
      }
      row.top = [...byName.entries()].map(([name, c]) => ({ name, ...c })).sort((x, y) => y.exclUs - x.exclUs).slice(0, 12)
      // CPU in the window, shared among concurrently running verbs on the process
      if (p.cpu !== undefined) {
        const c = cpuInWindow(p.cpu, win.t0, win.end, p.intervalUs)
        let overlap = 1
        for (const other of verbRoots) {
          if (other === root) continue
          const ow = p.windows.get(other.id) as { t0: number, end: number }
          if (ow.t0 < win.end && ow.end > win.t0) overlap++
        }
        const busy = Object.entries(c.us).filter(([k]) => k !== 'idle').reduce((a, [, v]) => a + v, 0)
        row.cpu = { busyUs: busy / overlap, byCat: {}, cryptoUs: c.cryptoUs / overlap }
        addInto(row.cpu.byCat, Object.fromEntries(Object.entries(c.us).filter(([k]) => k !== 'idle')), 1 / overlap)
      }
      // remote work behind this step's RPCs
      const remote = { us: {} as Record<string, number>, rpcs: 0, matched: 0, waitUs: 0 }
      for (const s of spans) {
        const keys = p.trace.keys.get(s.id)
        if (keys === undefined) continue
        const cat = catOf(p.trace, s.name)
        if (!(cat === 'rpc.pend' || cat === 'rpc.commit' || cat === 'read.remote' || cat === 'rpc.cluster')) continue
        remote.rpcs++
        remote.waitUs += s.dur
        let best: Record<string, number> | undefined
        let bestUs = -1
        for (const k of keys) {
          for (const cand of serverByKey.get(k.key) ?? []) {
            if (cand.p === p) continue
            // the server span must start inside the client's call (shared host clock; 5 ms slack)
            if (cand.span.t0 < s.t0 - 5000 || cand.span.t0 > s.t0 + s.dur) continue
            if (cand.span.dur > bestUs) {
              bestUs = cand.span.dur
              best = remoteBreakdown(cand.p, cand.span)
            }
          }
        }
        if (best !== undefined) {
          remote.matched++
          addInto(remote.us, best)
        }
      }
      if (remote.rpcs > 0) row.remote = remote
      steps.push(row)
    }
  }
  steps.sort((a, b) => a.startEpochMs - b.startEpochMs)

  // run-wide: inbound and background work per process, frequent operations, crypto cross-check
  interface OpStat { n: number, us: number, exclUs: number }
  const ops = new Map<string, OpStat>()
  const leafCounts = new Map<string, [number, number]>()
  const inbound = new Map<string, { roots: number, us: number, fam: Record<string, number> }>()
  const background = new Map<string, { roots: number, us: number }>()
  const cryptoCheck: { label: string, pid: number, hookUs: number, cpuUs: number }[] = []
  for (const p of procs) {
    let hookCrypto = 0
    for (const root of p.trace.roots.values()) {
      const spans = p.idx.byRoot.get(root.id) ?? []
      const excl = p.excl.get(root.id) as Map<number, number>
      const win = p.windows.get(root.id) as { t0: number, end: number }
      for (const s of spans) {
        const key = `${catOf(p.trace, s.name)}|${nameOf(p.trace, s.name)}`
        const o = ops.get(key) ?? { n: 0, us: 0, exclUs: 0 }
        o.n++
        o.us += s.dur
        o.exclUs += excl.get(s.id) ?? 0
        ops.set(key, o)
        if (s.agg !== null) {
          for (const [c, [n, us]] of Object.entries(s.agg)) {
            const cell = leafCounts.get(c) ?? [0, 0]
            cell[0] += n
            cell[1] += us
            leafCounts.set(c, cell)
            if (CRYPTO_CATS.has(c)) hookCrypto += us
          }
        }
      }
      if (root.agg !== null) {
        for (const [c, [n, us]] of Object.entries(root.agg)) {
          const cell = leafCounts.get(c) ?? [0, 0]
          cell[0] += n
          cell[1] += us
          leafCounts.set(c, cell)
          if (CRYPTO_CATS.has(c)) hookCrypto += us
        }
      }
      if (root.kind === 'inbound') {
        const name = nameOf(p.trace, root.name)
        const cell = inbound.get(name) ?? { roots: 0, us: 0, fam: {} }
        cell.roots++
        cell.us += win.end - win.t0
        addInto(cell.fam, familiesOf(breakdownOf(p.trace, root, spans, excl, p.idx)))
        inbound.set(name, cell)
      } else if (root.kind === 'bg') {
        const name = nameOf(p.trace, root.name)
        const cell = background.get(name) ?? { roots: 0, us: 0 }
        cell.roots++
        cell.us += win.end - win.t0
        background.set(name, cell)
      }
    }
    for (const [c, [n, us]] of Object.entries(p.trace.unscoped)) {
      const cell = leafCounts.get(c) ?? [0, 0]
      cell[0] += n
      cell[1] += us
      leafCounts.set(c, cell)
      if (CRYPTO_CATS.has(c)) hookCrypto += us
    }
    if (p.cpu !== undefined) {
      let cpuCrypto = 0
      for (let i = 0; i < p.cpu.crypto.length; i++) if (p.cpu.crypto[i] === 1) cpuCrypto += p.intervalUs
      cryptoCheck.push({ label: p.trace.label, pid: p.trace.pid, hookUs: hookCrypto, cpuUs: cpuCrypto })
    }
  }

  // aggregate per verb (role.verb) and per leg
  interface Agg2 { n: number, wall: number, max: number, walls: number[], fam: Record<string, number>, counts: Record<string, number>, cpuBusy: number, remote: Record<string, number>, rpcs: number, matched: number, rpcWait: number }
  const byVerb = new Map<string, Agg2>()
  const byLeg = new Map<string, Agg2>()
  const total: Agg2 = { n: 0, wall: 0, max: 0, walls: [], fam: {}, counts: {}, cpuBusy: 0, remote: {}, rpcs: 0, matched: 0, rpcWait: 0 }
  const fold = (a: Agg2, s: StepRow): void => {
    a.n++
    a.wall += s.wallUs
    a.max = Math.max(a.max, s.wallUs)
    a.walls.push(s.wallUs)
    addInto(a.fam, s.families)
    addInto(a.counts, s.counts)
    a.cpuBusy += s.cpu?.busyUs ?? 0
    if (s.remote !== undefined) {
      addInto(a.remote, s.remote.us)
      a.rpcs += s.remote.rpcs
      a.matched += s.remote.matched
      a.rpcWait += s.remote.waitUs
    }
  }
  const empty = (): Agg2 => ({ n: 0, wall: 0, max: 0, walls: [], fam: {}, counts: {}, cpuBusy: 0, remote: {}, rpcs: 0, matched: 0, rpcWait: 0 })
  for (const s of steps) {
    const vk = `${s.role}.${s.verb}`
    fold(byVerb.get(vk) ?? byVerb.set(vk, empty()).get(vk) as Agg2, s)
    fold(byLeg.get(s.leg) ?? byLeg.set(s.leg, empty()).get(s.leg) as Agg2, s)
    fold(total, s)
  }

  // ---- outputs
  const files: string[] = []
  const write = (name: string, text: string): void => {
    const path = join(outDir, name)
    writeFileSync(path, text, { mode: 0o600 })
    files.push(path)
  }
  const famCols = FAMILIES.map((f) => f.family)

  // CSV
  const csvHead = ['start_utc', 'leg', 'label', 'role', 'verb', 'wall_ms', ...famCols.map((f) => `${f}_ms`), 'cpu_busy_ms', 'rpcs', 'rpc_wait_ms', 'remote_matched', 'detached_ms']
  const csvRows = steps.map((s) => [
    new Date(s.startEpochMs).toISOString(), s.leg, s.label, s.role, s.verb, ms(s.wallUs),
    ...famCols.map((f) => ms(s.families[f] ?? 0)),
    ms(s.cpu?.busyUs ?? 0), String(s.remote?.rpcs ?? 0), ms(s.remote?.waitUs ?? 0), String(s.remote?.matched ?? 0), ms(s.detached.us)
  ].join(','))
  write('steps.csv', [csvHead.join(','), ...csvRows].join('\n') + '\n')

  // summary.json
  const verbsJson = [...byVerb.entries()].map(([verb, a]) => ({ verb, n: a.n, wallMs: a.wall / 1000, maxMs: a.max / 1000, familiesMs: Object.fromEntries(Object.entries(a.fam).map(([k, v]) => [k, Math.round(v / 100) / 10])), counts: a.counts }))
  write('summary.json', JSON.stringify({
    tool: 'vt-profile',
    state: basename(state),
    processes: procs.map((p) => ({ label: p.trace.label, pid: p.trace.pid, roots: p.trace.roots.size, spans: p.trace.spans.size, stats: p.trace.endStats ?? null })),
    badLines,
    anchors: anchorReport,
    totalStepWallMs: total.wall / 1000,
    familiesMs: Object.fromEntries(Object.entries(total.fam).map(([k, v]) => [k, Math.round(v / 100) / 10])),
    leafCounts: Object.fromEntries([...leafCounts.entries()].map(([k, [n, us]]) => [k, { n, ms: Math.round(us / 100) / 10 }])),
    cryptoCheck,
    verbs: verbsJson
  }, null, 1) + '\n')

  // Perfetto: verb and boot roots, inbound roots >= 5 ms, spans >= 0.5 ms
  const events: unknown[] = []
  for (const [pi, p] of procs.entries()) {
    const pid = pi + 1
    events.push({ ph: 'M', name: 'process_name', pid, args: { name: `${p.trace.label} (${p.trace.pid})` } })
    let lane = 0
    const laneOf = new Map<number, number>()
    for (const root of p.trace.roots.values()) {
      const win = p.windows.get(root.id) as { t0: number, end: number }
      const dur = win.end - win.t0
      if (!(root.kind === 'verb' || root.kind === 'boot' || (root.kind === 'inbound' && dur >= 5000))) continue
      const tid = root.kind === 'verb' ? 1 + (laneOf.size % 4) : root.kind === 'boot' ? 10 : 20 + (lane++ % 8)
      laneOf.set(root.id, tid)
      events.push({ ph: 'X', pid, tid, ts: win.t0, dur, name: nameOf(p.trace, root.name), cat: root.kind })
      for (const s of p.idx.byRoot.get(root.id) ?? []) {
        if (s.dur < 500) continue
        events.push({ ph: 'X', pid, tid, ts: s.t0, dur: s.dur, name: nameOf(p.trace, s.name), cat: catOf(p.trace, s.name) })
      }
    }
    for (const tid of [1, 2, 3, 4]) events.push({ ph: 'M', name: 'thread_name', pid, tid, args: { name: `verbs ${tid}` } })
    events.push({ ph: 'M', name: 'thread_name', pid, tid: 10, args: { name: 'boot' } })
  }
  // One event per line: a long run's events exceed V8's maximum string length as one JSON string.
  const perfettoPath = join(outDir, 'trace.perfetto.json')
  const fd = openSync(perfettoPath, 'w', 0o600)
  try {
    writeSync(fd, '{"displayTimeUnit":"ms","traceEvents":[\n')
    for (let i = 0; i < events.length; i += 1) writeSync(fd, (i > 0 ? ',\n' : '') + JSON.stringify(events[i]))
    writeSync(fd, '\n]}\n')
  } finally {
    closeSync(fd)
  }
  files.push(perfettoPath)

  // Markdown
  write('PROFILE-REPORT.md', renderMarkdown({ state, steps, byVerb, byLeg, total, ops, leafCounts, inbound, background, cryptoCheck, anchorReport, procs, badLines, legs }))
  return { dir: outDir, steps, files }
}

interface RenderInput {
  state: string
  steps: StepRow[]
  byVerb: Map<string, { n: number, wall: number, max: number, walls: number[], fam: Record<string, number>, counts: Record<string, number>, cpuBusy: number, remote: Record<string, number>, rpcs: number, matched: number, rpcWait: number }>
  byLeg: RenderInput['byVerb']
  total: RenderInput['byVerb'] extends Map<string, infer V> ? V : never
  ops: Map<string, { n: number, us: number, exclUs: number }>
  leafCounts: Map<string, [number, number]>
  inbound: Map<string, { roots: number, us: number, fam: Record<string, number> }>
  background: Map<string, { roots: number, us: number }>
  cryptoCheck: { label: string, pid: number, hookUs: number, cpuUs: number }[]
  anchorReport: { label: string, pid: number, found: boolean, offsetUs: number }[]
  procs: ProcData[]
  badLines: number
  legs: LegWindow[]
}

function famTitle (f: string): string {
  return FAMILIES.find((x) => x.family === f)?.title ?? f
}

function topFamilies (fam: Record<string, number>, n: number): [string, number][] {
  return Object.entries(fam).sort((a, b) => b[1] - a[1]).slice(0, n)
}

function median (xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b)
  return s.length === 0 ? 0 : s[Math.floor(s.length / 2)] as number
}

export function renderMarkdown (r: RenderInput): string {
  const L: string[] = []
  const totalWall = r.total.wall
  L.push('# Code-level profile', '')
  L.push(`Run: \`${basename(r.state)}\`. Steps profiled: ${r.steps.length} verb calls on ${r.procs.length} daemon processes.`, '')
  L.push('Each step\'s wall time is split by what was running at each instant: the deepest instrumented call wins, concurrent calls share, and waits (timers, the vote pool\'s long-poll for other voters) count only when no more specific call is running. Leaf work (signatures, hashes, ciphers, SQL functions, planning) is measured inside whatever span called it. "Unattributed" is time inside the step that no instrumented call covers (the verb\'s own code and any waits it does directly).', '')

  L.push('## Where the time goes, all steps together', '')
  L.push('| Category | Time (s) | Share of step time | Calls |', '|---|---:|---:|---:|')
  const famCalls: Record<string, number> = {}
  for (const [cat, n] of Object.entries(r.total.counts)) famCalls[familyOf(cat)] = (famCalls[familyOf(cat)] ?? 0) + n
  for (const [f, us] of topFamilies(r.total.fam, 40)) {
    if (us < 1000) continue
    L.push(`| ${famTitle(f)} | ${(us / 1e6).toFixed(1)} | ${pct(us, totalWall)}% | ${famCalls[f] ?? 0} |`)
  }
  L.push(`| **All steps** | **${(totalWall / 1e6).toFixed(1)}** | 100% | |`, '')
  if (r.total.rpcs > 0) {
    L.push(`Steps made ${r.total.rpcs} keyed calls to other peers (pend, commit, remote read, cluster update), waiting ${(r.total.rpcWait / 1e6).toFixed(1)} s in total (overlapping calls counted separately). ${r.total.matched} of them were matched to the work the answering peer did:`, '')
    L.push('| Work on the answering peer | Time (s) |', '|---|---:|')
    const rf: Record<string, number> = {}
    for (const [c, us] of Object.entries(r.total.remote)) rf[familyOf(c)] = (rf[familyOf(c)] ?? 0) + us
    for (const [f, us] of topFamilies(rf, 15)) if (us >= 1000) L.push(`| ${famTitle(f)} | ${(us / 1e6).toFixed(2)} |`)
    L.push('')
  }

  L.push('## Per leg', '')
  L.push('| Leg | Steps | Step time (s) | Top three |', '|---|---:|---:|---|')
  const legOrder = [...new Set([...r.legs.map((l) => l.leg), ...r.byLeg.keys()])]
  for (const leg of legOrder) {
    const a = r.byLeg.get(leg)
    if (a === undefined) continue
    const top = topFamilies(a.fam, 3).map(([f, us]) => `${famTitle(f)} ${pct(us, a.wall)}%`).join(', ')
    L.push(`| ${leg} | ${a.n} | ${(a.wall / 1e6).toFixed(1)} | ${top} |`)
  }
  L.push('')

  L.push('## Per step (verb), slowest total first', '')
  L.push('Times are per call (mean); the breakdown columns are shares of that verb\'s total time.', '')
  const cols = ['sign', 'verify', 'ecdh', 'encrypt', 'decrypt', 'cipher', 'hash', 'sql', 'sqlplan', 'sqlcheck', 'sqlcommit', 'rows', 'txn', 'readlocal', 'flush', 'readremote', 'pend', 'commit', 'consensus', 'net', 'sync', 'cadre', 'poolwait', 'pool', 'timer', 'app', 'unattributed']
  const short: Record<string, string> = { sign: 'sign', verify: 'verify', ecdh: 'ecdh', encrypt: 'enc', decrypt: 'dec', cipher: 'enc+dec', hash: 'hash', sql: 'sql', sqlplan: 'plan', sqlcheck: 'chk', sqlcommit: 'sqlcmt', rows: 'rows', txn: 'txn', readlocal: 'rd-loc', flush: 'flush', readremote: 'rd-peer', pend: 'pend', commit: 'commit', consensus: 'cons', net: 'net', sync: 'sync', cadre: 'cadre', poolwait: 'pwait', pool: 'pool', timer: 'timer', app: 'app', unattributed: 'unattr' }
  L.push(`| Verb | Calls | Mean (ms) | Median | Max | ${cols.map((c) => short[c]).join(' | ')} | CPU busy |`)
  L.push(`|---|---:|---:|---:|---:|${cols.map(() => '---:').join('|')}|---:|`)
  const verbs = [...r.byVerb.entries()].sort((a, b) => b[1].wall - a[1].wall)
  for (const [verb, a] of verbs) {
    const cells = cols.map((c) => {
      const v = a.fam[c] ?? 0
      return v / a.wall < 0.005 ? '' : `${pct(v, a.wall)}%`
    })
    L.push(`| ${verb} | ${a.n} | ${ms(a.wall / a.n)} | ${ms(median(a.walls))} | ${ms(a.max)} | ${cells.join(' | ')} | ${a.cpuBusy > 0 ? pct(a.cpuBusy, a.wall) + '%' : ''} |`)
  }
  L.push('', `Column key: ${cols.map((c) => `${short[c]} = ${famTitle(c)}`).join('; ')}. CPU busy = share of the step's wall time the daemon's main thread was on CPU (any work, background included).`, '')

  L.push('## The slowest single steps', '')
  const slow = [...r.steps].sort((a, b) => b.wallUs - a.wallUs).slice(0, 15)
  for (const s of slow) {
    L.push(`### ${s.label} ${s.role}.${s.verb} (${s.leg}): ${ms(s.wallUs)} ms`, '')
    const fam = topFamilies(s.families, 8).filter(([, us]) => us >= 500).map(([f, us]) => `${famTitle(f)} ${ms(us)} ms (${pct(us, s.wallUs)}%)`).join('; ')
    L.push(`- Breakdown: ${fam}.`)
    const leafs = ['crypto.sign', 'crypto.verify', 'crypto.ecdh', 'crypto.hash', 'crypto.encrypt', 'crypto.decrypt', 'crypto.cipher', 'sql.udf', 'sql.plan'].filter((c) => (s.counts[c] ?? 0) > 0).map((c) => `${c.replace('crypto.', '')} ×${s.counts[c]}`).join(', ')
    if (leafs.length > 0) L.push(`- Leaf calls: ${leafs}.`)
    const reads = (s.counts['read.remote'] ?? 0) + (s.counts['repo.get'] ?? 0)
    if (reads > 0) L.push(`- Reads from peers: ${reads}; pends: ${s.counts['rpc.pend'] ?? 0}; commits: ${s.counts['rpc.commit'] ?? 0}; SQL statements: ${(s.counts['sql.exec'] ?? 0)}.`)
    if (s.remote !== undefined && s.remote.matched > 0) {
      const rem = topFamilies(Object.entries(s.remote.us).reduce<Record<string, number>>((acc, [c, us]) => { acc[familyOf(c)] = (acc[familyOf(c)] ?? 0) + us; return acc }, {}), 5).filter(([, us]) => us >= 500).map(([f, us]) => `${famTitle(f)} ${ms(us)} ms`).join('; ')
      L.push(`- Answering peers' work behind ${s.remote.matched} of ${s.remote.rpcs} keyed calls: ${rem || 'under 1 ms'}.`)
    }
    if (s.cpu !== undefined) L.push(`- CPU on this daemon during the step: ${ms(s.cpu.busyUs)} ms (${pct(s.cpu.busyUs, s.wallUs)}% of wall); ${topFamilies(s.cpu.byCat, 4).map(([c, us]) => `${c} ${ms(us)}`).join(', ')}.`)
    const top = s.top.slice(0, 6).filter((t) => t.exclUs >= 500).map((t) => `${t.name} ×${t.n} (${ms(t.exclUs)} ms own)`).join('; ')
    if (top.length > 0) L.push(`- Heaviest calls by own time: ${top}.`)
    if (s.detached.spans > 0) L.push(`- Work it started that ran on after it returned: ${s.detached.spans} spans, ${ms(s.detached.us)} ms.`)
    L.push('')
  }

  L.push('## Most frequent and costliest operations, whole run', '')
  L.push('Leaf calls (measured inside spans; self time):', '')
  L.push('| Leaf | Calls | Self time (s) | Mean (µs) |', '|---|---:|---:|---:|')
  for (const [c, [n, us]] of [...r.leafCounts.entries()].sort((a, b) => b[1][1] - a[1][1])) {
    L.push(`| ${c} | ${n} | ${(us / 1e6).toFixed(2)} | ${n > 0 ? Math.round(us / n) : 0} |`)
  }
  L.push('', 'Spans by total own (exclusive) time, every root kind (steps, inbound requests, background):', '')
  L.push('| Operation | Category | Calls | Own time (s) | Inclusive (s) |', '|---|---|---:|---:|---:|')
  for (const [key, o] of [...r.ops.entries()].sort((a, b) => b[1].exclUs - a[1].exclUs).slice(0, 40)) {
    const [cat, name] = key.split('|')
    L.push(`| ${name} | ${cat} | ${o.n} | ${(o.exclUs / 1e6).toFixed(2)} | ${(o.us / 1e6).toFixed(2)} |`)
  }
  L.push('', 'Spans by call count:', '')
  L.push('| Operation | Category | Calls | Mean (ms) |', '|---|---|---:|---:|')
  for (const [key, o] of [...r.ops.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 25)) {
    const [cat, name] = key.split('|')
    L.push(`| ${name} | ${cat} | ${o.n} | ${(o.us / o.n / 1000).toFixed(2)} |`)
  }

  L.push('', '## Work done for other peers (inbound requests)', '')
  L.push('A handler stays open for its stream\'s whole life, so "Open" is mostly idle streams. "In calls" is time inside instrumented calls in the handlers, including what those calls wait on (disk, other peers), timers excluded. Both are summed over overlapping requests, so they can exceed the run; CPU is in the table below.', '')
  L.push('| Protocol | Requests | In calls (s) | Open (s) | Top three (of in calls) |', '|---|---:|---:|---:|---|')
  const workOf = (fam: Record<string, number>): number => Object.entries(fam).filter(([f]) => !IDLE_FAMILIES.has(f)).reduce((a, [, v]) => a + v, 0)
  for (const [name, c] of [...r.inbound.entries()].sort((a, b) => workOf(b[1].fam) - workOf(a[1].fam)).slice(0, 20)) {
    const work = workOf(c.fam)
    const fam = Object.fromEntries(Object.entries(c.fam).filter(([f]) => !IDLE_FAMILIES.has(f)))
    L.push(`| ${name} | ${c.roots} | ${(work / 1e6).toFixed(2)} | ${(c.us / 1e6).toFixed(0)} | ${topFamilies(fam, 3).map(([f, us]) => `${famTitle(f)} ${pct(us, work)}%`).join(', ')} |`)
  }
  L.push('', '## Background work (started outside any step)', '')
  L.push('| Operation | Times | Total (s) |', '|---|---:|---:|')
  for (const [name, c] of [...r.background.entries()].sort((a, b) => b[1].us - a[1].us).slice(0, 20)) L.push(`| ${name} | ${c.roots} | ${(c.us / 1e6).toFixed(1)} |`)

  L.push(...renderRelaySection(r.procs.map((p) => ({ label: `${p.trace.label} (${p.trace.pid})`, trace: p.trace }))))

  L.push('', '## CPU per daemon (V8 profile, 1 ms sampling)', '')
  L.push('| Daemon | Wall (s) | CPU busy (s) | Busy % | Top packages (self) |', '|---|---:|---:|---:|---|')
  for (const p of r.procs) {
    if (p.cpu === undefined) continue
    const n = p.cpu.ts.length
    if (n === 0) continue
    const span = (p.cpu.ts[n - 1] as number) - (p.cpu.ts[0] as number)
    const by: Record<string, number> = {}
    for (const c of p.cpu.cat) by[c] = (by[c] ?? 0) + p.intervalUs
    const busy = Object.entries(by).filter(([k]) => k !== 'idle').reduce((a, [, v]) => a + v, 0)
    L.push(`| ${p.trace.label} (${p.trace.pid}) | ${(span / 1e6).toFixed(0)} | ${(busy / 1e6).toFixed(1)} | ${pct(busy, span)}% | ${topFamilies(Object.fromEntries(Object.entries(by).filter(([k]) => k !== 'idle')), 6).map(([c, us]) => `${c} ${pct(us, busy)}%`).join(', ')} |`)
  }

  L.push('', '## Checks on the profiler itself', '')
  L.push('Crypto measured two ways (hooked leaf self-time vs CPU samples with a noble frame on the stack):', '')
  L.push('| Daemon | Hooked (s) | CPU profile (s) | Ratio |', '|---|---:|---:|---:|')
  for (const c of r.cryptoCheck) L.push(`| ${c.label} (${c.pid}) | ${(c.hookUs / 1e6).toFixed(2)} | ${(c.cpuUs / 1e6).toFixed(2)} | ${c.cpuUs > 0 ? (c.hookUs / c.cpuUs).toFixed(2) : '-'} |`)
  L.push('', `Clock anchor found in ${r.anchorReport.filter((a) => a.found).length} of ${r.anchorReport.length} CPU profiles; offsets ${r.anchorReport.map((a) => `${a.label} ${Math.round(a.offsetUs / 1000)} ms`).join(', ')}.`)
  L.push(`Unattributed share across all steps: ${pct(r.total.fam.unattributed ?? 0, totalWall)}%. Malformed trace lines: ${r.badLines}.`)
  const stats = r.procs.map((p) => p.trace.endStats?.stats as Record<string, number> | undefined).filter((s) => s !== undefined) as Record<string, number>[]
  const sum = (k: string): number => stats.reduce((a, s) => a + (s[k] ?? 0), 0)
  L.push(`Tracer totals: ${sum('spans')} spans written, ${sum('folded')} short spans folded into parents, ${sum('iterators')} iterator spans, ${sum('roots')} roots, ${sum('leaves')} leaf calls, ${sum('dropped')} lines dropped. Processes without an end record (killed): ${r.procs.filter((p) => p.trace.endStats === undefined).length}.`, '')
  return L.join('\n') + '\n'
}
