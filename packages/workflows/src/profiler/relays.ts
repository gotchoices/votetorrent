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
export const RESERVE_OUTCOMES: readonly string[] = Object.freeze(['ok', 'held', ...new Set(Object.values(ERROR_OUTCOMES)), ...Object.values(STATUS_OUTCOMES), 'status-other', 'threw'])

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

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'

/**
 * A peer id's string form from its multihash bytes, as libp2p's `peerId.toString()` gives it (base58btc,
 * no multibase prefix); undefined for anything that is not a plausible multihash. Used where the wire
 * carries the id as bytes (a circuit request's target).
 */
export function peerIdFromMultihashBytes (v: unknown): string | undefined {
  if (!(v instanceof Uint8Array) || v.length < 2 || v.length > 128) return undefined
  const digits: number[] = []
  for (const byte of v) {
    let carry = byte
    for (let i = 0; i < digits.length; i++) {
      carry += (digits[i] as number) << 8
      digits[i] = carry % 58
      carry = (carry / 58) | 0
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = (carry / 58) | 0
    }
  }
  let out = ''
  for (let i = 0; i < v.length && v[i] === 0; i++) out += '1'
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i] as number]
  return out
}

function keyPeer (tracer: Tracer, joinKey: JoinKeyFn, span: Span, id: string, withTail: boolean): boolean {
  const k = joinKey(id)
  if (k === undefined) return false
  const tail = id.slice(-8)
  tracer.key(span, k, withTail && PEER8_RE.test(tail) ? tail : '')
  return true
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

/** How an `addRelay` call starts: a first ask, a renewal of a slot the store already holds, or a second call
 * that joins the ask already queued for that relay. */
type ReserveKind = 'reserve' | 'renew' | 'join'

function reserveKind (store: unknown, peer: unknown): { kind: ReserveKind, existing: unknown } {
  try {
    const s = store as { reserveQueue?: { find?: (p: unknown) => unknown }, reservations?: { get?: (p: unknown) => unknown } } | null
    if (s?.reserveQueue?.find?.call(s.reserveQueue, peer) != null) return { kind: 'join', existing: undefined }
    const e = s?.reservations?.get?.call(s.reservations, peer)
    if (e != null) return { kind: 'renew', existing: e }
  } catch {
    // an unreadable store is a first ask
  }
  return { kind: 'reserve', existing: undefined }
}

/** The node's own peer id, keyed second on its relay records so the report can tell nodes in one process apart. */
function keySelf (tracer: Tracer, joinKey: JoinKeyFn, span: Span, self: unknown): void {
  const id = idString((self as { peerId?: unknown } | null)?.peerId)
  if (id !== undefined) keyPeer(tracer, joinKey, span, id, true)
}

/**
 * Times every relay reservation the node tries (libp2p circuit-relay transport `ReservationStore.addRelay`),
 * keyed by the relay and then by the node itself, from asking to the reservation being held or refused.
 * The name says which call it was:
 * - `relay.reserve:<outcome>`: a first ask for a slot on that relay;
 * - `relay.renew:<outcome>`: the store already held a slot there (libp2p's own refresh before expiry, or the
 *   node asking again); `relay.renew:held` when it found the slot still good and asked nothing;
 * - `relay.join:<outcome>`: a call that waited on the ask already queued for that relay.
 * Each reservation the store drops (`relay:removed`: a failed refresh, a closed relay connection, an
 * expiry) is an instant `relay.lost` root keyed the same way. Opened outside any step, a call is a
 * background root. Returns 1 when patched, 0 when not.
 */
export function patchRelayReservations (tracer: Tracer, joinKey: JoinKeyFn, cls: unknown): number {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined || proto === null) return 0
  const d = Object.getOwnPropertyDescriptor(proto, 'addRelay')
  if (d === undefined || typeof d.value !== 'function' || isPatched(d.value) || (d.writable !== true && d.configurable !== true)) return 0
  const original = d.value as (...a: unknown[]) => unknown
  const pendingIds: Record<ReserveKind, number> = {
    reserve: tracer.nameId('relay.reserve', RELAY_CAT),
    renew: tracer.nameId('relay.renew', RELAY_CAT),
    join: tracer.nameId('relay.join', RELAY_CAT)
  }
  const outcomeIds: Record<ReserveKind, (word: string) => number> = {
    reserve: nameCache(tracer, 'relay.reserve', RELAY_CAT),
    renew: nameCache(tracer, 'relay.renew', RELAY_CAT),
    join: nameCache(tracer, 'relay.join', RELAY_CAT)
  }
  const lostId = tracer.nameId('relay.lost', RELAY_CAT)
  const watched = new WeakSet<object>()
  // a store's first addRelay comes before it holds any reservation, so no removal is missed
  const watch = (store: unknown): void => {
    try {
      if (store === null || typeof store !== 'object' || watched.has(store)) return
      watched.add(store)
      const add = (store as { addEventListener?: unknown }).addEventListener
      if (typeof add !== 'function') return
      add.call(store, 'relay:removed', (ev: unknown) => {
        try {
          const root = tracer.startRoot('bg', tracer.label, lostId)
          const id = idString((ev as { detail?: { relay?: unknown } } | null)?.detail?.relay)
          if (id !== undefined) keyPeer(tracer, joinKey, root, id, true)
          keySelf(tracer, joinKey, root, store)
          tracer.endSpan(root)
        } catch {
          // a record that cannot be written never changes the store
        }
      })
    } catch {
      // left unwatched
    }
  }
  const patched = function (this: unknown, ...args: unknown[]) {
    watch(this)
    const { kind, existing } = reserveKind(this, args[0])
    let span: Span | undefined
    const settle = (word: string): void => {
      // the span ends right after this (its promise settles next), under the outcome's name
      if (span !== undefined && span.end < 0) span.nameId = outcomeIds[kind](word)
    }
    const inner = function (this: unknown) {
      const r = Reflect.apply(original, this, args)
      if (span === undefined || r === null || typeof r !== 'object' || typeof (r as { then?: unknown }).then !== 'function') return r
      return (r as Promise<unknown>).then((v) => {
        let held = false
        try {
          held = kind === 'renew' && existing !== undefined && (v as { details?: unknown } | null)?.details === existing
        } catch {
          // read as a renewal
        }
        settle(held ? 'held' : 'ok')
        return v
      }, (e: unknown) => {
        settle(reserveOutcome(e))
        throw e
      })
    }
    const store = this
    return tracer.span(pendingIds[kind], inner, this, args, (s) => {
      span = s
      const id = idString(args[0])
      if (id !== undefined) keyPeer(tracer, joinKey, s, id, true)
      keySelf(tracer, joinKey, s, store)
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
/** A system or library error code: Node's `ECONNREFUSED`-style codes and `ERR_*` codes. */
const ERROR_CODE_RE = /^(E[A-Z0-9]{2,24}|ERR_[A-Z0-9_]{1,40})$/
/** A thrown value's class name, when it is not an Error (an event, say). Minified names are too short. */
const CTOR_NAME_RE = /^[A-Z][A-Za-z]{2,39}$/
/** At most this many distinct inner classes are listed for an error that wraps several. */
const INNER_CLASSES = 3

/**
 * The class of a thrown value, for a failed call's name: never the error's message. It is the error's
 * class name (`TimeoutError`), or `Error` for a plain Error; then `.<code>` when the error carries a
 * system or library code (`Error.ECONNREFUSED`); then, for an error that wraps others (an AggregateError's
 * `errors`, or a plain Error's `cause`), `/` and each distinct inner class, sorted, at most three
 * (`AggregateError/Error.ECONNREFUSED/TimeoutError`, `/more` when there were others). A value with no
 * readable class is `threw`.
 */
export function errorClassOf (e: unknown, depth = 0): string {
  try {
    if (e === null || typeof e !== 'object') return 'threw'
    const err = e as { name?: unknown, code?: unknown, errors?: unknown, cause?: unknown, constructor?: { name?: unknown } }
    const name = err.name
    let base: string | undefined
    if (typeof name === 'string' && (name === 'Error' || ERROR_NAME_RE.test(name))) base = name
    else if (name === undefined || name === null) {
      const ctor = err.constructor?.name
      if (typeof ctor === 'string' && CTOR_NAME_RE.test(ctor) && ctor !== 'Object') base = ctor
    }
    const code = typeof err.code === 'string' && ERROR_CODE_RE.test(err.code) ? err.code : undefined
    let out = base === undefined ? (code ?? 'threw') : code === undefined ? base : `${base}.${code}`
    if (depth < 2) {
      let inner: string[] = []
      if (Array.isArray(err.errors)) inner = err.errors.slice(0, 64).map((x) => errorClassOf(x, depth + 1))
      else if (err.cause !== undefined && code === undefined && (base === undefined || base === 'Error')) inner = [errorClassOf(err.cause, depth + 1)]
      const distinct = [...new Set(inner.flatMap((c) => c.split('/')))].sort()
      if (distinct.length > 0) out += '/' + distinct.slice(0, INNER_CLASSES).join('/') + (distinct.length > INNER_CLASSES ? '/more' : '')
    }
    return out.length <= 100 ? out : out.slice(0, 100)
  } catch {
    return 'threw'
  }
}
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
 * span keyed by the remote peer. One that fails is renamed `conn.open:<class>`, its class from
 * errorClassOf (class names and error codes only, never the message). A connection refused by a full relay shows up here, as a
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
          span.nameId = failId(errorClassOf(e))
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

// ---- this node as a relay server (vt --relay-server; circuit-relay-v2 server classes) ----

/** The category of what this node does as a relay for others. */
export const SERVE_CAT = 'net.relay.serve'

/**
 * Records each reservation request this node answers as a relay server (circuit-relay-v2 server
 * `ReservationStore.reserve`, synchronous) as an instant `relay.serve.reserve:<new|renew|refused>` root keyed
 * by the client, and each granted slot's end as `relay.serve.end:<expired|removed>`: expired when its
 * lifetime ran out, removed when the server dropped it (a failed reservation reply). Returns 1 when
 * patched, 0 when not.
 */
export function patchServerReservations (tracer: Tracer, joinKey: JoinKeyFn, cls: unknown): number {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined || proto === null) return 0
  const d = Object.getOwnPropertyDescriptor(proto, 'reserve')
  const dr = Object.getOwnPropertyDescriptor(proto, 'removeReservation')
  if (d === undefined || typeof d.value !== 'function' || isPatched(d.value) || (d.writable !== true && d.configurable !== true)) return 0
  const original = d.value as (...a: unknown[]) => unknown
  const wordId = nameCache(tracer, 'relay.serve.reserve', SERVE_CAT)
  const endId = nameCache(tracer, 'relay.serve.end', SERVE_CAT)
  const mark = (id: number, peer: unknown): void => {
    try {
      const root = tracer.startRoot('bg', tracer.label, id)
      const pid = idString(peer)
      if (pid !== undefined) keyPeer(tracer, joinKey, root, pid, true)
      tracer.endSpan(root)
    } catch {
      // a record that cannot be written never changes the answer
    }
  }
  // the reservations this patch has seen granted, so an expiry is recorded once per slot
  const seen = new WeakSet<object>()
  const patched = function (this: unknown, ...args: unknown[]) {
    let had = false
    try {
      had = (this as { reservations?: { get?: (p: unknown) => unknown } }).reservations?.get?.call((this as { reservations: unknown }).reservations, args[0]) != null
    } catch {
      // read as new
    }
    const r = Reflect.apply(original, this, args) as { status?: unknown } | undefined
    try {
      const ok = r?.status === 'OK' || r?.status === 100
      mark(wordId(ok ? (had ? 'renew' : 'new') : 'refused'), args[0])
      if (ok) {
        const res = (this as { reservations?: { get?: (p: unknown) => unknown } }).reservations?.get?.call((this as { reservations: unknown }).reservations, args[0]) as { signal?: { addEventListener?: unknown } } | undefined
        const sig = res?.signal
        if (res != null && !seen.has(res) && typeof sig?.addEventListener === 'function') {
          seen.add(res)
          const peer = args[0]
          sig.addEventListener.call(sig, 'abort', () => mark(endId('expired'), peer), { once: true })
        }
      }
    } catch {
      // the answer goes back unchanged
    }
    return r
  }
  ;(patched as { __vtprof?: boolean }).__vtprof = true
  try {
    Object.defineProperty(proto, 'reserve', { ...d, value: patched })
  } catch {
    return 0
  }
  if (dr !== undefined && typeof dr.value === 'function' && !isPatched(dr.value) && (dr.writable === true || dr.configurable === true)) {
    const remove = dr.value as (...a: unknown[]) => unknown
    const removed = function (this: unknown, ...args: unknown[]) {
      let had = false
      try {
        had = (this as { reservations?: { get?: (p: unknown) => unknown } }).reservations?.get?.call((this as { reservations: unknown }).reservations, args[0]) != null
      } catch {
        // not recorded
      }
      const v = Reflect.apply(remove, this, args)
      if (had) mark(endId('removed'), args[0])
      return v
    }
    ;(removed as { __vtprof?: boolean }).__vtprof = true
    try {
      Object.defineProperty(proto, 'removeReservation', { ...dr, value: removed })
    } catch {
      // reserve stays patched
    }
  }
  return 1
}

/** The status a relay server writes when it turns a reservation away before its store sees it. */
const SERVE_DENIED_STATUS = 'PERMISSION_DENIED'

/**
 * Records each reservation this node turns away as a relay server BEFORE its reservation store sees the
 * request, which {@link patchServerReservations} cannot: circuit-relay-v2's `CircuitRelayServer.handleReserve`
 * answers PERMISSION_DENIED when the connection gater's `denyInboundRelayReservation` says no (cadre-core's
 * admission, where the stranger cap `--relay-unauthorized-slots` is enforced) or when the request came over a
 * relayed connection, and returns without calling `ReservationStore.reserve`. Recorded as an instant
 * `relay.serve.reserve:denied` root (`denied-relayed` for the relayed-connection case), keyed by the client.
 *
 * The outcome is read from the one status message the handler writes back: the call gets its stream
 * argument behind a proxy whose `pb(...).write` notes that message's status and then writes it unchanged.
 * Every other status is left to the store patch (OK as new/renew, a full store as refused), so nothing is
 * counted twice. Returns 1 when patched, 0 when not.
 */
export function patchServerReserveGate (tracer: Tracer, joinKey: JoinKeyFn, cls: unknown): number {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined || proto === null) return 0
  const d = Object.getOwnPropertyDescriptor(proto, 'handleReserve')
  if (d === undefined || typeof d.value !== 'function' || isPatched(d.value) || (d.writable !== true && d.configurable !== true)) return 0
  const original = d.value as (...a: unknown[]) => unknown
  const wordId = nameCache(tracer, 'relay.serve.reserve', SERVE_CAT)
  const patched = function (this: unknown, ...args: unknown[]) {
    let call = args
    try {
      const a = args[0] as { stream?: unknown, connection?: { remotePeer?: unknown, remoteAddr?: unknown } } | undefined
      const stream = a?.stream
      if (a !== null && typeof a === 'object' && stream !== null && typeof stream === 'object' && typeof (stream as { pb?: unknown }).pb === 'function') {
        const peer = a.connection?.remotePeer
        let relayed = false
        try {
          relayed = String(a.connection?.remoteAddr).includes('/p2p-circuit')
        } catch {
          // read as direct
        }
        let seen = false
        const observe = (msg: unknown): void => {
          if (seen) return
          seen = true
          try {
            if ((msg as { status?: unknown } | null)?.status !== SERVE_DENIED_STATUS) return
            const root = tracer.startRoot('bg', tracer.label, wordId(relayed ? 'denied-relayed' : 'denied'))
            const pid = idString(peer)
            if (pid !== undefined) keyPeer(tracer, joinKey, root, pid, true)
            tracer.endSpan(root)
          } catch {
            // a record that cannot be written never changes the answer
          }
        }
        call = [{ ...a, stream: forwarding(stream as object, 'pb', (pb) => function (...x: unknown[]) {
          const h = Reflect.apply(pb, stream, x)
          if (h === null || typeof h !== 'object') return h
          return forwarding(h as object, 'write', (write) => function (...w: unknown[]) {
            observe(w[0])
            return Reflect.apply(write, h, w)
          })
        }) }, ...args.slice(1)]
      }
    } catch {
      call = args
    }
    return Reflect.apply(original, this, call)
  }
  ;(patched as { __vtprof?: boolean }).__vtprof = true
  try {
    Object.defineProperty(proto, 'handleReserve', { ...d, value: patched })
    return 1
  } catch {
    return 0
  }
}

/**
 * A proxy of `target` whose method `name` is replaced by `wrap(original)`; every other member reads through
 * to the target, a method bound to it (so private state still resolves). A member the target holds as a
 * fixed (non-configurable, non-writable) value is passed through as it is.
 */
function forwarding (target: object, name: string, wrap: (fn: (...a: unknown[]) => unknown) => (...a: unknown[]) => unknown): object {
  return new Proxy(target, {
    get (t, p) {
      const v = Reflect.get(t, p, t) as unknown
      if (typeof v !== 'function') return v
      const own = Object.getOwnPropertyDescriptor(t, p)
      if (own !== undefined && own.configurable === false && own.writable === false) return v
      if (p === name) return wrap(v as (...a: unknown[]) => unknown)
      return (v as (...a: unknown[]) => unknown).bind(t)
    }
  })
}

/**
 * Times each circuit this node is asked to open as a relay server (circuit-relay-v2 `CircuitRelayServer`
 * `handleConnect`, keyed by the asking peer then the target it asked for, read from the request's peer id
 * bytes; the target is left out when the asker could not be keyed or the bytes are not a peer id) as
 * `relay.serve.connect:<outcome>`: `ok` when the
 * target accepted (its `stopHop` gave a stream), `stop-failed` when it did not, `refused` when the server
 * answered without asking the target (no reservation, denied, malformed), `threw` on an error. The time is
 * the circuit's setup only: the relayed bytes and how long the circuit stays open are not measured.
 * Returns 1 when patched, 0 when not.
 */
export function patchServerConnect (tracer: Tracer, joinKey: JoinKeyFn, cls: unknown): number {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined || proto === null) return 0
  const d = Object.getOwnPropertyDescriptor(proto, 'handleConnect')
  const ds = Object.getOwnPropertyDescriptor(proto, 'stopHop')
  if (d === undefined || typeof d.value !== 'function' || isPatched(d.value) || (d.writable !== true && d.configurable !== true)) return 0
  if (ds === undefined || typeof ds.value !== 'function' || isPatched(ds.value) || (ds.writable !== true && ds.configurable !== true)) return 0
  const original = d.value as (...a: unknown[]) => unknown
  const stopOriginal = ds.value as (...a: unknown[]) => unknown
  const pendingId = tracer.nameId('relay.serve.connect', SERVE_CAT)
  const wordId = nameCache(tracer, 'relay.serve.connect', SERVE_CAT)
  // the open connect span each stopHop runs under, and what the target answered
  const stopped = new WeakMap<Span, boolean>()
  const patched = function (this: unknown, ...args: unknown[]) {
    let span: Span | undefined
    const settle = (word: string): void => {
      if (span !== undefined && span.end < 0) span.nameId = wordId(word)
    }
    const inner = function (this: unknown) {
      const r = Reflect.apply(original, this, args)
      if (span === undefined || r === null || typeof r !== 'object' || typeof (r as { then?: unknown }).then !== 'function') return r
      return (r as Promise<unknown>).then((v) => {
        const s = span as Span
        settle(stopped.has(s) ? (stopped.get(s) === true ? 'ok' : 'stop-failed') : 'refused')
        return v
      }, (e: unknown) => {
        settle('threw')
        throw e
      })
    }
    return tracer.span(pendingId, inner, this, args, (s) => {
      span = s
      // the asking peer first (the report counts clients by the first key), then the target it asked for
      // (only after a keyed asker, so a target is never read as the asker)
      let a: { connection?: { remotePeer?: unknown }, request?: { peer?: { id?: unknown } } } | undefined
      let asker = false
      try {
        a = args[0] as typeof a
        const from = idString(a?.connection?.remotePeer)
        if (from !== undefined) asker = keyPeer(tracer, joinKey, s, from, true)
      } catch {
        // unkeyed
      }
      if (!asker) return
      try {
        const to = peerIdFromMultihashBytes(a?.request?.peer?.id)
        if (to !== undefined) keyPeer(tracer, joinKey, s, to, true)
      } catch {
        // target not recorded
      }
    })
  }
  const stopPatched = function (this: unknown, ...args: unknown[]) {
    const s = tracer.current()
    const r = Reflect.apply(stopOriginal, this, args)
    if (s === undefined || r === null || typeof r !== 'object' || typeof (r as { then?: unknown }).then !== 'function') return r
    return (r as Promise<unknown>).then((v) => {
      try {
        stopped.set(s, v != null)
      } catch {
        // not recorded
      }
      return v
    }, (e: unknown) => {
      try {
        stopped.set(s, false)
      } catch {
        // not recorded
      }
      throw e
    })
  }
  ;(patched as { __vtprof?: boolean }).__vtprof = true
  ;(stopPatched as { __vtprof?: boolean }).__vtprof = true
  try {
    Object.defineProperty(proto, 'stopHop', { ...ds, value: stopPatched })
    Object.defineProperty(proto, 'handleConnect', { ...d, value: patched })
    return 1
  } catch {
    return 0
  }
}

// ---- relay homecoming and fallback (workflows common/relay-homecoming.ts, through its profiler hook) ----

/** What the homecoming loop's port offers (a structural copy, so this module imports nothing from common/). */
export interface HomecomingPortLike {
  settled (): boolean
  heldRelays (): string[]
  reserve (addrs: string[]): Promise<boolean>
  release (addr: string): Promise<void>
  probe (addr: string): Promise<boolean>
}

export interface HomecomingProfile<P extends HomecomingPortLike> {
  port: P
  /** Runs one tick of the loop; a tick that acted (moved, failover, stayed after trying) is recorded. */
  tick<T extends { kind: string }> (run: () => Promise<T>): Promise<T>
}

function keyAddr (tracer: Tracer, joinKey: JoinKeyFn, span: Span, addr: unknown): void {
  const s = idString(addr)
  if (s === undefined) return
  const m = P2P_RE.exec(s)
  keyPeer(tracer, joinKey, span, m?.[1] ?? s, m !== null)
}

/**
 * Wraps the homecoming loop's port so its probes, releases and reservations are timed, and its acting ticks
 * recorded. Every record is a background root:
 * - `relay.home.start:<k>` once, keyed by the whole relay order: the loop runs in this process, using the top k;
 * - `relay.home.probe:<yes|no>`, `relay.home.release`, `relay.home.reserve:<ok|no|threw>`, keyed by the relays
 *   asked (one relay: the move or fallback ask; several: the list handed back to cadre-core);
 * - `relay.home:<moved|failover|stayed>` from the tick's start to its end, keyed by the relay it moved to.
 * An idle tick (nothing to do) records nothing. The port's answers pass through unchanged; a record that
 * cannot be written changes nothing.
 */
export function wrapHomecomingPort<P extends HomecomingPortLike> (tracer: Tracer, joinKey: JoinKeyFn, port: P, relays: readonly unknown[], fanout?: unknown): HomecomingProfile<P> {
  const k = typeof fanout === 'number' && Number.isInteger(fanout) && fanout >= 1 && fanout <= 64 ? fanout : undefined
  try {
    const root = tracer.startRoot('bg', tracer.label, tracer.nameId(k === undefined ? 'relay.home.start' : `relay.home.start:${k}`, RELAY_CAT))
    for (const a of relays) keyAddr(tracer, joinKey, root, a)
    tracer.endSpan(root)
  } catch {
    // not recorded
  }
  const probeIds = nameCache(tracer, 'relay.home.probe', RELAY_CAT)
  const reserveIds = nameCache(tracer, 'relay.home.reserve', RELAY_CAT)
  const tickIds = nameCache(tracer, 'relay.home', RELAY_CAT)
  const probePending = tracer.nameId('relay.home.probe', RELAY_CAT)
  const reservePending = tracer.nameId('relay.home.reserve', RELAY_CAT)
  const releaseId = tracer.nameId('relay.home.release', RELAY_CAT)
  const timed = <T>(pending: number, call: () => Promise<T>, word: ((v: T) => string) | undefined, failWord: string, keys: readonly unknown[], words?: (w: string) => number): Promise<T> => {
    let span: Span | undefined
    try {
      span = tracer.startRoot('bg', tracer.label, pending)
      for (const a of keys) keyAddr(tracer, joinKey, span, a)
    } catch {
      span = undefined
    }
    const end = (w: string | undefined): void => {
      try {
        if (span === undefined || span.end >= 0) return
        if (w !== undefined && words !== undefined) span.nameId = words(w)
        tracer.endSpan(span)
      } catch {
        // not recorded
      }
    }
    let p: Promise<T>
    try {
      p = call()
    } catch (e) {
      end(failWord)
      throw e
    }
    return Promise.resolve(p).then((v) => {
      end(word?.(v))
      return v
    }, (e: unknown) => {
      end(failWord)
      throw e
    })
  }
  const wrapped = Object.create(port) as P
  Object.assign(wrapped, {
    settled: () => port.settled(),
    heldRelays: () => port.heldRelays(),
    probe: (addr: string) => timed(probePending, () => port.probe(addr), (v) => (v ? 'yes' : 'no'), 'no', [addr], probeIds),
    release: (addr: string) => timed(releaseId, () => port.release(addr), undefined, 'threw', [addr]),
    reserve: (addrs: string[]) => timed(reservePending, () => port.reserve(addrs), (v) => (v ? 'ok' : 'no'), 'threw', Array.isArray(addrs) ? addrs : [], reserveIds)
  })
  return {
    port: wrapped,
    tick<T extends { kind: string }> (run: () => Promise<T>): Promise<T> {
      let t0 = 0
      try {
        t0 = tracer.nowUs()
      } catch {
        // timed from 0: still recorded
      }
      const p = run()
      p.then((o) => {
        try {
          const kind = o?.kind
          if (kind !== 'moved' && kind !== 'failover' && kind !== 'stayed') return
          if (kind === 'stayed' && !((o as { tried?: unknown[] }).tried?.length)) return
          const root = tracer.startRoot('bg', tracer.label, tickIds(kind))
          ;(root as { t0: number }).t0 = t0
          const to = (o as { to?: unknown }).to
          if (typeof to === 'number' && relays[to] !== undefined) keyAddr(tracer, joinKey, root, relays[to])
          tracer.endSpan(root)
        } catch {
          // not recorded
        }
      }, () => {})
      return p
    }
  }
}
