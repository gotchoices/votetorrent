// P14, the bottleneck classifier: every significant operation (each step, each step name per device,
// each inbound protocol, the heaviest span names) gets one of the brief's eight classes, with the
// measurements behind the verdict.
//
// The time of a root is split exactly as the step report splits it (the deepest instrumented call wins
// each instant, leaf self-time moved out of its host span), and each category goes to a class:
//   cpu              own CPU-type work: crypto, encode/decode, SQL, transaction build, local reads, app code
//   network          transport and remote-call spans (dial, rpc, remote reads, consensus round trips,
//                    sync transfers, cadre strand/relay waits), minus the matched peer processing below
//   peer             matched waiting on another peer: the answering peers' handler time behind this
//                    step's keyed requests (cross-device.ts), capped at the network time it came out of;
//                    plus the vote pool's long-poll for other voters
//   storage          key-value store leaves (kv.*: LevelDB get/put/write/iterate), block storage, disk flushes
//   synchronization  time queued behind a lock (sync.lock: the SQL exec mutex, optimystic's latches)
//   initialization   setup repeated per use: key generation, key derivation or SQL planning done at
//                    least once per two uses of what it sets up (counted from the leaves)
//   memory           GC time in the window (device runtime samples), with heap growth as evidence
//   runtime          JS-thread stall time in the window (device runtime samples)
// Timer waits take the class of the call that set them when that call is network or pool work (a
// backoff before a retry, a sleep between pool rounds); any other timer wait, and time no instrumented
// call covers, is reported as UNCLASSIFIED rather than forced into a class.
//
// Memory and runtime come from 1 s samples and overlap the other classes (a GC pause or a stall happens
// inside some call), so they are not added to the split; they decide the verdict only when large: a
// stall of at least 25% of the wall, or GC of at least 15%, and at least half the largest split class.
// On host peers they are unavailable (host traces carry no runtime samples) and say so.
// A root whose uncovered time (unattributed, unclassified timer waits) is at least half its wall and
// larger than every class is left UNCLASSIFIED, with its largest classified part named in the evidence.

import { catOf, effectiveCat, type Agg, type DeviceMetric, type ProcessTrace } from './analyze.js'
import type { PeerWait } from './cross-device.js'
import type { ProcModel } from './run-model.js'

export const CLASSES = ['cpu', 'network', 'peer', 'storage', 'memory', 'runtime', 'synchronization', 'initialization'] as const
export type BottleneckClass = typeof CLASSES[number]
/** The classes that partition a root's time (memory and runtime overlap them). */
export const SPLIT_CLASSES: readonly BottleneckClass[] = ['cpu', 'network', 'peer', 'storage', 'synchronization', 'initialization']

export const CLASS_TITLES: Readonly<Record<BottleneckClass | 'unclassified', string>> = {
  cpu: 'CPU-bound',
  network: 'Network-bound',
  peer: 'Peer-bound',
  storage: 'Storage-bound',
  memory: 'Memory-bound',
  runtime: 'Runtime-bound',
  synchronization: 'Synchronization-bound',
  initialization: 'Initialization-bound',
  unclassified: 'Unclassified'
}

export const STALL_VERDICT_SHARE = 0.25
export const GC_VERDICT_SHARE = 0.15
/** Uncovered time (timer waits, unattributed) at or above this share leaves a root unclassified. */
export const UNCLASSIFIED_VERDICT_SHARE = 0.5
/** Setup leaves per use at or above which setup counts as repeated per use. */
export const SETUP_PER_USE = 0.5
export const SETUP_MIN_CALLS = 10

const NETWORK_RE = /^(net\.|rpc\.|read\.remote$|read\.consult$|txn\.net$|txn\.cluster$|cluster\.|repo\.|sync$|cadre)/

/** The class of one category key (a timer is keyed `timer@<category of the call that set it>`). */
export function classOfCat (cat: string): BottleneckClass | 'unclassified' {
  if (cat === 'unattributed' || cat === 'timer') return 'unclassified'
  if (cat.startsWith('timer@')) {
    const pc = cat.slice(6)
    if (pc === 'pool' || pc === 'pool.wait') return 'peer'
    return NETWORK_RE.test(pc) ? 'network' : 'unclassified'
  }
  if (cat === 'pool.wait') return 'peer'
  if (cat.startsWith('kv.') || cat === 'storage' || cat === 'storage.flush') return 'storage'
  if (cat === 'sync.lock') return 'synchronization'
  if (NETWORK_RE.test(cat)) return 'network'
  return 'cpu'
}

/** Setup categories and the use categories they set up. */
const SETUP: ReadonlyArray<{ setup: string, uses: RegExp, what: string }> = [
  { setup: 'crypto.keygen', uses: /^crypto\.(sign|ecdh|encrypt|decrypt)/, what: 'key generation per signature, key exchange or cipher use' },
  { setup: 'crypto.kdf', uses: /^crypto\.(encrypt|decrypt)/, what: 'key derivation per encryption or decryption' },
  { setup: 'sql.plan', uses: /^sql\.(exec|engine)$/, what: 'SQL planning per statement run' }
]

export interface CatTimes {
  /** Category key -> µs (timers keyed by the setter's category). Sums to the root's wall. */
  us: Record<string, number>
  /** Category -> calls (spans and leaves). */
  n: Record<string, number>
}

function add (rec: Record<string, number>, k: string, v: number): void {
  if (v === 0) return
  rec[k] = (rec[k] ?? 0) + v
}

/** The time of one root by category, as the step report splits it, timers keyed by their setter. */
export function catTimesOf (p: ProcModel, rootId: number, into?: CatTimes): CatTimes {
  const t: ProcessTrace = p.trace
  const out: CatTimes = into ?? { us: {}, n: {} }
  const root = t.roots.get(rootId)
  const ex = p.excl.get(rootId)
  if (root === undefined || ex === undefined) return out
  const place = (id: number, cat: string, agg: Agg | null): void => {
    let own = ex.get(id) ?? 0
    if (agg !== null) {
      for (const [lc, cell] of Object.entries(agg)) {
        add(out.n, lc, cell[0])
        const moved = Math.min(cell[1], own)
        if (moved > 0) {
          add(out.us, lc, moved)
          own -= moved
        }
      }
    }
    if (own > 0) add(out.us, cat, own)
  }
  place(root.id, 'unattributed', root.agg)
  for (const s of p.idx.byRoot.get(rootId) ?? []) {
    add(out.n, catOf(t, s.name), 1)
    let c = effectiveCat(t, p.idx, s)
    if (c === 'timer') {
      const parent = t.spans.get(p.idx.parentOf(s.id))
      c = `timer@${parent === undefined ? 'root' : effectiveCat(t, p.idx, parent)}`
    }
    place(s.id, c, s.agg)
  }
  return out
}

export interface RuntimeWindow {
  stallUs: number
  maxLagUs: number
  gcUs: number
  gcN: number
  heapStartBytes: number | null
  heapEndBytes: number | null
  heapMaxBytes: number | null
  samples: number
  /** Which counters were present (a device without Hermes GC stats has none). */
  hasGc: boolean
  hasStall: boolean
}

/** Runtime samples inside [t0, end) (local µs), each sample covering (t - p, t], prorated. */
export function runtimeIn (metrics: readonly DeviceMetric[], t0: number, end: number): RuntimeWindow {
  const out: RuntimeWindow = { stallUs: 0, maxLagUs: 0, gcUs: 0, gcN: 0, heapStartBytes: null, heapEndBytes: null, heapMaxBytes: null, samples: 0, hasGc: false, hasStall: false }
  for (const m of metrics) {
    const a = m.t - m.periodUs
    const len = m.t - a
    const o = Math.min(m.t, end) - Math.max(a, t0)
    const frac = len <= 0 ? (m.t >= t0 && m.t < end ? 1 : 0) : (o <= 0 ? 0 : o / len)
    if (frac <= 0) continue
    out.samples++
    const has = m.has ?? ['stall', 'gc', 'heap', 'lag']
    if (has.includes('stall')) out.hasStall = true
    if (has.includes('gc')) out.hasGc = true
    out.stallUs += m.stallUs * frac
    out.gcUs += m.gcUs * frac
    out.gcN += m.gcN * frac
    out.maxLagUs = Math.max(out.maxLagUs, m.maxLagUs)
    if (has.includes('heap')) {
      if (out.heapStartBytes === null) out.heapStartBytes = m.heapBytes
      out.heapEndBytes = m.heapBytes
      out.heapMaxBytes = Math.max(out.heapMaxBytes ?? 0, m.heapBytes)
    }
  }
  out.stallUs = Math.round(out.stallUs)
  out.gcUs = Math.round(out.gcUs)
  out.gcN = Math.round(out.gcN)
  return out
}

export interface Classification {
  wallUs: number
  /** Split classes partition (wall - unclassified); memory and runtime overlap; null = unavailable. */
  classUs: Record<BottleneckClass, number | null>
  unclassifiedUs: number
  unclassifiedBy: Record<string, number>
  /** Category -> µs behind each class. */
  byClass: Record<string, Record<string, number>>
  verdict: BottleneckClass | 'unclassified'
  /** The verdict class's share of the wall. */
  share: number
  evidence: string[]
  unavailable: string[]
}

const fmtMs = (us: number): string => {
  const v = us / 1000
  if (v >= 10000) return `${(v / 1000).toFixed(1)} s`
  if (v >= 1000) return `${(v / 1000).toFixed(2)} s`
  return `${v.toFixed(v >= 100 ? 0 : 1)} ms`
}
const pct = (a: number, b: number): string => (b <= 0 ? '0%' : `${Math.round((100 * a) / b)}%`)

export interface ClassifyInput {
  wallUs: number
  times: CatTimes
  peer?: PeerWait
  /** Device runtime samples in the window; undefined on a host peer. */
  runtime?: RuntimeWindow
  /** Native-bridge leaves (histogram estimate): calls and µs. */
  native?: { n: number, estUs: number }
  /** Why memory and runtime are unavailable, when runtime is undefined (default: a host peer). */
  runtimeUnavailable?: string
}

/**
 * The verdict from class times: the largest split class; runtime or memory when their overlapping
 * share is large; unclassified when uncovered time is at least half the wall and larger than any class.
 */
export function decideVerdict (classUs: Record<BottleneckClass, number | null>, unclassified: number, wall: number): { verdict: BottleneckClass | 'unclassified', best: number, largest?: { cls: BottleneckClass, us: number } } {
  let verdict: BottleneckClass | 'unclassified' = 'unclassified'
  let best = 0
  for (const c of SPLIT_CLASSES) {
    const v = classUs[c] ?? 0
    if (v > best) {
      best = v
      verdict = c
    }
  }
  const stall = classUs.runtime
  const gc = classUs.memory
  if (stall !== null && stall >= STALL_VERDICT_SHARE * wall && stall >= 0.5 * best) {
    verdict = 'runtime'
    best = stall
  } else if (gc !== null && gc >= GC_VERDICT_SHARE * wall && gc >= 0.5 * best) {
    verdict = 'memory'
    best = gc
  }
  if (unclassified >= UNCLASSIFIED_VERDICT_SHARE * wall && unclassified > best) {
    const largest = verdict === 'unclassified' ? undefined : { cls: verdict, us: best }
    return { verdict: 'unclassified', best: unclassified, largest }
  }
  if (verdict === 'unclassified') return { verdict, best: unclassified }
  return { verdict, best }
}

/** Classifies one root's (or a sum of roots') time. Pure: tests feed it numbers. */
export function classify (input: ClassifyInput): Classification {
  const wall = input.wallUs
  const classUs: Record<BottleneckClass, number | null> = { cpu: 0, network: 0, peer: 0, storage: 0, memory: null, runtime: null, synchronization: 0, initialization: 0 }
  const byClass: Record<string, Record<string, number>> = {}
  const unclassifiedBy: Record<string, number> = {}
  let unclassified = 0
  const evidence: string[] = []
  const unavailable: string[] = []
  const put = (cls: BottleneckClass, cat: string, us: number): void => {
    classUs[cls] = (classUs[cls] ?? 0) + us
    const rec = byClass[cls] ?? (byClass[cls] = {})
    rec[cat] = (rec[cat] ?? 0) + us
  }
  // setup repeated per use
  const setupHit = new Set<string>()
  for (const s of SETUP) {
    const n = input.times.n[s.setup] ?? 0
    if (n < SETUP_MIN_CALLS) continue
    let uses = 0
    for (const [c, k] of Object.entries(input.times.n)) if (s.uses.test(c)) uses += k
    if (uses > 0 && n / uses >= SETUP_PER_USE) {
      setupHit.add(s.setup)
      evidence.push(`Initialization: ${n} ${s.setup} calls for ${uses} uses (${(n / uses).toFixed(2)} per use): ${s.what}, ${fmtMs(input.times.us[s.setup] ?? 0)} [measured].`)
    }
  }
  for (const [cat, us] of Object.entries(input.times.us)) {
    if (us <= 0) continue
    const cls = setupHit.has(cat) ? 'initialization' : classOfCat(cat)
    if (cls === 'unclassified') {
      unclassified += us
      const k = cat.startsWith('timer') ? 'timer waits' : 'unattributed'
      unclassifiedBy[k] = (unclassifiedBy[k] ?? 0) + us
    } else put(cls, cat, us)
  }
  // the matched peers' processing comes out of the network time it is inside of
  if (input.peer !== undefined && input.peer.matched > 0) {
    const moved = Math.min(classUs.network ?? 0, input.peer.peerUs)
    if (moved > 0) {
      classUs.network = (classUs.network ?? 0) - moved
      put('peer', 'matched peer processing', moved)
      const rec = byClass.network ?? {}
      rec['minus matched peer processing'] = -moved
      byClass.network = rec
    }
    const top = Object.entries(input.peer.byServer).sort((a, b) => b[1].peerUs - a[1].peerUs).slice(0, 3)
    evidence.push(`Peer: ${input.peer.matched} of ${input.peer.calls} keyed requests matched to the answering peer's handler; waited ${fmtMs(input.peer.waitUs)} in them (summed over concurrent requests), of which the answering peers processed ${fmtMs(input.peer.peerUs)} and transit + queueing took ${fmtMs(input.peer.transitUs)} [measured, per request]; ${fmtMs(moved)} of the step's network time moved to peer-bound. Answered by: ${top.map(([l, v]) => `${l} ${v.n}× (processing ${fmtMs(v.peerUs)}, transit ${fmtMs(v.transitUs)})`).join(', ')}.`)
    if (input.peer.detached > 0) evidence.push(`Peer: ${input.peer.detached} keyed requests ran past the step's return or started after it (detached work); only their time inside the step is counted.`)
    if (input.peer.calls > input.peer.matched) evidence.push(`Peer: ${input.peer.calls - input.peer.matched} keyed requests found no handler in the run's traces (answering peer not traced, or no fit), ${fmtMs(input.peer.unmatchedWaitUs)} of waiting stays network-bound.`)
  } else if (input.peer !== undefined && input.peer.calls > 0) {
    evidence.push(`Peer: none of the ${input.peer.calls} keyed requests matched a handler in the run's traces, so their ${fmtMs(input.peer.unmatchedWaitUs)} stays network-bound.`)
  }
  if (input.runtime !== undefined && input.runtime.samples > 0) {
    const r = input.runtime
    if (r.hasStall) {
      classUs.runtime = r.stallUs
      evidence.push(`Runtime: JS thread stalled ${fmtMs(r.stallUs)} (${pct(r.stallUs, wall)} of the wall), longest single stall ${fmtMs(r.maxLagUs)} [measured, 100 ms lag probe, prorated from 1 s samples].`)
    } else unavailable.push('runtime: the device samples carry no stall counter')
    if (r.hasGc) {
      classUs.memory = r.gcUs
      const growth = r.heapStartBytes !== null && r.heapEndBytes !== null ? r.heapEndBytes - r.heapStartBytes : null
      evidence.push(`Memory: GC ${fmtMs(r.gcUs)} (${pct(r.gcUs, wall)}) in ${r.gcN} collections; heap ${r.heapStartBytes === null ? 'not recorded' : `${(r.heapStartBytes / 1e6).toFixed(0)} MB -> ${((r.heapEndBytes ?? 0) / 1e6).toFixed(0)} MB (growth ${((growth ?? 0) / 1e6).toFixed(0)} MB), peak ${((r.heapMaxBytes ?? 0) / 1e6).toFixed(0)} MB`} [measured, 1 s samples, prorated].`)
    } else unavailable.push('memory: the device samples carry no GC counter (Hermes stats unavailable)')
  } else if (input.runtime !== undefined) {
    unavailable.push('memory and runtime: no device runtime sample inside the window')
  } else {
    unavailable.push(`memory and runtime: ${input.runtimeUnavailable ?? 'unavailable on a host peer (host traces carry no GC or stall samples)'}`)
  }
  if (input.native !== undefined && input.native.n > 0) evidence.push(`Runtime: ${input.native.n} native-bridge leaf calls (JSI crypto), about ${fmtMs(input.native.estUs)} [histogram estimate], already inside the CPU class.`)
  const d = decideVerdict(classUs, unclassified, wall)
  const verdict = d.verdict
  const best = d.best
  if (verdict === 'unclassified' && d.largest !== undefined) evidence.push(`Largest classified part: ${CLASS_TITLES[d.largest.cls]} ${fmtMs(d.largest.us)} (${pct(d.largest.us, wall)}).`)
  // what made the verdict class
  if (verdict !== 'unclassified' && verdict !== 'runtime' && verdict !== 'memory') {
    const parts = Object.entries(byClass[verdict] ?? {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 4)
    evidence.unshift(`${CLASS_TITLES[verdict]}: ${fmtMs(best)} (${pct(best, wall)} of ${fmtMs(wall)}): ${parts.map(([c, v]) => `${c} ${fmtMs(v)}`).join(', ')} [measured].`)
  }
  if (verdict === 'unclassified' && unclassified > 0) evidence.unshift(`Unclassified: ${fmtMs(unclassified)} (${pct(unclassified, wall)}) fits none of the eight classes: ${Object.entries(unclassifiedBy).map(([k, v]) => `${k} ${fmtMs(v)}`).join(', ')} (time no instrumented call covers, or timer waits set outside network and pool work).`)
  else if (unclassified > 0.2 * wall) evidence.push(`Unclassified: ${fmtMs(unclassified)} (${pct(unclassified, wall)}) fits none of the eight classes: ${Object.entries(unclassifiedBy).map(([k, v]) => `${k} ${fmtMs(v)}`).join(', ')}.`)
  return { wallUs: wall, classUs, unclassifiedUs: unclassified, unclassifiedBy, byClass, verdict, share: wall > 0 ? best / wall : 0, evidence, unavailable }
}

/** Classifies one root of a process (a step, an inbound request). */
export function classifyRoot (p: ProcModel, rootId: number, peer?: PeerWait, native?: { n: number, estUs: number }): Classification {
  const win = p.windows.get(rootId)
  const wall = win === undefined ? 0 : win.end - win.t0
  const runtime = p.isDevice && win !== undefined ? runtimeIn(p.trace.metrics, win.t0, win.end) : undefined
  return classify({ wallUs: wall, times: catTimesOf(p, rootId), peer, runtime, native })
}

/** Sums classification inputs (several occurrences of one step, all requests of one protocol). */
export function sumInputs (inputs: readonly ClassifyInput[]): ClassifyInput {
  const out: ClassifyInput = { wallUs: 0, times: { us: {}, n: {} } }
  for (const i of inputs) {
    out.wallUs += i.wallUs
    for (const [k, v] of Object.entries(i.times.us)) add(out.times.us, k, v)
    for (const [k, v] of Object.entries(i.times.n)) add(out.times.n, k, v)
    if (i.peer !== undefined) {
      const p = out.peer ?? (out.peer = { calls: 0, matched: 0, waitUs: 0, peerUs: 0, transitUs: 0, unmatchedWaitUs: 0, detached: 0, byServer: {} })
      p.calls += i.peer.calls
      p.matched += i.peer.matched
      p.waitUs += i.peer.waitUs
      p.peerUs += i.peer.peerUs
      p.transitUs += i.peer.transitUs
      p.unmatchedWaitUs += i.peer.unmatchedWaitUs
      p.detached += i.peer.detached
      for (const [l, v] of Object.entries(i.peer.byServer)) {
        const c = p.byServer[l] ?? (p.byServer[l] = { n: 0, waitUs: 0, peerUs: 0, transitUs: 0 })
        c.n += v.n
        c.waitUs += v.waitUs
        c.peerUs += v.peerUs
        c.transitUs += v.transitUs
      }
    }
    if (i.runtime !== undefined) {
      const r = out.runtime ?? (out.runtime = { stallUs: 0, maxLagUs: 0, gcUs: 0, gcN: 0, heapStartBytes: null, heapEndBytes: null, heapMaxBytes: null, samples: 0, hasGc: false, hasStall: false })
      r.stallUs += i.runtime.stallUs
      r.gcUs += i.runtime.gcUs
      r.gcN += i.runtime.gcN
      r.maxLagUs = Math.max(r.maxLagUs, i.runtime.maxLagUs)
      r.samples += i.runtime.samples
      r.hasGc = r.hasGc || i.runtime.hasGc
      r.hasStall = r.hasStall || i.runtime.hasStall
      if (r.heapStartBytes === null) r.heapStartBytes = i.runtime.heapStartBytes
      if (i.runtime.heapEndBytes !== null) r.heapEndBytes = i.runtime.heapEndBytes
      if (i.runtime.heapMaxBytes !== null) r.heapMaxBytes = Math.max(r.heapMaxBytes ?? 0, i.runtime.heapMaxBytes)
    }
    if (i.native !== undefined) {
      const n = out.native ?? (out.native = { n: 0, estUs: 0 })
      n.n += i.native.n
      n.estUs += i.native.estUs
    }
  }
  return out
}

/** The classification input of one root (so callers can sum several before classifying). */
export function inputOfRoot (p: ProcModel, rootId: number, peer?: PeerWait): ClassifyInput {
  const win = p.windows.get(rootId)
  const wall = win === undefined ? 0 : win.end - win.t0
  return { wallUs: wall, times: catTimesOf(p, rootId), peer, runtime: p.isDevice && win !== undefined ? runtimeIn(p.trace.metrics, win.t0, win.end) : undefined }
}
