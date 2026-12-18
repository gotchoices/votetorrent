// The device half of `vt profile report`: reads the phone traces (on-device profiler, `platform:
// hermes` meta) in <state>/ev/profile/, any Hermes CPU profiles in <state>/profile-cpu/<label>/, and
// any host-side thread samples (<label>.threads.jsonl, from `vt profile device`), and writes
// <state>/ev/profile/report/DEVICE-PROFILE.md + device-steps.csv + device-summary.json.
//
// For every device, one step at a time (join network, register, send vote, key release...):
//   - wall time, and the step's own work split by category exactly like a CLI verb (deepest span wins)
//   - what ELSE the phone was doing during the step: inbound requests (other peers' reads, sync
//     pushes), background tasks, and work with no open span (Noise frames decrypted in socket
//     callbacks land there), each prorated to the step's window
//   - encryption and decryption apart (calls and ms), signing, verification, hashing
//   - JS-thread stalls, GC time and heap, from the device's runtime samples
//   - JS-thread busy share and hot packages, from the CPU profile when one was taken
//   - a plain-language verdict: CPU-bound (and on what), waiting on peers, or stalled by GC/memory
// and a cross-device table of the same step on each phone.
//
// A phone whose app restarted during the run leaves one trace per app process, all with its label: it
// is still one device (one column, one section, its steps once each), and its section lists each process
// (start, end, the restart gap) with that process's steps under it. Its thread samples are every
// <label>.threads.jsonl and <label>-<n>.threads.jsonl (the sampler re-run after it stopped), by time.
//
// Times are device-local (performance.now on the phone), shown as Nepal time from the trace's epoch
// anchor. Outputs hold names, categories, durations and counts only.

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  UNATTRIBUTED,
  breakdownOf,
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
  type Agg,
  type CpuIndex,
  type ProcessTrace
} from './analyze.js'
import { FAMILIES, familyOf } from './report.js'
import { renderRelaySection } from './relay-report.js'

export interface DeviceStep {
  device: string
  role: string
  /** Which app process (1-based, oldest first) ran the step; only on a device with 2+ processes. */
  process?: number
  step: string
  startEpochMs: number
  wallUs: number
  ended: boolean
  /** The step's own work, by family (sums to wall). */
  own: Record<string, number>
  /** Everything else on the phone in the step's window, by family (prorated). */
  around: Record<string, number>
  /** Around, by root kind and name: `inbound:cadre/sync` -> µs. */
  aroundBy: Record<string, number>
  /** Leaf calls and µs by crypto category, own + around. */
  crypto: Record<string, { n: number, us: number }>
  stallUs: number
  maxLagUs: number
  gcUs: number
  gcN: number
  heapMaxBytes: number
  cpu?: { busyUs: number, byCat: Record<string, number>, samples: number }
  /** Host-side thread CPU during the step (adb top -H), % of one core. */
  threads?: Record<string, number>
  top: Array<{ name: string, n: number, exclUs: number }>
  verdict: string[]
}

export interface DeviceInfo {
  label: string
  role: string
  device: Record<string, unknown>
  file: string
  spanUs: number
  /**
   * Methods the profiler patched, from the trace's end record. null when the trace has no end record
   * (pulled while the app was still running): NOT recorded, which is not the same as 0.
   */
  patched: number | null
  /** Whether the trace has its end record. */
  endRecorded: boolean
  roots: number
  cpuProfile: boolean
  anchorFound: boolean
  threadSamples: number
  /** Thread samples that carry per-thread CPU (a sample with an empty thread map has none). */
  threadSamplesWithCpu: number
  /**
   * The app's processes (one trace file each), oldest first, when the app restarted during the run (2+
   * traces with this label). The device's spanUs and roots are then their sums, patched and endRecorded
   * hold only if every process has them, and file is the first process's.
   */
  processes?: DeviceProcess[]
}

export interface DeviceProcess {
  file: string
  startEpochMs: number
  /** Epoch ms of the trace's end (its end record, else its last root's end). */
  endEpochMs: number
  spanUs: number
  patched: number | null
  endRecorded: boolean
  roots: number
  /** The device's thread samples from this process's start until the next process's start. */
  threadSamples: number
}

export interface DeviceReport {
  devices: DeviceInfo[]
  steps: DeviceStep[]
  files: string[]
}

const isCrypto = (cat: string): boolean => cat.startsWith('crypto.')
/** Calls and µs of every crypto category starting with `prefix` (crypto.encrypt covers .data too). */
function cryptoSum (c: Record<string, { n: number, us: number }>, prefix: string): { n: number, us: number } {
  let n = 0
  let us = 0
  for (const [k, v] of Object.entries(c)) {
    if (k === prefix || k.startsWith(`${prefix}.`)) {
      n += v.n
      us += v.us
    }
  }
  return { n, us }
}
// cadre: strand attach / relay-attempt / writable waits (sereus#34's ~17 s awaitFirstRelayAttempts on
// the 12 Dec relay run); crypto and SQL inside them are leaves already moved out, so what stays is waiting
const WAIT_FAMILIES = new Set(['readremote', 'pend', 'commit', 'consensus', 'net', 'timer', 'poolwait', 'sync', 'cadre'])
const CPU_FAMILIES = new Set(['sign', 'verify', 'ecdh', 'encrypt', 'decrypt', 'cipher', 'hash', 'sql', 'sqlplan', 'sqlcheck', 'sqlcommit', 'rows', 'txn', 'readlocal', 'app'])

const ms = (us: number): string => {
  const v = us / 1000
  if (v >= 59500) {
    const sec = Math.round(v / 1000)
    return `${Math.floor(sec / 60)} m ${sec % 60} s`
  }
  if (v >= 10000) return `${(v / 1000).toFixed(1)} s`
  if (v >= 1000) return `${(v / 1000).toFixed(2)} s`
  return `${v.toFixed(v >= 100 ? 0 : 1)} ms`
}
const pct = (part: number, whole: number): string => (whole <= 0 ? '0%' : `${Math.round((100 * part) / whole)}%`)

/** Nepal time (UTC+05:45) of an epoch ms, HH:MM:SS. */
export function npt (epochMs: number): string {
  const d = new Date(epochMs + (5 * 60 + 45) * 60000)
  return d.toISOString().slice(11, 19)
}

function titleOf (family: string): string {
  return FAMILIES.find((f) => f.family === family)?.title ?? family
}

function addTo (rec: Record<string, number>, k: string, v: number): void {
  if (v === 0) return
  rec[k] = (rec[k] ?? 0) + v
}

function isDeviceTrace (t: ProcessTrace): boolean {
  return t.device !== undefined
}

/** Fraction of [a0, a1) inside [w0, w1). */
function overlap (a0: number, a1: number, w0: number, w1: number): number {
  const len = a1 - a0
  if (len <= 0) return a0 >= w0 && a0 < w1 ? 1 : 0
  const o = Math.min(a1, w1) - Math.max(a0, w0)
  return o <= 0 ? 0 : o / len
}

/** Cumulative unscoped leaf time at or before `t` (the newest snapshot not after it). */
function unscopedAt (t: ProcessTrace, at: number): Agg {
  let best: Agg = {}
  for (const s of t.unscopedSeries) {
    if (s.t <= at) best = s.agg
    else break
  }
  return best
}

/**
 * A Hermes CPU frame's category: the CLI's package classes, with crypto refined by the frame names on
 * the stack (noble's cipher objects name their methods encrypt / decrypt; sign / verify likewise).
 */
export function deviceSampleCat (stack: ReadonlyArray<{ functionName: string, url: string }>, base: string): string {
  if (base !== 'crypto' && base !== 'net.noise' && base !== 'other' && base !== 'node') return base
  for (const f of stack) {
    const n = f.functionName
    if (/^(encrypt|encryptFrame|seal|_encrypt|encryptWithAd)$/i.test(n)) return 'crypto.encrypt'
    if (/^(decrypt|decryptFrame|open|_decrypt|decryptWithAd)$/i.test(n)) return 'crypto.decrypt'
    if (/^(sign|signAsync|_sign)$/.test(n)) return 'crypto.sign'
    if (/^(verify|verifyAsync|_verify)$/.test(n)) return 'crypto.verify'
    if (/^(sha256|sha512|digest|hash|blake3|keccak_256)$/.test(n)) return 'crypto.hash'
  }
  return base
}

interface ThreadSample { t: number, threads: Record<string, number> }

function readThreadSamples (file: string): ThreadSample[] {
  const out: ThreadSample[] = []
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.length === 0) continue
      const r = JSON.parse(line) as { t?: unknown, threads?: unknown }
      if (typeof r.t === 'number' && r.threads !== null && typeof r.threads === 'object') out.push({ t: r.t, threads: r.threads as Record<string, number> })
    }
  } catch {
    // unreadable: no thread columns
  }
  return out.sort((a, b) => a.t - b.t)
}

/**
 * A device label's thread-sample files: <label>.threads.jsonl, plus <label>-<n>.threads.jsonl from the
 * sampler run again under a numbered label (it stops when the app's process or the adb link goes away;
 * run-p2 restarted it as redmi-2 and redmi-3). A numbered name that is itself a device's label (two
 * Redmis told apart as redmi-1 and redmi-2) stays that device's.
 */
export function threadFilesOf (label: string, names: readonly string[], deviceLabels: ReadonlySet<string>): string[] {
  const ext = '.threads.jsonl'
  return names.filter((f) => {
    if (!f.endsWith(ext)) return false
    const base = f.slice(0, -ext.length)
    if (base === label) return true
    return base.startsWith(`${label}-`) && !deviceLabels.has(base) && /^\d+$/.test(base.slice(label.length + 1))
  }).sort()
}

/** The verdict lines for one step: what made it take the time it did, biggest first. */
export function verdictOf (s: DeviceStep): string[] {
  const out: string[] = []
  const wall = s.wallUs
  if (wall <= 0) return out
  const ownWait = [...Object.entries(s.own)].filter(([f]) => WAIT_FAMILIES.has(f)).reduce((a, [, v]) => a + v, 0)
  const ownCpu = [...Object.entries(s.own)].filter(([f]) => CPU_FAMILIES.has(f)).reduce((a, [, v]) => a + v, 0)
  const aroundCpu = [...Object.entries(s.around)].filter(([f]) => CPU_FAMILIES.has(f)).reduce((a, [, v]) => a + v, 0)
  const busy = s.cpu?.busyUs
  if (busy !== undefined) out.push(`JS thread busy ${pct(busy, wall)} of the step (${ms(busy)} of ${ms(wall)}).`)
  if (s.stallUs > 0.05 * wall) out.push(`JS thread stalled ${ms(s.stallUs)} (${pct(s.stallUs, wall)}), longest single stall ${ms(s.maxLagUs)}: the phone could not run JavaScript on time; everything waiting on it (replies to peers included) waited too.`)
  if (s.gcUs > 0.05 * wall) out.push(`Garbage collection took ${ms(s.gcUs)} (${pct(s.gcUs, wall)}) in ${s.gcN} collections; heap peaked at ${(s.heapMaxBytes / 1e6).toFixed(0)} MB.`)
  const enc = cryptoSum(s.crypto, 'crypto.encrypt')
  const dec = cryptoSum(s.crypto, 'crypto.decrypt')
  if (enc.us + dec.us > 0) {
    const bigger = dec.us > enc.us ? 'decryption' : 'encryption'
    const link = (s.crypto['crypto.encrypt']?.us ?? 0) + (s.crypto['crypto.decrypt']?.us ?? 0)
    out.push(`Encryption ${ms(enc.us)} (${enc.n} calls) vs decryption ${ms(dec.us)} (${dec.n} calls): ${bigger} is the larger cost; together ${pct(enc.us + dec.us, wall)} of the step, ${pct(link, enc.us + dec.us)} of it the Noise link to peers (the rest is ballot, envelope and vote data).`)
  }
  for (const c of ['crypto.sign', 'crypto.verify', 'crypto.hash']) {
    const v = s.crypto[c]
    if (v !== undefined && v.us > 0.05 * wall) out.push(`${titleOf(familyOf(c))}: ${ms(v.us)} in ${v.n} calls (${pct(v.us, wall)}).`)
  }
  if (ownWait > 0.4 * wall && (busy === undefined || busy < 0.5 * wall)) {
    const top = Object.entries(s.own).filter(([f]) => WAIT_FAMILIES.has(f)).sort((a, b) => b[1] - a[1]).slice(0, 3)
    out.push(`Mostly WAITING, not computing: ${pct(ownWait, wall)} of the step is ${top.map(([f, v]) => `${titleOf(f).toLowerCase()} ${ms(v)}`).join(', ')}. The slowness is on the other side (peers, relay, link), or behind this phone's own busy thread (see stalls).`)
  } else if (ownCpu > 0.3 * wall) {
    const top = Object.entries(s.own).filter(([f]) => CPU_FAMILIES.has(f)).sort((a, b) => b[1] - a[1]).slice(0, 3)
    out.push(`CPU-BOUND in the step itself: ${top.map(([f, v]) => `${titleOf(f).toLowerCase()} ${ms(v)}`).join(', ')}.`)
  }
  if (aroundCpu > 0.3 * wall) {
    const top = Object.entries(s.aroundBy).sort((a, b) => b[1] - a[1]).slice(0, 3)
    out.push(`Other work competed for the JS thread: ${ms(aroundCpu)} of CPU-type work outside the step (${top.map(([k, v]) => `${k} ${ms(v)}`).join(', ')}).`)
  }
  const un = s.own[UNATTRIBUTED] ?? 0
  if (un > 0.4 * wall) out.push(`${pct(un, wall)} of the step is in the step's own code or a wait no instrumented call covers (unattributed).`)
  if (!s.ended) out.push('The step never ended in the trace (still running, abandoned, or the app was killed).')
  return out
}

export async function buildDeviceReport (state: string, opts: { out?: string } = {}): Promise<DeviceReport> {
  const traceDir = join(state, 'ev', 'profile')
  const outDir = opts.out ?? join(traceDir, 'report')
  const traces: ProcessTrace[] = []
  const names = existsSync(traceDir) ? readdirSync(traceDir) : []
  for (const f of names.filter((x) => x.endsWith('.trace.jsonl')).sort()) {
    const { trace } = await readTrace(join(traceDir, f))
    if (isDeviceTrace(trace)) traces.push(trace)
  }
  // one device per label; an app restart leaves 2+ traces (processes) with the same label
  const byLabel = new Map<string, ProcessTrace[]>()
  for (const t of traces) byLabel.set(t.label, [...(byLabel.get(t.label) ?? []), t])
  for (const procs of byLabel.values()) procs.sort((a, b) => a.epochMs - b.epochMs)
  const threadsOf = new Map<string, ThreadSample[]>()
  for (const label of byLabel.keys()) {
    threadsOf.set(label, threadFilesOf(label, names, new Set(byLabel.keys())).flatMap((f) => readThreadSamples(join(traceDir, f))).sort((a, b) => a.t - b.t))
  }
  const perProcess = new Map<ProcessTrace, DeviceInfo>()
  const steps: DeviceStep[] = []
  for (const t of traces) {
    const procs = byLabel.get(t.label) as ProcessTrace[]
    const procNo = procs.length > 1 ? procs.indexOf(t) + 1 : undefined
    const idx = indexTrace(t)
    const excl = new Map<number, Map<number, number>>()
    const windows = new Map<number, { t0: number, end: number }>()
    for (const root of t.roots.values()) {
      const spans = idx.byRoot.get(root.id) ?? []
      const win = rootWindow(root, spans)
      windows.set(root.id, win)
      excl.set(root.id, sweepRoot(t, idx, root, spans, win))
    }
    // CPU profile(s) for this device: profile-cpu/<label>/*.cpuprofile (the newest wins)
    let cpu: CpuIndex | undefined
    let intervalUs = 1000
    const cpuDir = join(state, 'profile-cpu', t.label)
    if (existsSync(cpuDir)) {
      const files = readdirSync(cpuDir).filter((f) => f.endsWith('.cpuprofile')).sort()
      const last = files[files.length - 1]
      if (last !== undefined) {
        try {
          const prof = readCpuProfile(join(cpuDir, last))
          cpu = indexCpu(prof, t.anchor)
          intervalUs = profileIntervalUs(prof)
          refineCrypto(prof, cpu)
        } catch {
          cpu = undefined
        }
      }
    }
    const threadSamples = threadsOf.get(t.label) ?? []
    const toEpoch = (us: number): number => t.epochMs + (us - t.startUs) / 1000
    let maxEnd = t.startUs
    for (const w of windows.values()) maxEnd = Math.max(maxEnd, w.end)
    perProcess.set(t, {
      label: t.label,
      role: t.role,
      device: t.device ?? {},
      file: t.file,
      spanUs: (t.endUs ?? maxEnd) - t.startUs,
      patched: typeof (t.endStats as { patchedMethods?: unknown } | undefined)?.patchedMethods === 'number' ? (t.endStats as { patchedMethods: number }).patchedMethods : null,
      endRecorded: t.endStats !== undefined,
      roots: t.roots.size,
      cpuProfile: cpu !== undefined,
      anchorFound: cpu?.anchorFound ?? false,
      threadSamples: threadSamples.length,
      threadSamplesWithCpu: threadSamples.filter((x) => Object.keys(x.threads).length > 0).length
    })

    const verbRoots = [...t.roots.values()].filter((r) => r.kind === 'verb').sort((a, b) => a.t0 - b.t0)
    for (const root of verbRoots) {
      const spans = idx.byRoot.get(root.id) ?? []
      const win = windows.get(root.id) as { t0: number, end: number }
      const ex = excl.get(root.id) as Map<number, number>
      const b = breakdownOf(t, root, spans, ex, idx)
      const own: Record<string, number> = {}
      for (const [cat, us] of Object.entries(b.us)) addTo(own, familyOf(cat), us)
      const crypto: Record<string, { n: number, us: number }> = {}
      const addCrypto = (cat: string, n: number, us: number): void => {
        if (!isCrypto(cat)) return
        const c = crypto[cat] ?? (crypto[cat] = { n: 0, us: 0 })
        c.n += n
        c.us += us
      }
      for (const c of new Set([...Object.keys(b.us), ...Object.keys(b.n)])) if (isCrypto(c)) addCrypto(c, b.n[c] ?? 0, b.us[c] ?? 0)

      // everything else on the phone inside this step's window
      const around: Record<string, number> = {}
      const aroundBy: Record<string, number> = {}
      for (const other of t.roots.values()) {
        if (other.id === root.id) continue
        const ow = windows.get(other.id) as { t0: number, end: number }
        if (ow.end <= win.t0 || ow.t0 >= win.end) continue
        const oex = excl.get(other.id) as Map<number, number>
        const key = `${other.kind}:${nameOf(t, other.name)}`
        const place = (id: number, cat: string, agg: Agg | null, frac: number): void => {
          let us = (oex.get(id) ?? 0)
          if (agg !== null) {
            for (const [lc, [n, lus]] of Object.entries(agg)) {
              const moved = Math.min(lus, us)
              us -= moved
              addTo(around, familyOf(lc), moved * frac)
              addCrypto(lc, Math.round(n * frac), moved * frac)
            }
          }
          addTo(around, familyOf(cat), us * frac)
          addTo(aroundBy, key, ((oex.get(id) ?? 0)) * frac)
        }
        place(other.id, UNATTRIBUTED, other.agg, overlap(ow.t0, ow.end, win.t0, win.end))
        for (const s of idx.byRoot.get(other.id) ?? []) {
          const frac = overlap(s.t0, s.t0 + s.dur, win.t0, win.end)
          if (frac > 0) place(s.id, effectiveCat(t, idx, s), s.agg, frac)
        }
      }
      // leaves with no open span (socket callbacks: Noise frames, stream decoding)
      const u0 = unscopedAt(t, win.t0)
      const u1 = unscopedAt(t, win.end)
      for (const [cat, [n1, us1]] of Object.entries(u1)) {
        const [n0, us0] = u0[cat] ?? [0, 0]
        const dn = n1 - n0
        const dus = us1 - us0
        if (dus <= 0 && dn <= 0) continue
        addTo(around, familyOf(cat), dus)
        addTo(aroundBy, `no-span:${cat}`, dus)
        addCrypto(cat, dn, dus)
      }

      // runtime samples in the window (each covers (t - p, t])
      let stallUs = 0
      let maxLagUs = 0
      let gcUs = 0
      let gcN = 0
      let heapMax = 0
      for (const m of t.metrics) {
        const frac = overlap(m.t - m.periodUs, m.t, win.t0, win.end)
        if (frac <= 0) continue
        stallUs += m.stallUs * frac
        gcUs += m.gcUs * frac
        gcN += m.gcN * frac
        maxLagUs = Math.max(maxLagUs, m.maxLagUs)
        heapMax = Math.max(heapMax, m.heapBytes)
      }
      const row: DeviceStep = {
        device: t.label,
        role: t.role,
        ...(procNo === undefined ? {} : { process: procNo }),
        step: nameOf(t, root.name).replace(/^[a-z]+\./, ''),
        startEpochMs: Math.round(toEpoch(win.t0)),
        wallUs: win.end - win.t0,
        ended: root.end !== null,
        own,
        around,
        aroundBy,
        crypto,
        stallUs: Math.round(stallUs),
        maxLagUs,
        gcUs: Math.round(gcUs),
        gcN: Math.round(gcN),
        heapMaxBytes: heapMax,
        top: [],
        verdict: []
      }
      if (cpu !== undefined) {
        const c = cpuInWindow(cpu, win.t0, win.end, intervalUs)
        const byCat: Record<string, number> = {}
        let busy = 0
        for (const [k, v] of Object.entries(c.us)) {
          if (k === 'idle' || k === 'program') continue
          busy += v
          byCat[k] = v
        }
        row.cpu = { busyUs: busy, byCat, samples: c.samples }
      }
      if (threadSamples.length > 0) {
        const t0e = toEpoch(win.t0)
        const t1e = toEpoch(win.end)
        const sum: Record<string, number> = {}
        let n = 0
        for (const s of threadSamples) {
          if (s.t < t0e || s.t > t1e) continue
          n++
          for (const [k, v] of Object.entries(s.threads)) sum[k] = (sum[k] ?? 0) + v
        }
        if (n > 0) row.threads = Object.fromEntries(Object.entries(sum).map(([k, v]) => [k, Math.round(v / n)]))
      }
      const byName = new Map<string, { n: number, exclUs: number }>()
      for (const s of spans) {
        const k = nameOf(t, s.name)
        const cell = byName.get(k) ?? { n: 0, exclUs: 0 }
        cell.n++
        cell.exclUs += ex.get(s.id) ?? 0
        byName.set(k, cell)
      }
      row.top = [...byName.entries()].map(([name, c]) => ({ name, ...c })).sort((x, y) => y.exclUs - x.exclUs).slice(0, 10)
      row.verdict = verdictOf(row)
      steps.push(row)
    }
  }
  steps.sort((a, b) => a.startEpochMs - b.startEpochMs)
  const devices: DeviceInfo[] = []
  for (const procs of byLabel.values()) {
    const infos = procs.map((t) => perProcess.get(t) as DeviceInfo)
    const first = infos[0] as DeviceInfo
    if (infos.length === 1) {
      devices.push(first)
      continue
    }
    const samples = threadsOf.get(first.label) ?? []
    const processes = procs.map((t, i): DeviceProcess => {
      const d = infos[i] as DeviceInfo
      // every sample counts once: from this process's start to the next one's (the first takes any before it)
      const from = i === 0 ? -Infinity : t.epochMs
      const until = procs[i + 1]?.epochMs ?? Infinity
      return {
        file: d.file,
        startEpochMs: t.epochMs,
        endEpochMs: t.epochMs + d.spanUs / 1000,
        spanUs: d.spanUs,
        patched: d.patched,
        endRecorded: d.endRecorded,
        roots: d.roots,
        threadSamples: samples.filter((s) => s.t >= from && s.t < until).length
      }
    })
    devices.push({
      ...first,
      spanUs: infos.reduce((a, d) => a + d.spanUs, 0),
      patched: infos.every((d) => d.patched !== null) ? (infos[infos.length - 1] as DeviceInfo).patched : null,
      endRecorded: infos.every((d) => d.endRecorded),
      roots: infos.reduce((a, d) => a + d.roots, 0),
      processes
    })
  }
  const files: string[] = []
  if (traces.length > 0) {
    mkdirSync(outDir, { recursive: true, mode: 0o700 })
    const md = join(outDir, 'DEVICE-PROFILE.md')
    const relayLabel = (t: ProcessTrace): string => {
      const procs = byLabel.get(t.label) as ProcessTrace[]
      return procs.length > 1 ? `${t.label} (process ${procs.indexOf(t) + 1} of ${procs.length})` : t.label
    }
    writeFileSync(md, renderDeviceMarkdown({ devices, steps, relays: renderRelaySection(traces.map((t) => ({ label: relayLabel(t), trace: t }))) }), { mode: 0o600 })
    files.push(md)
    const csv = join(outDir, 'device-steps.csv')
    writeFileSync(csv, renderCsv(steps), { mode: 0o600 })
    files.push(csv)
    const js = join(outDir, 'device-summary.json')
    writeFileSync(js, JSON.stringify({ devices, steps }, null, 1), { mode: 0o600 })
    files.push(js)
  }
  return { devices, steps, files }
}

/** Re-labels each crypto, Noise or unclassified sample by the function names on its stack. */
function refineCrypto (prof: { nodes: Array<{ id: number, callFrame: { functionName: string, url: string }, children?: number[] }> }, cpu: CpuIndex): void {
  const parent = new Map<number, number>()
  const byId = new Map<number, { functionName: string, url: string }>()
  for (const n of prof.nodes) {
    byId.set(n.id, n.callFrame)
    for (const c of n.children ?? []) parent.set(c, n.id)
  }
  const memo = new Map<number, string>()
  const samples = (prof as unknown as { samples: number[] }).samples
  for (let i = 0; i < cpu.cat.length; i++) {
    const base = cpu.cat[i] as string
    const id = samples[i] as number
    const key = id * 64 + (base.length % 64)
    let v = memo.get(key)
    if (v === undefined) {
      const stack: Array<{ functionName: string, url: string }> = []
      let cur: number | undefined = id
      for (let d = 0; d < 64 && cur !== undefined; d++) {
        const f = byId.get(cur)
        if (f === undefined) break
        stack.push(f)
        cur = parent.get(cur)
      }
      v = deviceSampleCat(stack, base)
      memo.set(key, v)
    }
    cpu.cat[i] = v
  }
}

function renderCsv (steps: readonly DeviceStep[]): string {
  const fams = FAMILIES.map((f) => f.family)
  const head = ['device', 'role', 'step', 'start_npt', 'wall_s', 'ended', 'stall_s', 'gc_s', 'heap_mb', 'cpu_busy_s', 'encrypt_s', 'encrypt_n', 'decrypt_s', 'decrypt_n', ...fams.map((f) => `own_${f}_s`), ...fams.map((f) => `around_${f}_s`)]
  const rows = [head.join(',')]
  const s3 = (us: number | undefined): string => ((us ?? 0) / 1e6).toFixed(3)
  for (const s of steps) {
    rows.push([
      s.device, s.role, JSON.stringify(s.step), npt(s.startEpochMs), s3(s.wallUs), String(s.ended), s3(s.stallUs), s3(s.gcUs), (s.heapMaxBytes / 1e6).toFixed(0),
      s.cpu === undefined ? '' : s3(s.cpu.busyUs),
      s3(cryptoSum(s.crypto, 'crypto.encrypt').us), String(cryptoSum(s.crypto, 'crypto.encrypt').n), s3(cryptoSum(s.crypto, 'crypto.decrypt').us), String(cryptoSum(s.crypto, 'crypto.decrypt').n),
      ...fams.map((f) => s3(s.own[f])), ...fams.map((f) => s3(s.around[f]))
    ].join(','))
  }
  return rows.join('\n') + '\n'
}

function familyTable (rec: Record<string, number>, wall: number, limit = 8): string[] {
  const rows = Object.entries(rec).filter(([, v]) => v >= 1000).sort((a, b) => b[1] - a[1]).slice(0, limit)
  if (rows.length === 0) return ['(nothing measurable)']
  return ['| What | Time | Share |', '|---|---:|---:|', ...rows.map(([f, v]) => `| ${titleOf(f)} | ${ms(v)} | ${pct(v, wall)} |`)]
}

export function renderDeviceMarkdown (r: { devices: readonly DeviceInfo[], steps: readonly DeviceStep[], relays?: readonly string[] }): string {
  const L: string[] = []
  L.push('# Device profile', '')
  L.push('Every step each phone took, one at a time: how long it took, what the phone was doing, and why. Times are Nepal time (NPT). "Own work" is the step\'s own code path, split by what was running at each instant (the deepest instrumented call wins, so the parts add up to the wall time). "Around it" is everything else the phone did during the step: answering other peers, background sync, and work outside any call (Noise frames are decrypted in socket callbacks), prorated to the step\'s window. Encryption and decryption are counted apart.', '')
  L.push('## Devices', '')
  L.push('| Device | Role | Model | OS | Build | Trace length | Steps | Methods instrumented | CPU profile | Thread samples |', '|---|---|---|---|---|---:|---:|---:|---|---:|')
  for (const d of r.devices) {
    const dv = d.device
    const n = r.steps.filter((s) => s.device === d.label).length
    const patched = (p: number | null): string => (p === null ? 'not recorded' : String(p))
    const span = d.processes === undefined ? ms(d.spanUs) : `${ms(d.spanUs)} in ${d.processes.length} app processes`
    const methods = d.processes === undefined ? patched(d.patched) : d.processes.map((p) => patched(p.patched)).join(' / ')
    L.push(`| ${d.label} | ${d.role} | ${String(dv.model ?? '?')} | ${String(dv.os ?? '?')} | ${String(dv.build ?? '?')} | ${span} | ${n} | ${methods} | ${d.cpuProfile ? (d.anchorFound ? 'yes (aligned)' : 'yes (NOT aligned)') : 'no'} | ${d.threadSamples === 0 ? '0' : `${d.threadSamples} (${d.threadSamplesWithCpu} with thread CPU)`} |`)
  }
  L.push('')
  const restarted = r.devices.filter((d) => d.processes !== undefined)
  if (restarted.length > 0) L.push(`${restarted.map((d) => d.label).join(', ')}: the app restarted during the run, so the phone left one trace per app process. Trace length, steps and thread samples above cover all of them; the device's section lists each process (when it started and ended, the restart gap) with its own steps.`, '')
  if (r.devices.some((d) => d.patched === null)) L.push('"Methods instrumented: not recorded": the count is written in the trace\'s end record when the profiler stops; these traces were pulled while the app ran, so it is not in them (the app\'s own log line has it).', '')
  if (r.devices.some((d) => d.threadSamples > 0 && d.threadSamplesWithCpu === 0)) L.push('Thread samples without thread CPU: the host-side sampler ran, but top -H gave no parsable thread rows, so per-thread CPU is not recorded for that device.', '')

  // cross-device: the same step on each phone
  const stepNames = [...new Set(r.steps.map((s) => s.step))]
  const labels = r.devices.map((d) => d.label)
  if (labels.length > 1 && stepNames.length > 0) {
    L.push('## Same step, each phone', '')
    L.push(`| Step | ${labels.join(' | ')} |`, `|---|${labels.map(() => '---:').join('|')}|`)
    for (const step of stepNames) {
      const cells = labels.map((lab) => {
        const rows = r.steps.filter((s) => s.device === lab && s.step === step)
        if (rows.length === 0) return '—'
        const total = rows.reduce((a, s) => a + s.wallUs, 0)
        return rows.length === 1 ? ms(total) : `${ms(total)} (${rows.length}×)`
      })
      L.push(`| ${step} | ${cells.join(' | ')} |`)
    }
    L.push('')
  }

  for (const d of r.devices) {
    L.push(`## ${d.label} (${String(d.device.model ?? d.role)})`, '')
    const mine = r.steps.filter((s) => s.device === d.label)
    const procs = d.processes
    const procOf = (k: number): string => `process ${k} of ${procs?.length ?? 1}`
    // the gap between one process's trace end and the next one's start (the restart), as text
    const gapOf = (k: number): string => {
      const prev = procs?.[k - 2]
      const cur = procs?.[k - 1]
      if (prev === undefined || cur === undefined) return '—'
      const gap = cur.startEpochMs - prev.endEpochMs
      return gap >= 0 ? ms(gap * 1000) : `overlaps by ${ms(-gap * 1000)}`
    }
    if (procs !== undefined) {
      L.push(`The app restarted: ${procs.length} app processes, one trace each. Steps are numbered across them.`, '')
      L.push('| Process | Started (NPT) | Trace ends (NPT) | Trace length | Gap after the previous process | Steps | Thread samples | Trace file |', '|---|---|---|---:|---:|---:|---:|---|')
      procs.forEach((p, i) => {
        L.push(`| ${i + 1} of ${procs.length} | ${npt(p.startEpochMs)} | ${npt(p.endEpochMs)}${p.endRecorded ? '' : ' (no end record)'} | ${ms(p.spanUs)} | ${gapOf(i + 1)} | ${mine.filter((s) => s.process === i + 1).length} | ${p.threadSamples} | ${basename(p.file)} |`)
      })
      L.push('')
    }
    if (mine.length === 0) {
      L.push('No step ran while the profiler was on.', '')
      continue
    }
    if (!d.cpuProfile) L.push('JS busy: not recorded for this device (no Hermes CPU profile was taken; that needs a debug build over Metro).', '')
    const head = ['| # | Start (NPT) | Step | Wall | JS busy | Stalls | GC | Encrypt | Decrypt | Biggest own part |', '|---:|---|---|---:|---:|---:|---:|---:|---:|---|']
    if (procs === undefined) L.push(...head)
    mine.forEach((s, i) => {
      if (procs !== undefined && s.process !== undefined && s.process !== mine[i - 1]?.process) {
        const p = procs[s.process - 1] as DeviceProcess
        if (i > 0) L.push('')
        L.push(`**${d.label} ${procOf(s.process)}**, started ${npt(p.startEpochMs)} NPT${s.process > 1 ? ` (restart gap ${gapOf(s.process)} after the previous process's trace ended)` : ''}`, '', ...head)
      }
      const big = Object.entries(s.own).sort((a, b) => b[1] - a[1])[0]
      const enc0 = cryptoSum(s.crypto, 'crypto.encrypt')
      const dec0 = cryptoSum(s.crypto, 'crypto.decrypt')
      const enc = enc0.n + enc0.us > 0 ? enc0 : undefined
      const dec = dec0.n + dec0.us > 0 ? dec0 : undefined
      L.push(`| ${i + 1} | ${npt(s.startEpochMs)} | ${s.step}${s.ended ? '' : ' (unfinished)'} | ${ms(s.wallUs)} | ${s.cpu === undefined ? 'not recorded' : pct(s.cpu.busyUs, s.wallUs)} | ${ms(s.stallUs)} | ${ms(s.gcUs)} | ${enc === undefined ? '—' : `${ms(enc.us)} ×${enc.n}`} | ${dec === undefined ? '—' : `${ms(dec.us)} ×${dec.n}`} | ${big === undefined ? '—' : `${titleOf(big[0])} ${pct(big[1], s.wallUs)}`} |`)
    })
    L.push('')
    mine.forEach((s, i) => {
      L.push(`### ${d.label} step ${i + 1}: ${s.step}, ${ms(s.wallUs)} at ${npt(s.startEpochMs)}${procs === undefined || s.process === undefined ? '' : ` (${procOf(s.process)})`}`, '')
      if (s.verdict.length > 0) {
        L.push('**Why it took this long**', '')
        for (const v of s.verdict) L.push(`- ${v}`)
        L.push('')
      }
      L.push('**Own work**', '', ...familyTable(s.own, s.wallUs), '')
      const aroundTotal = Object.values(s.around).reduce((a, v) => a + v, 0)
      if (aroundTotal >= 1000) {
        L.push('**Around it (the rest of the phone during this step)**', '', ...familyTable(s.around, s.wallUs), '')
        const by = Object.entries(s.aroundBy).filter(([, v]) => v >= 1000).sort((a, b) => b[1] - a[1]).slice(0, 6)
        if (by.length > 0) L.push(`Largest: ${by.map(([k, v]) => `${k} ${ms(v)}`).join('; ')}.`, '')
      }
      const cr = Object.entries(s.crypto).filter(([, v]) => v.n > 0 || v.us > 0)
      if (cr.length > 0) {
        L.push('**Crypto (own + around)**', '', '| Operation | Calls | Time |', '|---|---:|---:|')
        const label = (c: string): string => ({ 'crypto.encrypt': 'encrypt (Noise link)', 'crypto.decrypt': 'decrypt (Noise link)', 'crypto.encrypt.data': 'encrypt (data)', 'crypto.decrypt.data': 'decrypt (data)' } as Record<string, string>)[c] ?? c.replace('crypto.', '')
        for (const [c, v] of cr.sort((a, b) => b[1].us - a[1].us)) L.push(`| ${label(c)} | ${v.n} | ${ms(Math.round(v.us))} |`)
        L.push('')
      }
      if (s.cpu !== undefined) {
        const top = Object.entries(s.cpu.byCat).sort((a, b) => b[1] - a[1]).slice(0, 8)
        L.push(`**JS thread (CPU samples)**: busy ${ms(s.cpu.busyUs)} of ${ms(s.wallUs)}. ${top.map(([k, v]) => `${k} ${ms(v)}`).join(', ')}.`, '')
      }
      if (s.threads !== undefined) {
        const top = Object.entries(s.threads).sort((a, b) => b[1] - a[1]).slice(0, 6)
        L.push(`**Native threads (adb top, avg % of one core)**: ${top.map(([k, v]) => `${k} ${v}%`).join(', ')}.`, '')
      }
      if (s.top.length > 0) {
        L.push('<details><summary>Slowest calls inside the step</summary>', '', '| Call | Count | Own time |', '|---|---:|---:|')
        for (const c of s.top) L.push(`| ${c.name} | ${c.n} | ${ms(c.exclUs)} |`)
        L.push('', '</details>', '')
      }
    })
  }
  if (r.relays !== undefined) L.push(...r.relays)
  return L.join('\n') + '\n'
}
