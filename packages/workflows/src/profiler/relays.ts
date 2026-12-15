// Relay reservations, each node's relay order and connections turned away at the connection limits
// (14 Dec, after the relay load-balancing and connection-limit changes). Shared by the CLI preload and
// the on-device profiler. Portable: no Node builtin, no react-native import.
//
// What is recorded, and nothing more: a name per outcome, a duration, and for a relay its join key (8 hex
// characters of SHA-256 over its peer id) with its peer id's last 8 characters. Never an address, an
// error message or a remote peer's id in full. The outcome comes from a fixed list: an error's class
// name, or the relay's status word in libp2p's fixed "reservation failed with status <WORD>" message.
//
// None of this changes what the call does: the original runs with the same `this` and arguments, and its
// value or error is passed back unchanged.

import type { JoinKeyFn } from './catalog.js'
import type { Span, Tracer } from './tracer.js'

/** The category of the relay spans: under `net.` so the report counts it as network time. */
export const RELAY_CAT = 'net.relay'
/** The category of a connection turned away. */
export const ACCEPT_CAT = 'net.accept'

const ERROR_OUTCOMES: Readonly<Record<string, string>> = {
  HadEnoughRelaysError: 'had-enough',
  DoubleRelayError: 'double-relay',
  RelayQueueFullError: 'queue-full',
  ListenError: 'listen-error',
  AbortError: 'aborted',
  TimeoutError: 'timeout'
}

const STATUS_OUTCOMES: Readonly<Record<string, string>> = {
  RESERVATION_REFUSED: 'refused',
  RESOURCE_LIMIT_EXCEEDED: 'limit',
  PERMISSION_DENIED: 'denied',
  CONNECTION_FAILED: 'connection-failed',
  NO_RESERVATION: 'no-reservation',
  MALFORMED_MESSAGE: 'malformed',
  UNEXPECTED_MESSAGE: 'unexpected'
}

const STATUS_RE = /^reservation failed with status ([A-Z_]+)$/

/** Every outcome a reservation can be recorded with. */
export const RESERVE_OUTCOMES: readonly string[] = Object.freeze(['ok', ...new Set(Object.values(ERROR_OUTCOMES)), ...Object.values(STATUS_OUTCOMES), 'status-other', 'threw'])

/** The outcome word of a failed reservation, from the fixed list (never the error's text). */
export function reserveOutcome (err: unknown): string {
  try {
    const name = (err as { name?: unknown } | null)?.name
    if (typeof name === 'string' && ERROR_OUTCOMES[name] !== undefined) return ERROR_OUTCOMES[name] as string
    const msg = (err as { message?: unknown } | null)?.message
    const m = typeof msg === 'string' ? STATUS_RE.exec(msg) : null
    if (m !== null) return STATUS_OUTCOMES[m[1] as string] ?? 'status-other'
  } catch {
    // an unreadable error is just "threw"
  }
  return 'threw'
}

/** Why a connection was turned away: read from the manager's own counters after it said no. */
export const REFUSE_REASONS: readonly string[] = Object.freeze(['max-connections', 'pending', 'rate-or-deny'])

function refuseReason (mgr: unknown): string {
  const m = mgr as { incomingPendingConnections?: unknown, maxIncomingPendingConnections?: unknown, maxConnections?: unknown, getConnections?: () => unknown } | null
  if (m === null || typeof m !== 'object') return 'rate-or-deny'
  if (typeof m.incomingPendingConnections === 'number' && m.incomingPendingConnections === m.maxIncomingPendingConnections) return 'pending'
  if (typeof m.getConnections === 'function' && typeof m.maxConnections === 'number') {
    const list = m.getConnections.call(m) as { length?: unknown } | null
    if (typeof list?.length === 'number' && list.length >= m.maxConnections) return 'max-connections'
  }
  return 'rate-or-deny'
}

const P2P_RE = /\/p2p\/([^/]+)\/?$/
const PEER8_RE = /^[A-Za-z0-9_-]{8}$/

function idString (v: unknown): string | undefined {
  try {
    const s = typeof v === 'string' ? v : (v as { toString?: () => unknown } | null)?.toString?.()
    return typeof s === 'string' && s.length > 0 && !s.startsWith('[object') ? s : undefined
  } catch {
    return undefined
  }
}

function keyPeer (tracer: Tracer, joinKey: JoinKeyFn, span: Span, id: string, withTail: boolean): void {
  const k = joinKey(id)
  if (k === undefined) return
  const tail = id.slice(-8)
  tracer.key(span, k, withTail && PEER8_RE.test(tail) ? tail : '')
}

function nameCache (tracer: Tracer, prefix: string, cat: string): (word: string) => number {
  const ids = new Map<string, number>()
  return (word) => {
    let id = ids.get(word)
    if (id === undefined) {
      id = tracer.nameId(`${prefix}:${word}`, cat)
      ids.set(word, id)
    }
    return id
  }
}

const isPatched = (f: unknown): boolean => (f as { __vtprof?: boolean } | undefined)?.__vtprof === true

/**
 * Times every relay reservation the node tries (libp2p circuit-relay transport `ReservationStore.addRelay`)
 * as a `relay.reserve:<outcome>` span keyed by the relay, from asking to the reservation being held or
 * refused. Opened outside any step, it is a background root. Returns 1 when patched, 0 when not.
 */
export function patchRelayReservations (tracer: Tracer, joinKey: JoinKeyFn, cls: unknown): number {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined || proto === null) return 0
  const d = Object.getOwnPropertyDescriptor(proto, 'addRelay')
  if (d === undefined || typeof d.value !== 'function' || isPatched(d.value) || (d.writable !== true && d.configurable !== true)) return 0
  const original = d.value as (...a: unknown[]) => unknown
  const pendingId = tracer.nameId('relay.reserve', RELAY_CAT)
  const outcomeId = nameCache(tracer, 'relay.reserve', RELAY_CAT)
  const patched = function (this: unknown, ...args: unknown[]) {
    let span: Span | undefined
    const settle = (word: string): void => {
      // the span ends right after this (its promise settles next), under the outcome's name
      if (span !== undefined && span.end < 0) span.nameId = outcomeId(word)
    }
    const inner = function (this: unknown) {
      const r = Reflect.apply(original, this, args)
      if (span === undefined || r === null || typeof r !== 'object' || typeof (r as { then?: unknown }).then !== 'function') return r
      return (r as Promise<unknown>).then((v) => {
        settle('ok')
        return v
      }, (e: unknown) => {
        settle(reserveOutcome(e))
        throw e
      })
    }
    return tracer.span(pendingId, inner, this, args, (s) => {
      span = s
      const id = idString(args[0])
      if (id !== undefined) keyPeer(tracer, joinKey, s, id, true)
    })
  }
  ;(patched as { __vtprof?: boolean }).__vtprof = true
  try {
    Object.defineProperty(proto, 'addRelay', { ...d, value: patched })
    return 1
  } catch {
    return 0
  }
}

/**
 * Records each connection the node turns away (libp2p connection manager `acceptIncomingConnection`
 * returning false) as an instant `conn.refused:<reason>` background root. Accepted connections are not
 * recorded (the device runtime samples carry the open connection count). Returns 1 when patched, 0 when not.
 */
export function patchConnectionAccept (tracer: Tracer, cls: unknown): number {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined || proto === null) return 0
  const d = Object.getOwnPropertyDescriptor(proto, 'acceptIncomingConnection')
  if (d === undefined || typeof d.value !== 'function' || isPatched(d.value) || (d.writable !== true && d.configurable !== true)) return 0
  const original = d.value as (...a: unknown[]) => unknown
  const reasonId = nameCache(tracer, 'conn.refused', ACCEPT_CAT)
  const refused = (mgr: unknown): void => {
    try {
      const root = tracer.startRoot('bg', tracer.label, reasonId(refuseReason(mgr)))
      tracer.endSpan(root)
    } catch {
      // a record that cannot be written never changes the answer
    }
  }
  const patched = function (this: unknown, ...args: unknown[]) {
    const ok = Reflect.apply(original, this, args)
    if (ok === false) refused(this)
    else if (ok !== null && typeof ok === 'object' && typeof (ok as { then?: unknown }).then === 'function') {
      ;(ok as Promise<unknown>).then((v) => { if (v === false) refused(this) }, () => {})
    }
    return ok
  }
  ;(patched as { __vtprof?: boolean }).__vtprof = true
  try {
    Object.defineProperty(proto, 'acceptIncomingConnection', { ...d, value: patched })
    return 1
  } catch {
    return 0
  }
}

const ERROR_NAME_RE = /^[A-Za-z]{1,40}Error$/
const PEER_ID_RE = /^(12D3Koo|Qm|16Uiu2)[1-9A-HJ-NP-Za-km-z]{20,}$/

/** The remote peer id an openConnection target names (a PeerId, or a multiaddr ending in /p2p/<id>), or undefined. */
function remotePeerOf (target: unknown): string | undefined {
  const first = Array.isArray(target) ? target[0] : target
  const s = idString(first)
  if (s === undefined) return undefined
  const m = P2P_RE.exec(s)
  if (m !== null) return m[1]
  return PEER_ID_RE.test(s) ? s : undefined
}

/**
 * Times every outbound connection the node opens (libp2p connection manager `openConnection`: libp2p's
 * own dials to relays and bootstrap peers go through it, not through `libp2p.dial`) as a `conn.open`
 * span keyed by the remote peer. One that fails is renamed `conn.open:<ErrorClass>` (the class name
 * only, from libp2p's fixed error classes). A connection refused by a full relay shows up here, as a
 * failed open to that relay, not as a reservation. Returns 1 when patched, 0 when not.
 */
export function patchConnectionOpen (tracer: Tracer, joinKey: JoinKeyFn, cls: unknown): number {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined || proto === null) return 0
  const d = Object.getOwnPropertyDescriptor(proto, 'openConnection')
  if (d === undefined || typeof d.value !== 'function' || isPatched(d.value) || (d.writable !== true && d.configurable !== true)) return 0
  const original = d.value as (...a: unknown[]) => unknown
  const openId = tracer.nameId('conn.open', 'net.dial')
  const failId = nameCache(tracer, 'conn.open', 'net.dial')
  const patched = function (this: unknown, ...args: unknown[]) {
    let span: Span | undefined
    const inner = function (this: unknown) {
      const r = Reflect.apply(original, this, args)
      if (span === undefined || r === null || typeof r !== 'object' || typeof (r as { then?: unknown }).then !== 'function') return r
      return (r as Promise<unknown>).then(undefined, (e: unknown) => {
        if (span !== undefined && span.end < 0) {
          const name = (e as { name?: unknown } | null)?.name
          span.nameId = failId(typeof name === 'string' && ERROR_NAME_RE.test(name) ? name : 'threw')
        }
        throw e
      })
    }
    return tracer.span(openId, inner, this, args, (s) => {
      span = s
      const id = remotePeerOf(args[0])
      if (id !== undefined) keyPeer(tracer, joinKey, s, id, true)
    })
  }
  ;(patched as { __vtprof?: boolean }).__vtprof = true
  try {
    Object.defineProperty(proto, 'openConnection', { ...d, value: patched })
    return 1
  } catch {
    return 0
  }
}

/**
 * Records the order this node will try its relays in, as an instant `relay.order` background root whose
 * join keys are the relays, first choice first. A relay address that names no peer id is keyed by a
 * hash of the whole address, with no tail. `used` is how many of them, from the front, the node actually
 * uses (its top k); when given, the root is named `relay.order:<used>`.
 */
export function recordRelayOrder (tracer: Tracer, joinKey: JoinKeyFn, relays: unknown, used?: unknown): void {
  if (!Array.isArray(relays)) return
  const k = typeof used === 'number' && Number.isInteger(used) && used >= 1 && used <= 64 ? used : undefined
  const root = tracer.startRoot('bg', tracer.label, tracer.nameId(k === undefined ? 'relay.order' : `relay.order:${k}`, RELAY_CAT))
  for (const a of relays) {
    const s = idString(a)
    if (s === undefined) continue
    const m = P2P_RE.exec(s)
    keyPeer(tracer, joinKey, root, m?.[1] ?? s, m !== null)
  }
  tracer.endSpan(root)
}
