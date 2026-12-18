// P9, cross-device matching: each keyed request a process made to another peer (RepoClient get / pend /
// commit, ClusterClient update: `read.remote`, `rpc.*` spans with an 8-hex join key) is matched to the
// handler that answered it on the other process (CoordinatorRepo get / pend / commit, ClusterService
// processRecord: `repo.*`, `cluster.serve` spans under an inbound root, same key). For every matched
// request the result is: the requester's wait (its call's duration), the answering peer's processing (the
// handler span's duration, on the answering peer's own clock) and the remainder (transit and queueing:
// network, relay, the answering peer's inbound queue and stream setup). All three are durations, each
// measured on one clock; no cross-device timestamp is subtracted.
//
// Clocks are never assumed to agree. A request contains its handler, so each candidate pair bounds the
// clock difference of the two devices: handler start >= request start and handler end <= request end.
// Per pair of clock domains, the correction is the value inside the most pair bounds at once (the
// maximum-consensus point; wrong candidates, which share a key by chance, scatter and rarely agree), and
// is reported with the interval where that maximum holds and the number of pairs behind it. It is an
// ESTIMATE, used only to choose between candidates and to draw the timeline; it is labelled as one.
//
// The 8-character peer suffix a request records (the remote peer's id tail) is mapped to the process
// that answered most of that suffix's matched requests, and the second matching pass prefers that
// process: one request fanned out to several holders of the same block is then paired with the right
// handler. Each handler answers at most one request.

import { catOf, type ProcessTrace } from './analyze.js'
import { HOST_DOMAIN, type ProcModel, type RunModel } from './run-model.js'

export const CLIENT_CATS: ReadonlySet<string> = new Set(['read.remote', 'rpc.pend', 'rpc.commit', 'rpc.cluster'])

export function isServerCat (cat: string): boolean {
  return cat.startsWith('repo.') || cat === 'cluster.serve'
}

export interface CallRef {
  /** Process index. */
  p: number
  span: number
  root: number
  key: string
  peer8: string
  cat: string
  /** Local µs. */
  t0: number
  dur: number
  /** Uncorrected timeline ms of t0 (the process's base + t0). */
  ms: number
}

export interface DomainOffset {
  domain: string
  /** Add to the domain's uncorrected timeline ms to put it on the reference domain's clock. */
  offsetMs: number | null
  /** The interval where the consensus holds (ms); null when not estimated. */
  loMs: number | null
  hiMs: number | null
  /** Pairs behind the estimate (along the path from the reference). */
  pairs: number
  via: string[]
  status: 'reference' | 'estimated' | 'unavailable'
}

export interface PairEstimate {
  /** Domains, a < b: the estimate is offset(b) - offset(a). */
  a: string
  b: string
  deltaMs: number
  loMs: number
  hiMs: number
  /** Candidate pair bounds behind the maximum, and all candidates seen. */
  cover: number
  candidates: number
}

export interface Match {
  c: CallRef
  s: CallRef
  /** Requester's wait: the request call's duration. */
  waitUs: number
  /** Answering peer's processing: its handler span's duration (capped at the wait). */
  peerUs: number
  /** Transit and queueing: wait minus processing. */
  transitUs: number
  /** Same clock domain (exact) or across domains (paired through the estimated offset). */
  sameDomain: boolean
}

export interface PeerOwner { label: string, votes: number, total: number }

export interface CrossDevice {
  reference: string
  offsets: Record<string, DomainOffset>
  pairs: PairEstimate[]
  clientCalls: CallRef[]
  serverCalls: number
  matches: Match[]
  /** `${p}:${span}` of the client call -> its match. */
  byClient: Map<string, Match>
  /** `${p}:${rootId}` -> the client calls made inside that root. */
  callsByRoot: Map<string, CallRef[]>
  peerOwners: Record<string, PeerOwner>
}

export interface CrossOptions {
  /** Largest wall-clock disagreement considered when pairing across domains (ms). */
  maxSkewMs?: number
  /** Pair bounds needed before a domain pair's correction is used. */
  minPairs?: number
  /** Same-domain start slack (ms), as in the host report. */
  slackMs?: number
}

const sid = (p: number, id: number): string => `${p}:${id}`

function collect (procs: readonly ProcModel[]): { clients: CallRef[], servers: Map<string, CallRef[]>, serverCount: number } {
  const clients: CallRef[] = []
  const servers = new Map<string, CallRef[]>()
  let serverCount = 0
  for (const p of procs) {
    const t: ProcessTrace = p.trace
    for (const [spanId, keys] of t.keys) {
      const span = t.spans.get(spanId)
      if (span === undefined) continue
      const cat = catOf(t, span.name)
      const client = CLIENT_CATS.has(cat)
      const server = !client && isServerCat(cat) && t.roots.get(span.root)?.kind === 'inbound'
      if (!client && !server) continue
      for (const k of keys) {
        const ref: CallRef = { p: p.i, span: spanId, root: span.root, key: k.key, peer8: k.peer8, cat, t0: span.t0, dur: span.dur, ms: p.baseMs + span.t0 / 1000 }
        if (client) clients.push(ref)
        else {
          const list = servers.get(k.key) ?? []
          list.push(ref)
          servers.set(k.key, list)
          serverCount++
        }
      }
    }
  }
  for (const list of servers.values()) list.sort((a, b) => a.ms - b.ms)
  return { clients, servers, serverCount }
}

/** Candidates of `c`: same key, another process, starting within ±skew of the request (uncorrected). */
function candidatesOf (c: CallRef, list: readonly CallRef[] | undefined, skewMs: number, cap = 64): CallRef[] {
  if (list === undefined) return []
  const lo = c.ms - skewMs
  const hi = c.ms + c.dur / 1000 + skewMs
  let a = 0
  let b = list.length
  while (a < b) {
    const m = (a + b) >> 1
    if ((list[m] as CallRef).ms < lo) a = m + 1
    else b = m
  }
  const out: CallRef[] = []
  for (let i = a; i < list.length && (list[i] as CallRef).ms <= hi; i++) {
    const s = list[i] as CallRef
    if (s.p !== c.p) out.push(s)
  }
  if (out.length <= cap) return out
  return out.sort((x, y) => Math.abs(x.ms - c.ms) - Math.abs(y.ms - c.ms)).slice(0, cap)
}

/** The point inside the most closed intervals, the interval where that maximum holds, and the count. */
export function maxConsensus (intervals: ReadonlyArray<readonly [number, number]>): { at: number, lo: number, hi: number, cover: number } | undefined {
  if (intervals.length === 0) return undefined
  const ev: Array<[number, number]> = []
  for (const [lo, hi] of intervals) {
    if (!(hi >= lo)) continue
    ev.push([lo, 1], [hi, -1])
  }
  // opens before closes at the same point: closed intervals touching at a point overlap there
  ev.sort((x, y) => x[0] - y[0] || y[1] - x[1])
  let cur = 0
  let best = 0
  let bs = 0
  let be = 0
  let open = false
  for (const [x, d] of ev) {
    if (d > 0) {
      cur++
      if (cur > best) {
        best = cur
        bs = x
        open = true
      }
    } else {
      if (open && cur === best) {
        be = x
        open = false
      }
      cur--
    }
  }
  if (best === 0) return undefined
  return { at: (bs + be) / 2, lo: bs, hi: be, cover: best }
}

function estimatePairs (procs: readonly ProcModel[], clients: readonly CallRef[], servers: Map<string, CallRef[]>, skewMs: number): PairEstimate[] {
  const byPair = new Map<string, { a: string, b: string, iv: Array<[number, number]> }>()
  const slack = 0.5
  for (const c of clients) {
    const da = (procs[c.p] as ProcModel).domain
    for (const s of candidatesOf(c, servers.get(c.key), skewMs)) {
      const db = (procs[s.p] as ProcModel).domain
      if (db === da || s.dur > c.dur + 1000) continue
      // offset(db) - offset(da) within [c.start - s.start, c.end - s.end]
      let lo = c.ms - s.ms - slack
      let hi = c.ms + c.dur / 1000 - (s.ms + s.dur / 1000) + slack
      let a = da
      let b = db
      if (db < da) {
        a = db
        b = da
        ;[lo, hi] = [-hi, -lo]
      }
      const k = `${a}\u0000${b}`
      const cell = byPair.get(k) ?? { a, b, iv: [] }
      cell.iv.push([lo, hi])
      byPair.set(k, cell)
    }
  }
  const out: PairEstimate[] = []
  for (const cell of byPair.values()) {
    const m = maxConsensus(cell.iv)
    if (m === undefined) continue
    out.push({ a: cell.a, b: cell.b, deltaMs: m.at, loMs: m.lo, hiMs: m.hi, cover: m.cover, candidates: cell.iv.length })
  }
  return out.sort((x, y) => (x.a + x.b).localeCompare(y.a + y.b))
}

/** Per-domain corrections from the pair estimates: the best-supported path from the reference. */
export function solveOffsets (domains: readonly string[], pairs: readonly PairEstimate[], reference: string, minPairs: number): Record<string, DomainOffset> {
  const out: Record<string, DomainOffset> = {}
  out[reference] = { domain: reference, offsetMs: 0, loMs: 0, hiMs: 0, pairs: 0, via: [], status: 'reference' }
  const usable = pairs.filter((p) => p.cover >= minPairs)
  for (;;) {
    let best: { from: string, to: string, pair: PairEstimate, sign: number } | undefined
    for (const p of usable) {
      const ka = out[p.a] !== undefined
      const kb = out[p.b] !== undefined
      if (ka === kb) continue
      if (best === undefined || p.cover > best.pair.cover) best = ka ? { from: p.a, to: p.b, pair: p, sign: 1 } : { from: p.b, to: p.a, pair: p, sign: -1 }
    }
    if (best === undefined) break
    const from = out[best.from] as DomainOffset
    const d = best.sign * best.pair.deltaMs
    const lo = best.sign > 0 ? best.pair.loMs : -best.pair.hiMs
    const hi = best.sign > 0 ? best.pair.hiMs : -best.pair.loMs
    out[best.to] = {
      domain: best.to,
      offsetMs: (from.offsetMs as number) + d,
      loMs: (from.loMs as number) + lo,
      hiMs: (from.hiMs as number) + hi,
      pairs: best.pair.cover,
      via: [...from.via, best.from],
      status: 'estimated'
    }
  }
  for (const d of domains) if (out[d] === undefined) out[d] = { domain: d, offsetMs: null, loMs: null, hiMs: null, pairs: 0, via: [], status: 'unavailable' }
  return out
}

export function matchRun (model: RunModel, opts: CrossOptions = {}): CrossDevice {
  const skewMs = opts.maxSkewMs ?? 120_000
  const minPairs = opts.minPairs ?? 3
  const slackMs = opts.slackMs ?? 5
  const procs = model.procs
  const { clients, servers, serverCount } = collect(procs)
  const domains = [...new Set(procs.map((p) => p.domain))].sort()
  const reference = domains.includes(HOST_DOMAIN) ? HOST_DOMAIN : (domains[0] ?? HOST_DOMAIN)
  const pairs = estimatePairs(procs, clients, servers, skewMs)
  const offsets = solveOffsets(domains, pairs, reference, minPairs)
  const halfWidth = (d: string): number => {
    const o = offsets[d]
    return o === undefined || o.loMs === null || o.hiMs === null ? 0 : (o.hiMs - o.loMs) / 2
  }
  // the candidates of each request that fit inside it once the clocks are corrected
  const fits = new Map<CallRef, CallRef[]>()
  for (const c of clients) {
    const pc = procs[c.p] as ProcModel
    const oc = offsets[pc.domain]?.offsetMs
    const out: CallRef[] = []
    for (const s of candidatesOf(c, servers.get(c.key), skewMs)) {
      const ps = procs[s.p] as ProcModel
      const same = ps.domain === pc.domain
      const os = offsets[ps.domain]?.offsetMs
      if (!same && (oc === null || oc === undefined || os === null || os === undefined)) continue
      const shift = same ? 0 : (os as number) - (oc as number)
      const tol = same ? slackMs : Math.max(slackMs, halfWidth(pc.domain) + halfWidth(ps.domain) + 1)
      const sStart = s.ms + shift
      const cEnd = c.ms + c.dur / 1000
      if (same) {
        if (sStart < c.ms - tol || sStart > cEnd) continue
      } else if (sStart < c.ms - tol || sStart + s.dur / 1000 > cEnd + tol) continue
      out.push(s)
    }
    if (out.length > 0) fits.set(c, out)
  }
  const label = (s: CallRef): string => (procs[s.p] as ProcModel).trace.label
  const assign = (owners: Record<string, PeerOwner> | undefined): Match[] => {
    const used = new Set<string>()
    const order = [...fits.entries()].sort((x, y) => x[1].length - y[1].length || x[0].ms - y[0].ms)
    const out: Match[] = []
    for (const [c, cands] of order) {
      const owner = owners?.[c.peer8]
      let pool = cands.filter((s) => !used.has(sid(s.p, s.span)))
      if (owner !== undefined) {
        const mine = pool.filter((s) => label(s) === owner.label)
        if (mine.length > 0) pool = mine
      }
      let best: CallRef | undefined
      for (const s of pool) {
        if (best === undefined) best = s
        else {
          const fitS = s.dur <= c.dur ? 1 : 0
          const fitB = best.dur <= c.dur ? 1 : 0
          if (fitS > fitB || (fitS === fitB && s.dur > best.dur)) best = s
        }
      }
      if (best === undefined) continue
      used.add(sid(best.p, best.span))
      const peerUs = Math.min(best.dur, c.dur)
      out.push({ c, s: best, waitUs: c.dur, peerUs, transitUs: c.dur - peerUs, sameDomain: (procs[best.p] as ProcModel).domain === (procs[c.p] as ProcModel).domain })
    }
    return out
  }
  // pass 1: who answers each peer suffix
  const first = assign(undefined)
  const votes = new Map<string, Map<string, number>>()
  for (const m of first) {
    if (m.c.peer8.length === 0) continue
    const v = votes.get(m.c.peer8) ?? new Map<string, number>()
    const l = label(m.s)
    v.set(l, (v.get(l) ?? 0) + 1)
    votes.set(m.c.peer8, v)
  }
  const peerOwners: Record<string, PeerOwner> = {}
  for (const [p8, v] of votes) {
    const total = [...v.values()].reduce((a, n) => a + n, 0)
    const [top, n] = [...v.entries()].sort((a, b) => b[1] - a[1])[0] as [string, number]
    if (n >= 3 && n / total >= 0.6) peerOwners[p8] = { label: top, votes: n, total }
  }
  const matches = assign(peerOwners).sort((a, b) => a.c.ms - b.c.ms)
  const byClient = new Map<string, Match>()
  for (const m of matches) byClient.set(sid(m.c.p, m.c.span), m)
  const callsByRoot = new Map<string, CallRef[]>()
  // one request recorded with several keys is one call: keep its first key
  const seen = new Set<string>()
  for (const c of clients) {
    const k = sid(c.p, c.span)
    if (seen.has(k)) continue
    seen.add(k)
    const rk = sid(c.p, c.root)
    const list = callsByRoot.get(rk) ?? []
    list.push(c)
    callsByRoot.set(rk, list)
  }
  return { reference, offsets, pairs, clientCalls: clients, serverCalls: serverCount, matches, byClient, callsByRoot, peerOwners }
}

/** Timeline ms of local µs on process `p`, corrected by its domain's estimated offset when there is one. */
export function timelineMs (p: ProcModel, us: number, cross: CrossDevice | undefined): number {
  const o = cross?.offsets[p.domain]?.offsetMs
  return p.baseMs + us / 1000 + (typeof o === 'number' ? o : 0)
}

export interface PeerWait {
  /** Keyed requests made inside the step (started before it returned). */
  calls: number
  matched: number
  /**
   * Sums over the matched requests (µs), each clipped to the step's window: the wait, the answering
   * peer's processing (capped at the clipped wait), the remainder (transit and queueing).
   */
  waitUs: number
  peerUs: number
  transitUs: number
  /** Wait of the requests that found no handler (no trace of the answering peer, or no fit), clipped. */
  unmatchedWaitUs: number
  /** Requests still running when the step returned (detached: their time after it is not counted). */
  detached: number
  /** Per answering process label. */
  byServer: Record<string, { n: number, waitUs: number, peerUs: number, transitUs: number }>
}

/** The keyed requests a root made and what the answering peers did with them, inside the root's window. */
export function peerWaitOf (cross: CrossDevice, procs: readonly ProcModel[], p: number, rootId: number): PeerWait {
  const out: PeerWait = { calls: 0, matched: 0, waitUs: 0, peerUs: 0, transitUs: 0, unmatchedWaitUs: 0, detached: 0, byServer: {} }
  const win = procs[p]?.windows.get(rootId)
  for (const c of cross.callsByRoot.get(sid(p, rootId)) ?? []) {
    const end = win === undefined ? c.t0 + c.dur : Math.min(c.t0 + c.dur, win.end)
    if (win !== undefined && c.t0 >= win.end) {
      out.detached++
      continue
    }
    if (end < c.t0 + c.dur) out.detached++
    const wait = Math.max(0, end - c.t0)
    out.calls++
    const m = cross.byClient.get(sid(c.p, c.span))
    if (m === undefined) {
      out.unmatchedWaitUs += wait
      continue
    }
    const peer = Math.min(m.peerUs, wait)
    out.matched++
    out.waitUs += wait
    out.peerUs += peer
    out.transitUs += wait - peer
    const l = procs[m.s.p]?.trace.label ?? '?'
    const cell = out.byServer[l] ?? (out.byServer[l] = { n: 0, waitUs: 0, peerUs: 0, transitUs: 0 })
    cell.n++
    cell.waitUs += wait
    cell.peerUs += peer
    cell.transitUs += wait - peer
  }
  return out
}
