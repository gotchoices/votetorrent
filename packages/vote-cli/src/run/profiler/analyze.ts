// The analysis half of `vt run --profile`: reads every daemon's trace file (tracer.ts records) and
// CPU profile, and turns them into per-step time breakdowns. Pure functions over parsed data, so
// the unit tests can feed synthetic traces with known answers.
//
// Attribution: within one root (a verb call, an inbound request, a boot stage, a background task),
// every instant of the root's window goes to the deepest span active at that instant; concurrent
// deepest spans share it equally, and a timer wait gets an instant only when no real work is as
// deep. A span's exclusive time is then split further by the leaf time folded into it (crypto, SQL
// functions, planning): leaf self-time moves from the span's category to the leaf's. So the
// categories of a step always sum to the step's wall time, and whatever no instrumented code covers
// is the root's own exclusive time: "unattributed".

import { createReadStream, readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

export type Agg = Record<string, [number, number]>

export interface TraceSpan {
  id: number
  parent: number
  root: number
  name: number
  t0: number
  dur: number
  agg: Agg | null
  /** Iterator spans: busy segments. */
  segs?: number[][]
  /** Format v2: the call threw or rejected (no error text is ever recorded). */
  threw?: boolean
}

export interface TraceRoot {
  id: number
  kind: string
  label: string
  name: number
  t0: number
  end: number | null
  agg: Agg | null
  /** Format v2: the root's call threw or rejected. */
  threw?: boolean
}

/**
 * A per-call histogram (format v2 `h` record): durations in µs, bucket i holding [2^(i/4), 2^((i+1)/4)),
 * bucket -1 holding zero; lo and hi exact. Sized categories add total input/output bytes and an input
 * size histogram; `f` counts calls that threw.
 */
export interface TraceHist {
  n: number
  lo: number
  hi: number
  b: Record<string, number>
  bi?: number
  bo?: number
  sb?: Record<string, number>
  f?: number
}

export interface ProcessTrace {
  file: string
  label: string
  pid: number
  role: string
  startUs: number
  epochMs: number
  endUs: number | null
  anchor?: { t0: number, t1: number }
  names: Map<number, { name: string, cat: string }>
  roots: Map<number, TraceRoot>
  spans: Map<number, TraceSpan>
  aliases: Map<number, number>
  keys: Map<number, { key: string, peer8: string }[]>
  unscoped: Agg
  endStats?: Record<string, unknown>
  /** Device traces: the process meta (device model, build type, engine). */
  device?: Record<string, unknown>
  /** Device traces: periodic runtime samples (`x` records), in time order. */
  metrics: DeviceMetric[]
  /** Cumulative no-open-span leaf time, timestamped (newer tracers): diff two to get a window's. */
  unscopedSeries: Array<{ t: number, agg: Agg }>
  /**
   * Format v2: the last `h` record (cumulative): `<rootNameId>|<cat>|<nameId>[|a]` -> histogram, and
   * the context-carrying callbacks per root name id.
   */
  hists?: { t: number, h: Record<string, TraceHist>, carried: Record<string, number> }
  /** Format v2: the profiler's own per-call cost (the `c` records, merged). */
  calibration?: Record<string, number>
  /** The trace sink's own counters (last `sink` meta): writes, chars, time spent writing. */
  sink?: Record<string, number>
  /** App facts (meta `app`): role, version. */
  app?: Record<string, unknown>
  /** Startup marks (meta `startup`, merged). */
  startup?: Record<string, number>
  /** Trace format version (meta v). */
  version?: number
}

/**
 * One runtime sample from a device (`["x", tUs, {...}]`), covering the period since the previous one:
 * GC time and count, JS-thread stall time (event-loop lag past 50 ms), the longest single stall, and
 * the heap size at the sample.
 */
export interface DeviceMetric {
  t: number
  periodUs: number
  gcUs: number
  gcN: number
  stallUs: number
  maxLagUs: number
  heapBytes: number
  /** The counters present in the record (p, gc, gcn, stall, lag, heap, conn). */
  has?: string[]
  /** Open libp2p connections at the sample (P5), when recorded. */
  conn?: number
}

function numbersOf (o: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (o === null || typeof o !== 'object') return out
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
  return out
}

export function emptyTrace (file: string): ProcessTrace {
  return {
    file,
    label: '',
    pid: 0,
    role: '',
    startUs: 0,
    epochMs: 0,
    endUs: null,
    names: new Map(),
    roots: new Map(),
    spans: new Map(),
    aliases: new Map(),
    keys: new Map(),
    unscoped: {},
    metrics: [],
    unscopedSeries: []
  }
}

/** Applies one record line to a trace. Malformed lines are skipped and counted by the caller. */
export function applyRecord (t: ProcessTrace, rec: unknown[]): boolean {
  switch (rec[0]) {
    case 'm': {
      const m = rec[1] as Record<string, any>
      if (typeof m.label === 'string') {
        t.label = m.label
        t.pid = Number(m.pid)
        t.role = String(m.role ?? '')
        t.startUs = Number(m.startUs)
        t.epochMs = Number(m.epochMs)
        if (typeof m.v === 'number') t.version = m.v
      }
      if (m.sink !== undefined && typeof m.sink === 'object') t.sink = numbersOf(m.sink)
      if (m.app !== undefined && typeof m.app === 'object') t.app = m.app as Record<string, unknown>
      if (m.startup !== undefined && typeof m.startup === 'object') t.startup = { ...(t.startup ?? {}), ...numbersOf(m.startup) }
      if (m.anchor !== undefined) t.anchor = { t0: Number(m.anchor.t0), t1: Number(m.anchor.t1) }
      if (m.device !== undefined && typeof m.device === 'object') t.device = m.device as Record<string, unknown>
      if (m.end !== undefined) {
        t.endUs = Number(m.end.us)
        t.endStats = m.end
      }
      return true
    }
    case 'n': {
      const name = String(rec[2])
      t.names.set(rec[1] as number, { name, cat: CAT_BY_NAME[name] ?? String(rec[3]) })
      return true
    }
    case 'r': {
      const root: TraceRoot = { id: rec[1] as number, kind: String(rec[2]), label: String(rec[3]), name: rec[4] as number, t0: rec[5] as number, end: rec[6] as number | null, agg: (rec[7] as Agg) || null }
      if (rec[8] === 1) root.threw = true
      t.roots.set(root.id, root)
      return true
    }
    case 's': {
      const span: TraceSpan = { id: rec[1] as number, parent: rec[2] as number, root: rec[3] as number, name: rec[4] as number, t0: rec[5] as number, dur: rec[6] as number, agg: (rec[7] as Agg) || null }
      if (rec[8] === 1) span.threw = true
      t.spans.set(span.id, span)
      return true
    }
    case 'i': {
      const segs = rec[5] as number[][]
      const first = segs[0]
      const last = segs[segs.length - 1]
      const t0 = first === undefined ? 0 : first[0] as number
      const end = last === undefined ? t0 : (last[0] as number) + (last[1] as number)
      const span: TraceSpan = { id: rec[1] as number, parent: rec[2] as number, root: rec[3] as number, name: rec[4] as number, t0, dur: end - t0, agg: (rec[6] as Agg) || null, segs }
      if (rec[7] === 1) span.threw = true
      t.spans.set(span.id, span)
      return true
    }
    case 'a':
      t.aliases.set(rec[1] as number, rec[2] as number)
      return true
    case 'k': {
      const list = t.keys.get(rec[1] as number) ?? []
      list.push({ key: String(rec[2]), peer8: String(rec[3] ?? '') })
      t.keys.set(rec[1] as number, list)
      return true
    }
    case 'u':
      t.unscoped = rec[1] as Agg
      if (typeof rec[2] === 'number') t.unscopedSeries.push({ t: rec[2], agg: rec[1] as Agg })
      return true
    case 'x': {
      const v = (rec[2] ?? {}) as Record<string, unknown>
      const num = (k: string): number => (typeof v[k] === 'number' && Number.isFinite(v[k]) ? v[k] as number : 0)
      const m: DeviceMetric = { t: Number(rec[1]), periodUs: num('p'), gcUs: num('gc'), gcN: num('gcn'), stallUs: num('stall'), maxLagUs: num('lag'), heapBytes: num('heap') }
      // which runtime counters the sample carries: a missing one is "not recorded", never a 0
      m.has = Object.keys(v).filter((k) => typeof v[k] === 'number')
      if (typeof v.conn === 'number') m.conn = v.conn
      t.metrics.push(m)
      return true
    }
    case 'h':
      // cumulative: the last line wins
      if (rec[2] !== null && typeof rec[2] === 'object') t.hists = { t: Number(rec[1]), h: rec[2] as Record<string, TraceHist>, carried: (rec[3] ?? {}) as Record<string, number> }
      return true
    case 'c':
      if (rec[1] !== null && typeof rec[1] === 'object') t.calibration = { ...(t.calibration ?? {}), ...numbersOf(rec[1]) }
      return true
    default:
      return false
  }
}

export async function readTrace (file: string): Promise<{ trace: ProcessTrace, bad: number }> {
  const t = emptyTrace(file)
  let bad = 0
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (line.length === 0) continue
    try {
      if (!applyRecord(t, JSON.parse(line) as unknown[])) bad++
    } catch {
      bad++
    }
  }
  return { trace: t, bad }
}

/**
 * Names whose category is set by what the call does, not by its class. The vote pool's poll loop is a
 * long-poll to the rendezvous: its own time is waiting for other voters' envelopes, not work.
 */
export const CAT_BY_NAME: Readonly<Record<string, string>> = {
  'PoolAgent.pollLoop': 'pool.wait',
  // traces written before the catalog split these out of 'storage'
  'KvRawStorage.flush': 'storage.flush',
  'KvRawStorage.whenDurable': 'storage.flush'
}

export function catOf (t: ProcessTrace, nameId: number): string {
  return t.names.get(nameId)?.cat ?? 'other'
}

/** Transport categories that take the category of the semantic call above them. */
export const TRANSPORT_CATS: ReadonlySet<string> = new Set(['net.rpc', 'net.dial'])
/** Semantic remote calls whose transport time belongs to them. */
export const SEMANTIC_RPC_CATS: ReadonlySet<string> = new Set(['read.remote', 'read.consult', 'rpc.pend', 'rpc.commit', 'rpc.cancel', 'rpc.cluster', 'sync', 'cadre.join'])

/**
 * The category a span's exclusive time is reported under: its own, except that a transport span
 * (ProtocolClient.processMessage, a dial) under a semantic remote call within four levels is that
 * call's wire time, so it reports as the call's category.
 */
export function effectiveCat (t: ProcessTrace, idx: TraceIndex, span: TraceSpan): string {
  const own = catOf(t, span.name)
  if (own === 'timer') {
    // a sleep the vote pool takes between its rounds is pool waiting, not a generic timer
    const p = t.spans.get(idx.parentOf(span.id))
    const pc = p === undefined ? '' : catOf(t, p.name)
    return pc === 'pool' || pc === 'pool.wait' ? 'pool.wait' : own
  }
  if (!TRANSPORT_CATS.has(own)) return own
  let cur = idx.parentOf(span.id)
  for (let i = 0; i < 4 && cur > 0; i++) {
    const p = t.spans.get(cur)
    if (p === undefined) break
    const c = catOf(t, p.name)
    if (SEMANTIC_RPC_CATS.has(c)) return c
    if (!TRANSPORT_CATS.has(c)) break
    cur = idx.parentOf(cur)
  }
  return own
}

export function nameOf (t: ProcessTrace, nameId: number): string {
  return t.names.get(nameId)?.name ?? '?'
}

/** Index: root id -> its spans; span id -> resolved parent (through folded aliases) and depth. */
export interface TraceIndex {
  byRoot: Map<number, TraceSpan[]>
  parentOf: (id: number) => number
  depthOf: (id: number) => number
  children: Map<number, number[]>
}

export function indexTrace (t: ProcessTrace): TraceIndex {
  const byRoot = new Map<number, TraceSpan[]>()
  for (const s of t.spans.values()) {
    const list = byRoot.get(s.root)
    if (list === undefined) byRoot.set(s.root, [s])
    else list.push(s)
  }
  const resolved = new Map<number, number>()
  const parentOf = (id: number): number => {
    const hit = resolved.get(id)
    if (hit !== undefined) return hit
    const s = t.spans.get(id)
    let p = s === undefined ? -1 : s.parent
    let guard = 0
    // a parent that never emitted (folded) resolves through its alias, else to the root
    while (p > 0 && !t.spans.has(p) && !t.roots.has(p) && guard++ < 64) {
      const a = t.aliases.get(p)
      if (a === undefined) {
        p = s?.root ?? -1
        break
      }
      p = a
    }
    resolved.set(id, p)
    return p
  }
  const depth = new Map<number, number>()
  const depthOf = (id: number): number => {
    if (t.roots.has(id)) return 0
    const hit = depth.get(id)
    if (hit !== undefined) return hit
    const chain: number[] = []
    let cur = id
    let d = 0
    for (let i = 0; i < 256; i++) {
      if (t.roots.has(cur) || !t.spans.has(cur)) break
      const known = depth.get(cur)
      if (known !== undefined) {
        d = known
        break
      }
      chain.push(cur)
      cur = parentOf(cur)
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      d++
      depth.set(chain[i] as number, d)
    }
    return depth.get(id) ?? 1
  }
  const children = new Map<number, number[]>()
  for (const s of t.spans.values()) {
    const p = parentOf(s.id)
    const list = children.get(p)
    if (list === undefined) children.set(p, [s.id])
    else list.push(s.id)
  }
  return { byRoot, parentOf, depthOf, children }
}

export interface RootWindow {
  t0: number
  end: number
}

/** A verb or boot root ends when its call returned; inbound and background roots extend to their last span. */
export function rootWindow (root: TraceRoot, spans: readonly TraceSpan[]): RootWindow {
  let end = root.end ?? root.t0
  if (root.kind === 'inbound' || root.kind === 'bg' || root.end === null) {
    for (const s of spans) if (s.t0 + s.dur > end) end = s.t0 + s.dur
  }
  return { t0: root.t0, end }
}

/** Categories that are waiting, not work. */
export const WAIT_CATS: ReadonlySet<string> = new Set(['timer', 'pool.wait'])

/** Exclusive µs per span id (and the root's own, under the root id) inside the root's window. */
export function sweepRoot (t: ProcessTrace, idx: TraceIndex, root: TraceRoot, spans: readonly TraceSpan[], win: RootWindow): Map<number, number> {
  const excl = new Map<number, number>()
  interface Ev { at: number, id: number, open: boolean }
  const evs: Ev[] = []
  // waits: a timer, or a long-poll (WAIT_CATS), wins an instant only when it is deeper than every
  // real call active then, so concurrent work in a sibling is never halved by a wait
  const timer = new Set<number>()
  // a call cannot claim time after its parent returned: what it does then is detached (a
  // fire-and-forget promise), off the caller's path, and must not take an instant from real work
  const clip = new Map<number, number>()
  const clipEnd = (id: number): number => {
    const hit = clip.get(id)
    if (hit !== undefined) return hit
    const chain: number[] = []
    let cur = id
    let bound = Infinity
    for (let i = 0; i < 256; i++) {
      const sp = t.spans.get(cur)
      if (sp === undefined) break
      const known = clip.get(cur)
      if (known !== undefined) {
        bound = known
        break
      }
      chain.push(cur)
      cur = idx.parentOf(cur)
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      const sp = t.spans.get(chain[i] as number) as TraceSpan
      const last = sp.segs !== undefined && sp.segs.length > 0 ? sp.segs[sp.segs.length - 1] as number[] : [sp.t0, sp.dur]
      bound = Math.min(bound, (last[0] as number) + (last[1] as number))
      clip.set(chain[i] as number, bound)
    }
    return bound
  }
  for (const s of spans) {
    if (WAIT_CATS.has(catOf(t, s.name))) timer.add(s.id)
    const pieces = s.segs ?? [[s.t0, s.dur]]
    const parent = idx.parentOf(s.id)
    const cap = t.spans.has(parent) ? clipEnd(parent) : Infinity
    for (const seg of pieces) {
      const a = Math.max(seg[0] as number, win.t0)
      const b = Math.min((seg[0] as number) + (seg[1] as number), win.end, cap)
      if (b <= a) continue
      evs.push({ at: a, id: s.id, open: true }, { at: b, id: s.id, open: false })
    }
  }
  evs.sort((x, y) => x.at - y.at || (x.open === y.open ? 0 : x.open ? 1 : -1))
  const active = new Map<number, number>() // id -> open count (segments never overlap within a span, but guard)
  let cursor = win.t0
  const credit = (until: number): void => {
    const len = until - cursor
    if (len <= 0) return
    if (active.size === 0) {
      excl.set(root.id, (excl.get(root.id) ?? 0) + len)
      return
    }
    let maxReal = -1
    let maxTimer = -1
    for (const id of active.keys()) {
      const d = idx.depthOf(id)
      if (timer.has(id)) {
        if (d > maxTimer) maxTimer = d
      } else if (d > maxReal) maxReal = d
    }
    const useTimer = maxTimer > maxReal
    const depth = useTimer ? maxTimer : maxReal
    const winners: number[] = []
    for (const id of active.keys()) {
      if (idx.depthOf(id) === depth && timer.has(id) === useTimer) winners.push(id)
    }
    const share = len / winners.length
    for (const id of winners) excl.set(id, (excl.get(id) ?? 0) + share)
  }
  for (const ev of evs) {
    credit(ev.at)
    cursor = Math.max(cursor, ev.at)
    if (ev.open) active.set(ev.id, (active.get(ev.id) ?? 0) + 1)
    else {
      const n = (active.get(ev.id) ?? 1) - 1
      if (n <= 0) active.delete(ev.id)
      else active.set(ev.id, n)
    }
  }
  credit(win.end)
  return excl
}

export interface Breakdown {
  /** cat -> µs */
  us: Record<string, number>
  /** cat -> calls (spans + leaves) */
  n: Record<string, number>
}

function add (rec: Record<string, number>, k: string, v: number): void {
  rec[k] = (rec[k] ?? 0) + v
}

export const UNATTRIBUTED = 'unattributed'

/** Per-category µs and call counts for one root, leaf time moved out of the spans that hold it. */
export function breakdownOf (t: ProcessTrace, root: TraceRoot, spans: readonly TraceSpan[], excl: Map<number, number>, idx?: TraceIndex): Breakdown {
  const out: Breakdown = { us: {}, n: {} }
  const place = (id: number, cat: string, agg: Agg | null): void => {
    let own = excl.get(id) ?? 0
    if (agg !== null) {
      for (const [lc, [n, us]] of Object.entries(agg)) {
        add(out.n, lc, n)
        const moved = Math.min(us, own)
        if (moved > 0) {
          add(out.us, lc, moved)
          own -= moved
        }
      }
    }
    if (own > 0) add(out.us, cat, own)
  }
  place(root.id, UNATTRIBUTED, root.agg)
  for (const s of spans) {
    add(out.n, catOf(t, s.name), 1)
    place(s.id, idx === undefined ? catOf(t, s.name) : effectiveCat(t, idx, s), s.agg)
  }
  return out
}

export interface CpuProfile {
  nodes: { id: number, callFrame: { functionName: string, url: string }, children?: number[] }[]
  startTime: number
  endTime: number
  samples: number[]
  timeDeltas: number[]
}

export interface CpuIndex {
  /** sample timestamps (µs, profile clock) and category per sample */
  ts: Float64Array
  cat: string[]
  /** true when any frame of the sample is in a noble crypto package */
  crypto: Uint8Array
  /** profile clock + offset = host clock */
  offset: number
  anchorFound: boolean
}

/** The package a frame belongs to, by URL. */
export function frameCat (url: string, fn: string): string | undefined {
  if (fn === '(garbage collector)') return 'gc'
  if (fn === '(idle)') return 'idle'
  if (fn === '(program)') return 'program'
  if (url.length === 0) return undefined
  if (/@noble\/(curves|hashes|ciphers)\//.test(url)) return 'crypto'
  if (/@chainsafe\/(as-chacha20poly1305|as-sha256)|@chainsafe\/libp2p-noise/.test(url)) return 'net.noise'
  if (/quereus-plugin-optimystic/.test(url)) return 'sql.vtab'
  if (/@quereus\/quereus\//.test(url)) return 'sql'
  if (/@optimystic\/db-core\//.test(url)) return 'txn'
  if (/@optimystic\/db-p2p/.test(url)) return 'p2p'
  if (/@serfab\/cadre-core\//.test(url)) return 'cadre'
  if (/\/packages\/vote-engine\/(?!node_modules\/)/.test(url)) return 'engine'
  if (/\/packages\/workflows\/(?!node_modules\/)/.test(url)) return 'workflow'
  if (/\/packages\/vote-core\/(?!node_modules\/)/.test(url)) return 'core'
  if (/\/packages\/vote-cli\/dist\/run\/profiler\//.test(url)) return 'profiler'
  if (/\/packages\/vote-cli\/(?!node_modules\/)/.test(url)) return 'cli'
  if (/\/(libp2p|@libp2p|@multiformats|multiformats|it-[a-z-]+|uint8arraylist|uint8arrays|@chainsafe|main-event|progress-events|p-queue|race-signal)\//.test(url)) return 'net'
  if (/\/(@peculiar|asn1js|pkijs|cborg|protons-runtime)\//.test(url)) return 'encoding'
  if (url.startsWith('node:')) return undefined
  return 'other'
}

/** Classifies each sample by its leaf-most classified frame; finds the clock anchor. */
export function indexCpu (p: CpuProfile, anchor?: { t0: number, t1: number }): CpuIndex {
  const byId = new Map<number, CpuProfile['nodes'][number]>()
  const parent = new Map<number, number>()
  for (const n of p.nodes) {
    byId.set(n.id, n)
    for (const c of n.children ?? []) parent.set(c, n.id)
  }
  const catMemo = new Map<number, string>()
  const cryptoMemo = new Map<number, boolean>()
  const anchorIds = new Set<number>()
  for (const n of p.nodes) if (n.callFrame.functionName === '__vtprof_anchor_spin') anchorIds.add(n.id)
  const classify = (id: number): string => {
    const hit = catMemo.get(id)
    if (hit !== undefined) return hit
    let cur: number | undefined = id
    let cat: string | undefined
    let guard = 0
    while (cur !== undefined && guard++ < 512) {
      const n = byId.get(cur)
      if (n === undefined) break
      cat = frameCat(n.callFrame.url, n.callFrame.functionName)
      if (cat !== undefined) break
      cur = parent.get(cur)
    }
    const out = cat ?? 'node'
    catMemo.set(id, out)
    return out
  }
  const hasCrypto = (id: number): boolean => {
    const hit = cryptoMemo.get(id)
    if (hit !== undefined) return hit
    const n = byId.get(id)
    let v = false
    if (n !== undefined) {
      if (/@noble\/(curves|hashes|ciphers)\//.test(n.callFrame.url)) v = true
      else {
        const pid = parent.get(id)
        v = pid === undefined ? false : hasCrypto(pid)
      }
    }
    cryptoMemo.set(id, v)
    return v
  }
  const count = p.samples.length
  const ts = new Float64Array(count)
  const cat: string[] = new Array(count)
  const crypto = new Uint8Array(count)
  let t = p.startTime
  const anchorTs: number[] = []
  for (let i = 0; i < count; i++) {
    t += p.timeDeltas[i] ?? 0
    ts[i] = t
    const id = p.samples[i] as number
    cat[i] = classify(id)
    crypto[i] = hasCrypto(id) ? 1 : 0
    if (anchorIds.has(id)) anchorTs.push(t)
  }
  let offset = 0
  let anchorFound = false
  if (anchor !== undefined && anchorTs.length > 0) {
    // the spin's first and last samples bracket [t0, t1]: align their midpoint
    const mid = ((anchorTs[0] as number) + (anchorTs[anchorTs.length - 1] as number)) / 2
    offset = (anchor.t0 + anchor.t1) / 2 - mid
    anchorFound = true
  }
  return { ts, cat, crypto, offset, anchorFound }
}

/** CPU samples (as µs at the profile's interval) per category inside [t0, end) on the host clock. */
export function cpuInWindow (cpu: CpuIndex, t0: number, end: number, intervalUs: number): { us: Record<string, number>, cryptoUs: number, samples: number } {
  const lo = t0 - cpu.offset
  const hi = end - cpu.offset
  // binary search the first sample >= lo
  let a = 0
  let b = cpu.ts.length
  while (a < b) {
    const m = (a + b) >> 1
    if ((cpu.ts[m] as number) < lo) a = m + 1
    else b = m
  }
  const us: Record<string, number> = {}
  let cryptoUs = 0
  let samples = 0
  for (let i = a; i < cpu.ts.length && (cpu.ts[i] as number) < hi; i++) {
    const c = cpu.cat[i] as string
    us[c] = (us[c] ?? 0) + intervalUs
    if (cpu.crypto[i] === 1) cryptoUs += intervalUs
    samples++
  }
  return { us, cryptoUs, samples }
}

export function readCpuProfile (file: string): CpuProfile {
  return JSON.parse(readFileSync(file, 'utf8')) as CpuProfile
}

/** The median sampling interval of a profile, µs. */
export function profileIntervalUs (p: CpuProfile): number {
  const d = p.timeDeltas.slice(1, 20001).filter((x) => x > 0).sort((x, y) => x - y)
  return d.length === 0 ? 1000 : d[Math.floor(d.length / 2)] as number
}
