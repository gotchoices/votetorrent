// The "Relays and connection limits" section of both reports (host and device): per process, the order it
// tries its relays in, every relay reservation it attempted with its outcome and duration, whether its
// first held slot is on its first choice, and the connections it turned away at its limits, by reason.
// Read from the records workflows' profiler/relays.ts writes; relays are shown by join key and peer-id
// tail only. Traces from before those records existed say so instead of showing zeros.

import type { ProcessTrace } from './analyze.js'

export type RelayCallKind = 'reserve' | 'renew' | 'join' | 'lost'

export interface RelayAttempt {
  /** µs after the trace started. */
  atUs: number
  durUs: number
  /** reserve: a first ask; renew: the node already held a slot there; join: waited on a queued ask; lost: the slot was dropped. */
  kind: RelayCallKind
  outcome: string
  relay: string
  /** The asking node (join key with tail), when recorded (15 Dec on); '' before. */
  node: string
  /** The call was still open when the trace was read. */
  open: boolean
}

export interface NoSlotGap {
  node: string
  fromUs: number
  /** null: still without a slot when the trace ends. */
  toUs: number | null
}

export interface HomeTick {
  atUs: number
  durUs: number
  kind: string
  to: string
  /** From the first release in the tick to the end of the next granted reservation; undefined when nothing was released. */
  unreachableUs?: number
}

export interface HomeFacts {
  /** The loop ran in this process (`relay.home.start` seen), using its top `k`. */
  started: boolean
  k?: number
  ticks: HomeTick[]
  probes: { yes: number, no: number }
  releases: number
}

export interface ServeFacts {
  reserve: Record<string, number>
  ended: Record<string, number>
  connect: Record<string, number>
  connectUs: number[]
  clients: number
  /** Circuits by "asker → target" (join keys); the target is "not recorded" in a trace from before 15 Dec evening. Folded circuits are not here. */
  pairs: Record<string, { asker: string, target: string, outcomes: Record<string, number>, us: number[] }>
}

export interface RelayFacts {
  /** Relay join keys (with tail), first choice first; empty when no order was recorded. */
  order: string[]
  /** How many relays from the front of `order` the node uses (its top k); undefined when the trace predates it. */
  used?: number
  attempts: RelayAttempt[]
  /** Attempts too short to get their own record (folded), by "kind outcome" (kind omitted for first asks). */
  folded: Record<string, number>
  refusals: Record<string, { n: number, firstUs: number, lastUs: number }>
  /** Outbound connections opened, by remote (join key with tail): total, failed, and failures by error class. */
  opens: Record<string, { n: number, failed: number, why: Record<string, number> }>
  /** Spells in which a node that had held a slot held none, per node. */
  gaps: NoSlotGap[]
  home: HomeFacts
  /** This process as a relay server; undefined when it recorded nothing as one. */
  serve?: ServeFacts
}

const relayLabel = (k: { key: string, peer8: string } | undefined): string => k === undefined ? '?' : (k.peer8 === '' ? k.key : `${k.key} (…${k.peer8})`)

const CALL_RE = /^relay\.(reserve|renew|join)(?::(.+))?$/

interface Rec { id: number, name: string, t0: number, dur: number, open: boolean }

export function relayFacts (t: ProcessTrace): RelayFacts {
  const out: RelayFacts = { order: [], attempts: [], folded: {}, refusals: {}, opens: {}, gaps: [], home: { started: false, ticks: [], probes: { yes: 0, no: 0 }, releases: 0 } }
  const nameOf = (id: number): string => t.names.get(id)?.name ?? ''
  const at = (us: number): number => us - t.startUs
  const keysOf = (id: number): Array<{ key: string, peer8: string }> => t.keys.get(id) ?? []
  let orderT = -Infinity
  const open = (id: number, name: string): void => {
    const remote = keysOf(id)[0]
    if (remote === undefined) return
    const c = out.opens[relayLabel(remote)] ?? (out.opens[relayLabel(remote)] = { n: 0, failed: 0, why: {} })
    c.n++
    const why = name.split(':')[1]
    if (why !== undefined) {
      c.failed++
      c.why[why] = (c.why[why] ?? 0) + 1
    }
  }
  const recs: Rec[] = []
  for (const r of t.roots.values()) recs.push({ id: r.id, name: nameOf(r.name), t0: r.t0, dur: (r.end ?? r.t0) - r.t0, open: r.end === null })
  for (const s of t.spans.values()) recs.push({ id: s.id, name: nameOf(s.name), t0: s.t0, dur: s.dur, open: false })
  recs.sort((a, b) => a.t0 - b.t0)
  const homeReserves: Rec[] = []
  const releases: Rec[] = []
  const serveClients = new Set<string>()
  const serve: ServeFacts = { reserve: {}, ended: {}, connect: {}, connectUs: [], clients: 0, pairs: {} }
  let served = false
  for (const r of recs) {
    const name = r.name
    if (name === 'conn.open' || name.startsWith('conn.open:')) open(r.id, name)
    else if (name === 'relay.order' || name.startsWith('relay.order:')) {
      // a node built twice (a restart in the same trace): the latest order wins
      if (r.t0 >= orderT) {
        orderT = r.t0
        out.order = keysOf(r.id).map(relayLabel)
        const k = Number(name.split(':')[1])
        out.used = Number.isInteger(k) && k >= 1 ? k : undefined
      }
    } else if (name === 'relay.lost') {
      const ks = keysOf(r.id)
      out.attempts.push({ atUs: at(r.t0), durUs: 0, kind: 'lost', outcome: 'lost', relay: relayLabel(ks[0]), node: ks[1] === undefined ? '' : relayLabel(ks[1]), open: false })
    } else if (CALL_RE.test(name)) {
      const m = CALL_RE.exec(name) as RegExpExecArray
      const ks = keysOf(r.id)
      out.attempts.push({ atUs: at(r.t0), durUs: r.dur, kind: m[1] as RelayCallKind, outcome: m[2] ?? 'open', relay: relayLabel(ks[0]), node: ks[1] === undefined ? '' : relayLabel(ks[1]), open: r.open })
    } else if (name.startsWith('conn.refused:')) {
      const reason = name.slice('conn.refused:'.length)
      const c = out.refusals[reason] ?? (out.refusals[reason] = { n: 0, firstUs: at(r.t0), lastUs: at(r.t0) })
      c.n++
      c.firstUs = Math.min(c.firstUs, at(r.t0))
      c.lastUs = Math.max(c.lastUs, at(r.t0))
    } else if (name === 'relay.home.start' || name.startsWith('relay.home.start:')) {
      out.home.started = true
      const k = Number(name.split(':')[1])
      if (Number.isInteger(k) && k >= 1) out.home.k = k
    } else if (name.startsWith('relay.home.probe:')) {
      if (name.endsWith(':yes')) out.home.probes.yes++
      else out.home.probes.no++
    } else if (name === 'relay.home.release') {
      out.home.releases++
      releases.push(r)
    } else if (name.startsWith('relay.home.reserve')) {
      homeReserves.push(r)
    } else if (name.startsWith('relay.home:')) {
      out.home.ticks.push({ atUs: at(r.t0), durUs: r.dur, kind: name.slice('relay.home:'.length), to: keysOf(r.id)[0] === undefined ? '—' : relayLabel(keysOf(r.id)[0]) })
    } else if (name.startsWith('relay.serve.')) {
      served = true
      const word = name.split(':')[1] ?? 'open'
      const c = keysOf(r.id)[0]
      if (c !== undefined) serveClients.add(c.key)
      if (name.startsWith('relay.serve.reserve:')) serve.reserve[word] = (serve.reserve[word] ?? 0) + 1
      else if (name.startsWith('relay.serve.end:')) serve.ended[word] = (serve.ended[word] ?? 0) + 1
      else if (name.startsWith('relay.serve.connect')) {
        serve.connect[word] = (serve.connect[word] ?? 0) + 1
        if (!r.open) serve.connectUs.push(r.dur)
        const [from, to] = keysOf(r.id)
        const asker = from === undefined ? '?' : from.key
        const target = to === undefined ? 'not recorded' : to.key
        const p = serve.pairs[`${asker} → ${target}`] ?? (serve.pairs[`${asker} → ${target}`] = { asker, target, outcomes: {}, us: [] })
        p.outcomes[word] = (p.outcomes[word] ?? 0) + 1
        if (!r.open) p.us.push(r.dur)
      }
    }
  }
  // a tick starts before its port calls, so each is matched to them once every record is read
  for (const tick of out.home.ticks) {
    const t0 = tick.atUs + t.startUs
    const rel = releases.find((x) => x.t0 >= t0 && x.t0 <= t0 + tick.durUs)
    if (rel === undefined) continue
    const got = homeReserves.find((x) => x.t0 >= rel.t0 && x.name === 'relay.home.reserve:ok')
    if (got !== undefined) tick.unreachableUs = got.t0 + got.dur - rel.t0
  }
  for (const [k, h] of Object.entries(t.hists?.h ?? {})) {
    const [, cat, nameId] = k.split('|')
    if (cat !== 'net.relay' && cat !== 'net.relay.serve') continue
    const name = nameOf(Number(nameId))
    const m = CALL_RE.exec(name)
    if (m !== null) {
      const o = `${m[1] === 'reserve' ? '' : `${m[1]} `}${m[2] ?? 'open'}`
      out.folded[o] = (out.folded[o] ?? 0) + h.n
    } else if (name.startsWith('relay.serve.connect')) {
      served = true
      const word = name.split(':')[1] ?? 'open'
      serve.connect[word] = (serve.connect[word] ?? 0) + h.n
    }
  }
  out.attempts.sort((a, b) => a.atUs - b.atUs)
  if (served) {
    serve.clients = serveClients.size
    out.serve = serve
  }
  out.gaps = noSlotGaps(out.attempts)
  return out
}

/** Per node: the spells after it first held a slot in which it held none (a lost slot until the next one granted). */
export function noSlotGaps (attempts: readonly RelayAttempt[]): NoSlotGap[] {
  const held = new Map<string, Set<string>>()
  const since = new Map<string, number>()
  const gaps: NoSlotGap[] = []
  const ev: Array<{ t: number, node: string, relay: string, add: boolean }> = []
  for (const a of attempts) {
    if (a.kind === 'lost') ev.push({ t: a.atUs, node: a.node, relay: a.relay, add: false })
    else if (!a.open && (a.outcome === 'ok' || a.outcome === 'held')) ev.push({ t: a.atUs + a.durUs, node: a.node, relay: a.relay, add: true })
  }
  ev.sort((x, y) => x.t - y.t || (x.add === y.add ? 0 : x.add ? 1 : -1))
  for (const e of ev) {
    const set = held.get(e.node) ?? new Set<string>()
    held.set(e.node, set)
    if (e.add) {
      if (set.size === 0 && since.has(e.node)) {
        gaps.push({ node: e.node, fromUs: since.get(e.node) as number, toUs: e.t })
        since.delete(e.node)
      }
      set.add(e.relay)
    } else if (set.delete(e.relay) && set.size === 0) since.set(e.node, e.t)
  }
  for (const [node, from] of since) gaps.push({ node, fromUs: from, toUs: null })
  return gaps.sort((a, b) => a.fromUs - b.fromUs)
}

const s1 = (us: number): string => (us / 1e6).toFixed(1)
const ms0 = (us: number): string => (us / 1000).toFixed(0)

const pct = (xs: readonly number[], q: number): number => {
  const a = [...xs].sort((x, y) => x - y)
  return a.length === 0 ? 0 : (a[Math.min(a.length - 1, Math.floor(q * a.length))] as number)
}
const count = (r: Record<string, number>): string => Object.keys(r).length === 0 ? 'none' : Object.entries(r).map(([o, n]) => `${o} ${n}`).join(', ')

/** The section's markdown lines for these processes (label, trace). */
export function renderRelaySection (procs: ReadonlyArray<{ label: string, trace: ProcessTrace }>, opts: { maxAttempts?: number } = {}): string[] {
  const maxAttempts = opts.maxAttempts ?? 40
  const L: string[] = ['', '## Relays and connection limits', '']
  const rows = procs.map((p) => ({ label: p.label, trace: p.trace, f: relayFacts(p.trace) }))
  const any = rows.filter((r) => r.f.order.length > 0 || r.f.attempts.length > 0 || Object.keys(r.f.folded).length > 0 || Object.keys(r.f.refusals).length > 0 || r.f.home.started || r.f.serve !== undefined)
  if (any.length === 0) {
    L.push('No relay records in these traces: the relay order, reservation and turn-away records were added on 14 Dec 2026, so older traces cannot show them; or no process asked a relay for a slot. Not measured, not zero.', '')
    return L
  }
  const newer = rows.some((r) => r.f.home.started || r.f.serve !== undefined || r.f.attempts.some((a) => a.kind !== 'reserve' || a.node !== ''))
  L.push('Times are seconds after each trace started. A relay is shown by an 8-character hash of its peer id and the id\'s last 8 characters, never its address. "First slot" is the first reservation the relay granted; "on first choice" compares its relay with the first one in the node\'s own order. In the order, relays marked * are the ones the node uses (its top k); the rest are fallbacks. The control node holds one slot plus a standby, and each open strand reserves on the node\'s top k relays, so several granted slots are normal. Turned away: connections this process refused at its own limits ("max-connections": at its connection cap; "pending": too many half-open inbound connections; "rate-or-deny": the per-host rate limit or the deny list).', '')
  L.push('"New asks" are first requests for a slot on a relay. "Renewals" are calls made while the node already held a slot there: libp2p\'s own refresh before the slot expires (every few minutes on a relay with a 10 min lifetime), or the node asking again; "held" means the slot was still good and nothing was sent. "Joined" calls waited on an ask already queued. "Slots lost" counts reservations the node dropped (a failed refresh, a closed relay connection, an expiry). "Longest without a slot" is, per node, the longest spell between losing its last slot and holding one again; a process can hold several nodes (the control node and each open strand).', '')
  if (!newer) L.push('These traces predate the 15 Dec records: renewals are counted as new asks, and lost slots, homecoming and relay-server records are not recorded (not zero).', '')
  L.push('"Connections to relays": outbound connections this process opened to each relay it knows (from its order or its attempts), failed of total, with the failing error classes. A relay at its connection cap drops the connection, so a full relay shows here as failed connections, not as a refused reservation.', '')
  L.push('| Process | Relay order (first choice first) | New asks by outcome | Renewals | Slots lost | Longest without a slot (s) | First slot after (s) | First slot on | On first choice | Connections to relays (failed/total) | Turned away |', '|---|---|---|---|---:|---|---:|---|---|---|---|')
  for (const { label, trace, f } of rows) {
    const asks: Record<string, number> = {}
    const renew: Record<string, number> = {}
    let lost = 0
    for (const a of f.attempts) {
      if (a.kind === 'lost') {
        lost++
        continue
      }
      const o = a.open ? 'still open' : a.outcome
      const bucket = a.kind === 'reserve' ? asks : renew
      const w = a.kind === 'join' ? `joined ${o}` : o
      bucket[w] = (bucket[w] ?? 0) + 1
    }
    for (const [o, n] of Object.entries(f.folded)) {
      const [kind, word] = o.includes(' ') ? o.split(' ') as [string, string] : ['reserve', o]
      const bucket = kind === 'reserve' ? asks : renew
      const w = kind === 'join' ? `joined ${word}` : word
      bucket[w] = (bucket[w] ?? 0) + n
    }
    const firstOk = f.attempts.find((a) => a.kind !== 'lost' && a.outcome === 'ok' && !a.open)
    const choice = firstOk === undefined || f.order.length === 0 ? '—' : (firstOk.relay === f.order[0] ? 'yes' : `no (choice ${f.order.indexOf(firstOk.relay) + 1 || '?'})`)
    const relays = new Set([...f.order, ...f.attempts.map((a) => a.relay)])
    const conns = [...relays].filter((r) => f.opens[r] !== undefined).map((r) => {
      const c = f.opens[r] as { n: number, failed: number, why: Record<string, number> }
      const why = Object.entries(c.why).map(([w, n]) => `${w} ${n}`).join(', ')
      return `${r.split(' ')[0]}: ${c.failed}/${c.n}${why === '' ? '' : ` (${why})`}`
    }).join('; ')
    const refused = Object.entries(f.refusals).map(([r, c]) => `${r} ${c.n} (${s1(c.firstUs)}–${s1(c.lastUs)} s)`).join(', ')
    const endAt = trace.endUs === null ? undefined : trace.endUs - trace.startUs
    let longest: string = newer ? 'none' : 'not recorded'
    let best = -1
    for (const g of f.gaps) {
      const to = g.toUs ?? endAt
      const d = to === undefined ? 0 : to - g.fromUs
      if (d > best) {
        best = d
        const who = g.node === '' ? '' : ` (node ${g.node.split(' ')[0]})`
        longest = g.toUs === null ? `≥ ${s1(d)}, still none at the end${who}` : `${s1(d)} at ${s1(g.fromUs)}${who}`
      }
    }
    L.push(`| ${label} | ${f.order.length === 0 ? 'not recorded' : f.order.map((o, i) => (f.used !== undefined && i < f.used ? `${o}*` : o)).join(' → ')} | ${count(asks)} | ${count(renew)} | ${newer ? String(lost) : 'not recorded'} | ${longest} | ${firstOk === undefined ? '—' : s1(firstOk.atUs + firstOk.durUs)} | ${firstOk?.relay ?? '—'} | ${choice} | ${conns === '' ? 'none recorded' : conns} | ${refused === '' ? 'none' : refused} |`)
  }

  L.push('', '### Relay homecoming and fallback', '')
  const homeRows = rows.filter((r) => r.f.home.started)
  if (homeRows.length === 0) {
    L.push(newer
      ? 'No process ran the homecoming loop. It runs in the vt peers that have more than one relay; the apps do not run it yet.'
      : 'Not recorded: these traces predate the 15 Dec homecoming records.', '')
  } else {
    L.push('The loop moves a node back to a relay it prefers once that relay answers again, and past its top k when it holds no slot for 20 s. Only ticks that acted are recorded. "Unreachable" is from releasing the lower relay to the new slot being granted: the node has no relay address in between.', '')
    L.push('| Process | Top k | Moves home | Fallbacks | Tried, stayed | Probes (answered/not) | Releases | Longest unreachable while moving (ms) |', '|---|---:|---:|---:|---:|---|---:|---:|')
    for (const { label, f } of homeRows) {
      const h = f.home
      const by = (k: string): number => h.ticks.filter((x) => x.kind === k).length
      const un = h.ticks.map((x) => x.unreachableUs).filter((x): x is number => x !== undefined)
      L.push(`| ${label} | ${h.k ?? '?'} | ${by('moved')} | ${by('failover')} | ${by('stayed')} | ${h.probes.yes}/${h.probes.no} | ${h.releases} | ${un.length === 0 ? '—' : ms0(Math.max(...un))} |`)
    }
    const acted = homeRows.flatMap((r) => r.f.home.ticks.map((x) => ({ label: r.label, x })))
    if (acted.length > 0) {
      L.push('', '| Process | At (s) | Tick | To | Took (ms) | Unreachable (ms) |', '|---|---:|---|---|---:|---:|')
      for (const { label, x } of acted.slice(0, maxAttempts)) L.push(`| ${label} | ${s1(x.atUs)} | ${x.kind} | ${x.to} | ${ms0(x.durUs)} | ${x.unreachableUs === undefined ? '—' : ms0(x.unreachableUs)} |`)
      if (acted.length > maxAttempts) L.push(`| … | | ${acted.length - maxAttempts} more not shown | | | |`)
    }
    L.push('')
  }

  L.push('### This process as a relay server', '')
  const serveRows = rows.filter((r) => r.f.serve !== undefined)
  if (serveRows.length === 0) {
    L.push(newer
      ? 'No process recorded relaying for others (vt `--relay-server` peers record it; the phones do not run a relay server).'
      : 'Not recorded: these traces predate the 15 Dec relay-server records.', '')
  } else {
    L.push('Reservations this process answered as a relay (refused: its slot store was full, the `--relay-slots` cap; denied: turned away before the store, by cadre-core\'s admission, where the stranger cap `--relay-unauthorized-slots` applies, plus any request over a relayed connection, shown in brackets; denials are recorded only since the later 15 Dec profiler, so an older trace shows 0 denied, which means not recorded rather than none), the slots that ended (expired: the lifetime ran out without a renewal; removed: the server dropped it), and the circuits it was asked to open (ok: the target took the stream; stop-failed: the target did not; refused: answered without asking the target, e.g. no reservation). The circuit time is its setup only. Bytes relayed and how long each circuit stays open are not measured.', '')
    L.push('| Process | Reservations (new / renewed / refused / denied) | Slots ended | Clients | Circuits by outcome | Circuit setup median / P95 / max (ms) |', '|---|---|---|---:|---|---|')
    for (const { label, f } of serveRows) {
      const v = f.serve as ServeFacts
      const c = v.connectUs
      L.push(`| ${label} | ${v.reserve.new ?? 0} / ${v.reserve.renew ?? 0} / ${v.reserve.refused ?? 0} / ${(v.reserve.denied ?? 0) + (v.reserve['denied-relayed'] ?? 0)}${(v.reserve['denied-relayed'] ?? 0) > 0 ? ` (${v.reserve['denied-relayed'] ?? 0} relayed)` : ''} | ${count(v.ended)} | ${v.clients} | ${count(v.connect)} | ${c.length === 0 ? '—' : `${ms0(pct(c, 0.5))} / ${ms0(pct(c, 0.95))} / ${ms0(Math.max(...c))}`} |`)
    }
    L.push('')
    const pairRows = serveRows.flatMap(({ label, f }) => Object.values((f.serve as ServeFacts).pairs).map((p) => ({ label, p })))
    if (pairRows.length > 0) {
      L.push('Each circuit by who asked and the peer it asked to reach (join keys; "not recorded": a trace from before the target was recorded, 15 Dec evening). Setup time only.', '')
      L.push('| Process | Asked by | To | Circuits by outcome | Setup max (ms) |', '|---|---|---|---|---:|')
      for (const { label, p } of pairRows.slice(0, maxAttempts)) L.push(`| ${label} | ${p.asker} | ${p.target} | ${count(p.outcomes)} | ${p.us.length === 0 ? '—' : ms0(Math.max(...p.us))} |`)
      if (pairRows.length > maxAttempts) L.push(`| … | | ${pairRows.length - maxAttempts} more not shown | | |`)
      L.push('')
    }
  }

  L.push('### Every reservation attempt', '')
  L.push('| Process | Asked at (s) | Node | Relay | Call | Outcome | Took (ms) |', '|---|---:|---|---|---|---|---:|')
  for (const { label, f } of rows) {
    const list = f.attempts.slice(0, maxAttempts)
    for (const a of list) L.push(`| ${label} | ${s1(a.atUs)} | ${a.node === '' ? '—' : a.node.split(' ')[0]} | ${a.relay} | ${a.kind === 'reserve' ? 'ask' : a.kind} | ${a.open ? 'still open when read' : a.outcome} | ${a.open || a.kind === 'lost' ? '—' : ms0(a.durUs)} |`)
    if (f.attempts.length > list.length) L.push(`| ${label} | … | | | | ${f.attempts.length - list.length} more not shown | |`)
  }
  L.push('')
  return L
}
