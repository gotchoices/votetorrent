// The "Relays and connection limits" section of both reports (host and device): per process, the order it
// tries its relays in, every relay reservation it attempted with its outcome and duration, whether its
// first held slot is on its first choice, and the connections it turned away at its limits, by reason.
// Read from the records workflows' profiler/relays.ts writes; relays are shown by join key and peer-id
// tail only. Traces from before those records existed say so instead of showing zeros.

import type { ProcessTrace } from './analyze.js'

export interface RelayAttempt {
  /** µs after the trace started. */
  atUs: number
  durUs: number
  outcome: string
  relay: string
  /** The call was still open when the trace was read. */
  open: boolean
}

export interface RelayFacts {
  /** Relay join keys (with tail), first choice first; empty when no order was recorded. */
  order: string[]
  /** How many relays from the front of `order` the node uses (its top k); undefined when the trace predates it. */
  used?: number
  attempts: RelayAttempt[]
  /** Attempts too short to get their own record (folded), by outcome. */
  folded: Record<string, number>
  refusals: Record<string, { n: number, firstUs: number, lastUs: number }>
  /** Outbound connections opened, by remote (join key with tail): total, failed, and failures by error class. */
  opens: Record<string, { n: number, failed: number, why: Record<string, number> }>
}

const relayLabel = (k: { key: string, peer8: string } | undefined): string => k === undefined ? '?' : (k.peer8 === '' ? k.key : `${k.key} (…${k.peer8})`)

export function relayFacts (t: ProcessTrace): RelayFacts {
  const out: RelayFacts = { order: [], attempts: [], folded: {}, refusals: {}, opens: {} }
  const nameOf = (id: number): string => t.names.get(id)?.name ?? ''
  const at = (us: number): number => us - t.startUs
  let orderT = -Infinity
  const open = (id: number, name: string): void => {
    const remote = t.keys.get(id)?.[0]
    if (remote === undefined) return
    const c = out.opens[relayLabel(remote)] ?? (out.opens[relayLabel(remote)] = { n: 0, failed: 0, why: {} })
    c.n++
    const why = name.split(':')[1]
    if (why !== undefined) {
      c.failed++
      c.why[why] = (c.why[why] ?? 0) + 1
    }
  }
  for (const r of t.roots.values()) {
    const name = nameOf(r.name)
    if (name === 'conn.open' || name.startsWith('conn.open:')) open(r.id, name)
    else if (name === 'relay.order' || name.startsWith('relay.order:')) {
      // a node built twice (a restart in the same trace): the latest order wins
      if (r.t0 >= orderT) {
        orderT = r.t0
        out.order = (t.keys.get(r.id) ?? []).map(relayLabel)
        const k = Number(name.split(':')[1])
        out.used = Number.isInteger(k) && k >= 1 ? k : undefined
      }
    } else if (name.startsWith('relay.reserve')) {
      out.attempts.push({ atUs: at(r.t0), durUs: (r.end ?? r.t0) - r.t0, outcome: name.split(':')[1] ?? 'open', relay: relayLabel(t.keys.get(r.id)?.[0]), open: r.end === null })
    } else if (name.startsWith('conn.refused:')) {
      const reason = name.slice('conn.refused:'.length)
      const c = out.refusals[reason] ?? (out.refusals[reason] = { n: 0, firstUs: at(r.t0), lastUs: at(r.t0) })
      c.n++
      c.firstUs = Math.min(c.firstUs, at(r.t0))
      c.lastUs = Math.max(c.lastUs, at(r.t0))
    }
  }
  for (const s of t.spans.values()) {
    const name = nameOf(s.name)
    if (name === 'conn.open' || name.startsWith('conn.open:')) open(s.id, name)
    if (!name.startsWith('relay.reserve')) continue
    out.attempts.push({ atUs: at(s.t0), durUs: s.dur, outcome: name.split(':')[1] ?? 'open', relay: relayLabel(t.keys.get(s.id)?.[0]), open: false })
  }
  for (const [k, h] of Object.entries(t.hists?.h ?? {})) {
    const [, cat, nameId] = k.split('|')
    if (cat !== 'net.relay') continue
    const name = nameOf(Number(nameId))
    if (!name.startsWith('relay.reserve')) continue
    const o = name.split(':')[1] ?? 'open'
    out.folded[o] = (out.folded[o] ?? 0) + h.n
  }
  out.attempts.sort((a, b) => a.atUs - b.atUs)
  return out
}

const s1 = (us: number): string => (us / 1e6).toFixed(1)
const ms0 = (us: number): string => (us / 1000).toFixed(0)

/** The section's markdown lines for these processes (label, trace). */
export function renderRelaySection (procs: ReadonlyArray<{ label: string, trace: ProcessTrace }>, opts: { maxAttempts?: number } = {}): string[] {
  const maxAttempts = opts.maxAttempts ?? 40
  const L: string[] = ['', '## Relays and connection limits', '']
  const rows = procs.map((p) => ({ label: p.label, f: relayFacts(p.trace) }))
  const any = rows.filter((r) => r.f.order.length > 0 || r.f.attempts.length > 0 || Object.keys(r.f.folded).length > 0 || Object.keys(r.f.refusals).length > 0)
  if (any.length === 0) {
    L.push('No relay records in these traces: the relay order, reservation and turn-away records were added on 14 Dec 2026, so older traces cannot show them; or no process asked a relay for a slot. Not measured, not zero.', '')
    return L
  }
  L.push('Times are seconds after each trace started. A relay is shown by an 8-character hash of its peer id and the id\'s last 8 characters, never its address. "First slot" is the first reservation the relay granted; "on first choice" compares its relay with the first one in the node\'s own order. In the order, relays marked * are the ones the node uses (its top k); the rest are fallbacks. The control node holds one slot plus a standby, and each open strand reserves on the node\'s top k relays, so several granted slots are normal. Turned away: connections this process refused at its own limits ("max-connections": at its connection cap; "pending": too many half-open inbound connections; "rate-or-deny": the per-host rate limit or the deny list).', '')
  L.push('"Connections to relays": outbound connections this process opened to each relay it knows (from its order or its attempts), failed of total, with the failing error classes. A relay at its connection cap drops the connection, so a full relay shows here as failed connections, not as a refused reservation.', '')
  L.push('| Process | Relay order (first choice first) | Attempts by outcome | First slot after (s) | First slot on | On first choice | Connections to relays (failed/total) | Turned away |', '|---|---|---|---:|---|---|---|---|')
  for (const { label, f } of rows) {
    const by: Record<string, number> = {}
    for (const a of f.attempts) by[a.open ? 'still open' : a.outcome] = (by[a.open ? 'still open' : a.outcome] ?? 0) + 1
    for (const [o, n] of Object.entries(f.folded)) by[o] = (by[o] ?? 0) + n
    const firstOk = f.attempts.find((a) => a.outcome === 'ok' && !a.open)
    const choice = firstOk === undefined || f.order.length === 0 ? '—' : (firstOk.relay === f.order[0] ? 'yes' : `no (choice ${f.order.indexOf(firstOk.relay) + 1 || '?'})`)
    const relays = new Set([...f.order, ...f.attempts.map((a) => a.relay)])
    const conns = [...relays].filter((r) => f.opens[r] !== undefined).map((r) => {
      const c = f.opens[r] as { n: number, failed: number, why: Record<string, number> }
      const why = Object.entries(c.why).map(([w, n]) => `${w} ${n}`).join(', ')
      return `${r.split(' ')[0]}: ${c.failed}/${c.n}${why === '' ? '' : ` (${why})`}`
    }).join('; ')
    const refused = Object.entries(f.refusals).map(([r, c]) => `${r} ${c.n} (${s1(c.firstUs)}–${s1(c.lastUs)} s)`).join(', ')
    L.push(`| ${label} | ${f.order.length === 0 ? 'not recorded' : f.order.map((o, i) => (f.used !== undefined && i < f.used ? `${o}*` : o)).join(' → ')} | ${Object.keys(by).length === 0 ? 'none' : Object.entries(by).map(([o, n]) => `${o} ${n}`).join(', ')} | ${firstOk === undefined ? '—' : s1(firstOk.atUs + firstOk.durUs)} | ${firstOk?.relay ?? '—'} | ${choice} | ${conns === '' ? 'none recorded' : conns} | ${refused === '' ? 'none' : refused} |`)
  }
  L.push('', '### Every reservation attempt', '')
  L.push('| Process | Asked at (s) | Relay | Outcome | Took (ms) |', '|---|---:|---|---|---:|')
  for (const { label, f } of rows) {
    const list = f.attempts.slice(0, maxAttempts)
    for (const a of list) L.push(`| ${label} | ${s1(a.atUs)} | ${a.relay} | ${a.open ? 'still open when read' : a.outcome} | ${a.open ? '—' : ms0(a.durUs)} |`)
    if (f.attempts.length > list.length) L.push(`| ${label} | … | | ${f.attempts.length - list.length} more not shown | |`)
  }
  L.push('')
  return L
}
