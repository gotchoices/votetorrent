/**
 * cadre-node-options.ts — the ONE CadreNode option set of both apps and the vt CLI.
 *
 * `buildCadreNodeOptions` returns the full option object both CadreNodeProviders used to build inline
 * (and the lean rig mirrored twice more, already drifting). It carries every posture constant the project
 * decided on, and it REFUSES the unsafe role combinations: a voter must declare the edge-reader protocol
 * and a relay-only invite address source, and an authority may carry neither, so no voter daemon can
 * become an approver by omission and no authority can declare itself a non-approving reader.
 *
 * Contract with the caller (an app provider or a CLI role node):
 * - The caller creates the edge-reader refusal ONCE per boot and calls this builder on EVERY node
 *   construction, so a control-store recovery rebuild gets fresh transports and the same refusal, stores
 *   and storage provider (cadre-core keeps an injected store across stop and start; the provider tests
 *   pin that the rebuild sees the same objects).
 * - Nothing in this file reads an address, a key or a party id from anywhere but its input: no
 *   environment, no config file, no default party id. Every library value (the transport factories, the
 *   storage provider, the refusal, the schema setup function, the noise crypto) arrives through the input,
 *   so the app jest doubles and the CLI's real imports both govern what the node receives.
 * - `requireSignedSchemas: false` is a recorded project decision (see the comment at the key), not a
 *   test posture.
 * - The builder is synchronous and pure apart from calling the transport factories once each per call (two, or
 *   three with a relay server and a `wsListener`).
 *   Callers pass the result to their own `new CadreNode(...)` with a single cast at that site.
 */
import { orderRelaysForClient, relayKey } from './relay-order.js'
import { dialOnlyTransport } from './dial-only-transport.js'

/** Strand-address re-ask interval (ms); see the `controlCohort` key below. */
export const STRAND_ADDR_REFRESH_MS = 30_000

/**
 * relayOnlyAddrs — the addresses this phone publishes to its cadre (spike 100, F2 decision).
 *
 * A voter is a member of the authority's cadre, and every member's control database replicates
 * every member's `CadrePeer` row, address included. So whatever this phone publishes, every other
 * voter's phone stores. The decision recorded for spike 100: phones publish ONLY relay-circuit
 * addresses (`…/p2p-circuit/p2p/<self>`), which name the authority's relay, never the phone's own
 * IP. Wired as cadre-core's `network.inviteAddressResolver`, which feeds both the redemption
 * request and the self-record refresh (`resolveInviteAddresses` → `collectSelfAddrs`). An empty
 * list is a valid answer: a phone dials out; nobody needs to dial it.
 *
 * Still visible to every member (recorded limits, not fixed here): this phone's peer id, and one
 * `CadrePeer` row per voter on every phone.
 */
export function relayOnlyAddrs(addrs: readonly string[]): string[] {
  return addrs.filter(addr => typeof addr === 'string' && addr.includes('/p2p-circuit'))
}

/**
 * withoutRelayedHintsToRelays — the join hints minus every circuit address that reaches one of this node's
 * own relays THROUGH another relay (T4 F-S4-3).
 *
 * A relay that is also a member (a `--relay-server` vt daemon, later a relaying phone) appears in a join's
 * hints as `<other relay>/p2p-circuit/p2p/<relay>`. cadre-core's bootstrap dial groups every address by its
 * trailing peer id and dials the peer by id, so that relayed hint races the relay's own direct address, and
 * when it wins, the relay drive's own direct dial joins the same libp2p dial job and gets the relayed
 * connection. libp2p refuses a reservation over a relayed connection, so the node never reserves on that
 * relay. A relay reached through another relay can never be this node's relay, and its direct address is
 * already in the list, so the hint only does harm. Every other hint is kept, in order.
 */
export function withoutRelayedHintsToRelays(relays: readonly string[], hints: readonly string[]): string[] {
  const relayIds = new Set(relays.map(relayKey))
  return hints.filter(hint => !(hint.includes('/p2p-circuit') && relayIds.has(relayKey(hint))))
}

export type CadreNodeRole = 'authority' | 'voter'

/** The object vote-engine's `createEdgeReaderRefusal()` returns. Create it ONCE per boot. */
export interface EdgeReaderRefusalPair {
  hook(strandId: string): unknown
  control: unknown
}

/** The libp2p transport factories, passed in so the caller's own imports (or jest doubles) are used. */
export interface CadreNodeTransportFactories {
  webSockets(): unknown
  circuitRelayTransport(init: { reservationConcurrency: number }): unknown
  /**
   * A listen-only WebSocket transport (`socketWebSocketListener`), for a platform whose stock WebSocket transport
   * cannot listen: a phone, where `@libp2p/websockets` bundles its browser listener. Used only with
   * `relayServer`; then the stock transport is wrapped dial-only (libp2p asks every transport whose filter
   * accepts a listen address to listen on it, and the browser listener throws) and this one listens. A Node
   * caller (vt) leaves it out: its stock transport listens. Without `relayServer` it is never called.
   */
  wsListener?(): unknown
}

export interface CadreNodeOptionsInput {
  role: CadreNodeRole
  /** Non-empty. Both apps keep their own party constant; the CLI passes its configured one. */
  partyId: string
  privateKey: unknown
  /** Bare relay multiaddrs (cadre-core appends the circuit suffix itself); blank entries are dropped. */
  relay: readonly string[]
  /** Extra bootstrap peers such as a join code's dial hints. Bootstrap peers only, never relay targets. */
  bootstrap: readonly string[]
  storage: { open(scopeId: string): Promise<unknown> }
  transports: CadreNodeTransportFactories
  /** `protocol` is REQUIRED for a voter and FORBIDDEN for an authority. */
  edgeReader: { refusal: EdgeReaderRefusalPair; protocol?: string }
  strandDatabaseSetup(db: unknown): unknown
  /** Each store is spread into the options only when defined. */
  stores?: { strandNetworkState?: unknown; trustedOwners?: unknown; bootstrapPeers?: unknown }
  /** REQUIRED for a voter (the relay-only invite address source, read at call time); FORBIDDEN for an authority. */
  ownAddrs?: () => readonly string[]
  noiseCrypto?: unknown
  /** Default: a gater whose `denyDialMultiaddr` resolves false. */
  connectionGater?: Record<string, unknown>
  /** Default `'device'`. A voter is only ever `'device'`. */
  nodeClass?: 'device' | 'server'
  /**
   * How quickly a silent peer is declared dead (libp2p's connection monitor). Omitted: cadre-core's
   * default (ping every 35 s, 30 s deadline), under which a member whose app was suspended holds the
   * next write for 42–62 s before the cohort shrinks to the members still online (measured with
   * `vt run stalls`, 2026-11-29). A shorter bound drops a silent member sooner, but too short a
   * deadline also drops a member that is only busy; set it from measurement.
   */
  connectionMonitor?: CadreConnectionMonitor
  /**
   * Voter only, development builds only: this phone founds and hosts a network itself (the Voter's
   * dev seed). Such a node still carries the refusal pair but does NOT declare itself an edge reader,
   * because an edge reader withdraws its strand storage services and is never in a write cohort, so
   * its own strand would have no machine to answer for it once any peer is connected (measured: with
   * a relay connected the dev-seed strand never built, "no machine that can answer for this strand").
   * A real voter never hosts a network, so production nodes never set this.
   */
  hostsOwnNetwork?: boolean
  /**
   * Off when absent: the node relays for nobody and binds no direct address, exactly as before (T4 step 2).
   * Present: this node is a circuit-relay SERVER on the `listen` WebSocket address(es). See {@link CadreRelayServerInput}.
   */
  relayServer?: CadreRelayServerInput
  /** How many of the node's relays it uses, first in its own rendezvous order. Default {@link RELAY_FANOUT}. */
  relayFanout?: number
}

/**
 * How many relays a node uses: the first k of its rendezvous (HRW) order (T4 step 4e). The node dials, uses as
 * bootstrap peers and (for strand nodes) reserves on these k only, so a relay carries about k/N of the clients
 * instead of all of them. The control node still holds one reservation, on the first of the k that answers;
 * the second is its fallback. sereus-chat and taleus give cadre a short list the user picked and no relay as a
 * bootstrap peer at all; k = 2 keeps one fallback without dialing every relay. A node does not reach for the
 * relays past k when both of its k are down (recorded as open in .planning).
 */
export const RELAY_FANOUT = 2

/** The most relay slots one node may grant ({@link CadreRelayServerInput.slots}). */
export const RELAY_SERVER_MAX_SLOTS = 32

/**
 * How long a reservation on a relay server built here lasts: 10 min. circuit-relay-v2 frees a reservation
 * only when its lifetime ends, NOT when the client's connection closes (T4 step 4e: at cadre-core's 2 h
 * default, 3 dead clients kept their slots for the whole 300 s test; at 60 s they were freed after 57 s
 * and the live client kept its slot). A live client renews at its lifetime minus 5 min, so 10 min leaves
 * a dead client's slot held for at most 10 min. Applies to vt `--relay-server` and the phone relay alike.
 */
export const RELAY_SERVER_RESERVATION_TTL_MS = 600_000

/** cadre-core's (patched) `'device'` connection default, the base a relaying device adds its slots to. */
export const DEVICE_DEFAULT_MAX_CONNECTIONS = 32

/**
 * A node that relays for others (T4: a Mac vt daemon on the LAN). Only a DIRECTLY dialable node can relay:
 * circuit-relay-v2 refuses a reservation made over a relayed connection and hands out only non-circuit
 * addresses, so the operator names the address with `listen` (and states reachability: nothing here checks it).
 *
 * Mapped to cadre-core's network block:
 * - `listen` -> `listenAddrs`: the control node binds each entry as given; cadre-core rewrites each strand node's
 *   copy to port 0, so every strand node of this machine becomes directly dialable too (and relays too).
 * - `announce` -> `appendAnnounceAddrs`, NOT `announceAddrs`: a non-empty `announceAddrs` REPLACES the advertised
 *   set, dropping the circuit address this node's own relay reservation earns. Control node only (cadre-core).
 * - `enableRelay: true`, `relayServerInit.reservations.maxReservations = slots` and `reservationTtl =
 *   RELAY_SERVER_RESERVATION_TTL_MS` (merged over cadre-core's party relay defaults, so the 128 KiB / 2 min
 *   libp2p limit stays OFF: db sync needs it off).
 * - `unauthorizedRelayReservationCap = unauthorizedSlots`: members-first, CONTROL node only. A strand node's relay
 *   server has no admission budget: any peer that reaches it is bounded only by `slots` (accepted risk, T4-PLAN).
 * - `connectionLimits.maxConnections`: `maxConnections` when given, else the class base plus 2 per slot (a slot
 *   holder and the peer dialling it through this node each hold a connection here). A `'server'` keeps its 256
 *   unless `maxConnections` is given.
 *
 * Privacy: a relaying node publishes its direct address in its own record. That is the F2 relaxation for the
 * relaying window only; a voter's invite resolver still publishes relay-circuit addresses alone.
 */
export interface CadreRelayServerInput {
  /** One or more `/ip4|ip6/<host>/tcp/<port>/ws` entries. No `/p2p-circuit`, no other transport. */
  listen: readonly string[]
  /** Extra addresses to ADVERTISE (e.g. the LAN address in front of a 0.0.0.0 bind). No `/p2p-circuit`. */
  announce?: readonly string[]
  /** Reservations granted at once, 1..RELAY_SERVER_MAX_SLOTS. */
  slots: number
  /** Of those, the most for peers the CONTROL node cannot place as members, 0..slots. */
  unauthorizedSlots: number
  /** Overrides the derived connection cap; a whole number >= 1. */
  maxConnections?: number
}

/** libp2p's connection-monitor settings, as cadre-core's `network.connectionMonitor` takes them. */
export interface CadreConnectionMonitor {
  /** Ms between pings; must exceed `pingTimeout.maxTimeout`. */
  pingInterval: number
  pingTimeout: { minTimeout: number; maxTimeout: number }
}

/** The network block of the option set (a named type so the gate markers appear once, in the literal). */
export interface VoteTorrentCadreNodeNetworkOptions {
  controlCohort: { strandAddrRefreshMs: number }
  inviteAddressResolver?: () => Promise<string[]>
  transports: unknown[]
  relayAddrs: string[]
  requireRelay: false
  connectionGater: Record<string, unknown>
  noiseCrypto?: unknown
  connectionMonitor?: CadreConnectionMonitor
  /** Set for an authority on a `'device'` (see {@link AUTHORITY_DEVICE_CONNECTION_LIMITS}) and for a relay server. */
  connectionLimits?: { maxConnections: number }
  /** The next five are set only for a relay server ({@link CadreRelayServerInput}). */
  listenAddrs?: string[]
  appendAnnounceAddrs?: string[]
  enableRelay?: true
  relayServerInit?: { reservations: { maxReservations: number, reservationTtl: number } }
  unauthorizedRelayReservationCap?: number
}

/**
 * The connection count an authority on a phone gets. The other two defaults live in the patched
 * cadre-core (`DEFAULT_CONNECTION_LIMITS`, VoteTorrent's cadre-core patch for sereus#83): a
 * `'server'` node (always on) gets 256 plus a wider inbound rate, a `'device'` gets 32. A voter
 * keeps that 32: it is an edge reader, out of every write cohort, and reaches only the cohorts it
 * reads from plus its relays. An authority phone serves: it is often the founder, it answers
 * redemptions and admissions, and every member reads the control database from it, so it gets 64
 * (measured on a 22-member network: every late join failed at 16, all joined at 64 with nodes
 * peaking at 32-38 connections).
 */
export const AUTHORITY_DEVICE_CONNECTION_LIMITS: Readonly<{ maxConnections: number }> = Object.freeze({ maxConnections: 64 })

/** Structural shape of what `buildCadreNodeOptions` returns (the caller casts it to cadre-core's config). */
export interface VoteTorrentCadreNodeOptions {
  privateKey: unknown
  controlNetwork: { partyId: string; bootstrapNodes: string[] }
  strandNetworkState?: { store: unknown }
  trustedOwners?: { store: unknown }
  bootstrapPeers?: { store: unknown }
  nodeClass: 'device' | 'server'
  requireSignedSchemas: false
  strandFilter: { mode: 'all' }
  storage: { open(scopeId: string): Promise<unknown> }
  network: VoteTorrentCadreNodeNetworkOptions
  hibernation: { readonly enabled: false }
  strandReactivity: { enabled: true }
  strandCohortRefusal(strandId: string): unknown
  strandDatabaseSetup(db: unknown): unknown
  controlCohortRefusal: unknown
  edgeReaderProtocol?: string
}

export type CadreNodeOptionsErrorCode =
  | 'party-id-missing'
  | 'node-class-invalid'
  | 'storage-provider-missing'
  | 'transport-factory-missing'
  | 'edge-reader-refusal-missing'
  | 'edge-reader-protocol-missing'
  | 'edge-reader-protocol-forbidden'
  | 'invite-address-source-missing'
  | 'invite-address-source-forbidden'
  | 'hosts-own-network-forbidden'
  | 'strand-database-setup-missing'
  | 'create-node-missing'
  | 'destroy-scope-missing'
  | 'control-scope-missing'
  | 'relay-server-listen-invalid'
  | 'relay-server-announce-invalid'
  | 'relay-server-slots-invalid'
  | 'relay-server-unauthorized-slots-invalid'
  | 'relay-server-max-connections-invalid'
  | 'relay-fanout-invalid'

/** Closed text per code. No message ever echoes an input value (an address, a key, a party id). */
const CODE_MESSAGES: Readonly<Record<CadreNodeOptionsErrorCode, string>> = {
  'party-id-missing': 'cadre node options need a non-empty party id',
  'node-class-invalid': "cadre node options need nodeClass 'device' or 'server' (a voter is only 'device')",
  'storage-provider-missing': 'cadre node options need a storage provider function',
  'transport-factory-missing': 'cadre node options need the webSockets and circuitRelayTransport factories',
  'edge-reader-refusal-missing': 'cadre node options need the edge-reader refusal pair (hook and control)',
  'edge-reader-protocol-missing': 'a voter node must declare the edge-reader protocol',
  'edge-reader-protocol-forbidden': 'an authority node must not declare the edge-reader protocol',
  'invite-address-source-missing': 'a voter node must supply its own-address source for the relay-only invite addresses',
  'invite-address-source-forbidden': 'an authority node must not supply an invite address source',
  'hosts-own-network-forbidden': 'only a voter node can be marked as hosting its own network',
  'strand-database-setup-missing': 'cadre node options need the strand database setup function',
  'create-node-missing': 'cadre node boot needs a createNode function',
  'destroy-scope-missing': 'cadre node boot needs a destroyScope function',
  'control-scope-missing': 'cadre node boot needs a controlStorageScope function',
  'relay-fanout-invalid': 'the relay fanout must be a whole number of 1 or more',
  'relay-server-listen-invalid': 'a relay server needs one or more /ip4|ip6/<host>/tcp/<port>/ws listen addresses and no /p2p-circuit entry',
  'relay-server-announce-invalid': 'a relay server announce entry must be a multiaddr and not a /p2p-circuit address',
  'relay-server-slots-invalid': `a relay server needs a whole number of slots from 1 to ${RELAY_SERVER_MAX_SLOTS}`,
  'relay-server-unauthorized-slots-invalid': 'a relay server needs a whole number of unauthorized slots from 0 to its slot count',
  'relay-server-max-connections-invalid': 'a relay server connection cap must be a whole number of at least 1',
}

export class CadreNodeOptionsError extends Error {
  readonly code: CadreNodeOptionsErrorCode
  constructor(code: CadreNodeOptionsErrorCode) {
    super(CODE_MESSAGES[code])
    this.name = 'CadreNodeOptionsError'
    this.code = code
  }
}

/** Structural check on `name`, so a copy from another module graph is still recognised. */
export function isCadreNodeOptionsError(e: unknown): e is CadreNodeOptionsError {
  return typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'CadreNodeOptionsError'
}

const isFunction = (v: unknown): v is (...args: unknown[]) => unknown => typeof v === 'function'

/** A plain WebSocket listen entry: the only listen transport the apps and vt ship. */
const WS_LISTEN = /^\/(ip4|ip6)\/[^/\s]+\/tcp\/\d{1,5}\/ws$/

/** The network-block keys a relay server adds, validated; nothing echoes an input value. */
function relayServerNetwork(
  rs: CadreRelayServerInput,
  baseMaxConnections: number | undefined,
): Pick<
  VoteTorrentCadreNodeNetworkOptions,
  'listenAddrs' | 'appendAnnounceAddrs' | 'enableRelay' | 'relayServerInit' | 'unauthorizedRelayReservationCap' | 'connectionLimits'
> {
  const listen = Array.isArray(rs.listen) ? [...rs.listen] : []
  if (listen.length === 0) throw new CadreNodeOptionsError('relay-server-listen-invalid')
  for (const a of listen) {
    if (typeof a !== 'string' || a.includes('/p2p-circuit') || !WS_LISTEN.test(a)) throw new CadreNodeOptionsError('relay-server-listen-invalid')
    const port = Number(a.split('/tcp/')[1]!.split('/')[0])
    if (port > 65535) throw new CadreNodeOptionsError('relay-server-listen-invalid')
  }
  const announce = rs.announce === undefined ? [] : Array.isArray(rs.announce) ? [...rs.announce] : null
  if (announce === null) throw new CadreNodeOptionsError('relay-server-announce-invalid')
  for (const a of announce) {
    if (typeof a !== 'string' || !a.startsWith('/') || /\s/.test(a) || a.includes('/p2p-circuit')) throw new CadreNodeOptionsError('relay-server-announce-invalid')
  }
  const { slots, unauthorizedSlots, maxConnections } = rs
  if (!Number.isInteger(slots) || slots < 1 || slots > RELAY_SERVER_MAX_SLOTS) throw new CadreNodeOptionsError('relay-server-slots-invalid')
  if (!Number.isInteger(unauthorizedSlots) || unauthorizedSlots < 0 || unauthorizedSlots > slots) {
    throw new CadreNodeOptionsError('relay-server-unauthorized-slots-invalid')
  }
  if (maxConnections !== undefined && (!Number.isInteger(maxConnections) || maxConnections < 1)) {
    throw new CadreNodeOptionsError('relay-server-max-connections-invalid')
  }
  const cap = maxConnections ?? (baseMaxConnections === undefined ? undefined : baseMaxConnections + 2 * slots)
  return {
    listenAddrs: listen,
    ...(announce.length > 0 ? { appendAnnounceAddrs: announce } : {}),
    enableRelay: true,
    relayServerInit: { reservations: { maxReservations: slots, reservationTtl: RELAY_SERVER_RESERVATION_TTL_MS } },
    unauthorizedRelayReservationCap: unauthorizedSlots,
    ...(cap !== undefined ? { connectionLimits: { maxConnections: cap } } : {}),
  }
}

/**
 * The node's whole relay pool in its own rendezvous order, blank entries dropped: the list
 * buildCadreNodeOptions takes its first RELAY_FANOUT relays from. Relay homecoming gets this whole list, so a
 * node whose top relays are all down can fall back to the ones past them.
 */
export function clientRelayPool(privateKey: unknown, relays: readonly unknown[]): string[] {
  return orderRelaysForClient(privateKey, relays.filter((addr): addr is string => typeof addr === 'string' && addr.trim() !== ''))
}

export function buildCadreNodeOptions(input: CadreNodeOptionsInput): VoteTorrentCadreNodeOptions {
  const { role, partyId, privateKey, edgeReader, strandDatabaseSetup, stores, ownAddrs, noiseCrypto } = input
  if (typeof partyId !== 'string' || partyId.trim() === '') throw new CadreNodeOptionsError('party-id-missing')
  const nodeClass = input.nodeClass ?? 'device'
  if (nodeClass !== 'device' && nodeClass !== 'server') throw new CadreNodeOptionsError('node-class-invalid')
  if (role === 'voter' && nodeClass !== 'device') throw new CadreNodeOptionsError('node-class-invalid')
  const open = input.storage?.open
  if (!isFunction(open)) throw new CadreNodeOptionsError('storage-provider-missing')
  const { webSockets, circuitRelayTransport, wsListener } = input.transports ?? ({} as Partial<CadreNodeTransportFactories>)
  if (!isFunction(webSockets) || !isFunction(circuitRelayTransport)) throw new CadreNodeOptionsError('transport-factory-missing')
  if (wsListener !== undefined && !isFunction(wsListener)) throw new CadreNodeOptionsError('transport-factory-missing')
  const refusal = edgeReader?.refusal
  if (!refusal || !isFunction(refusal.hook) || typeof refusal.control !== 'object' || refusal.control === null) {
    throw new CadreNodeOptionsError('edge-reader-refusal-missing')
  }
  if (!isFunction(strandDatabaseSetup)) throw new CadreNodeOptionsError('strand-database-setup-missing')
  const protocol = edgeReader.protocol
  if (role === 'voter') {
    if (typeof protocol !== 'string' || protocol === '') throw new CadreNodeOptionsError('edge-reader-protocol-missing')
    if (!isFunction(ownAddrs)) throw new CadreNodeOptionsError('invite-address-source-missing')
  } else {
    if (protocol !== undefined) throw new CadreNodeOptionsError('edge-reader-protocol-forbidden')
    if (ownAddrs !== undefined) throw new CadreNodeOptionsError('invite-address-source-forbidden')
    if (input.hostsOwnNetwork !== undefined) throw new CadreNodeOptionsError('hosts-own-network-forbidden')
  }
  // A voter that hosts its own network (dev seed) serves its strand, so it declares no edge reader.
  const declaresEdgeReader = role === 'voter' && input.hostsOwnNetwork !== true

  // Relays are named by the relay-addrs key, never by a listen entry: cadre-core rejects a relay-qualified
  // listen entry at construction on a control node (libp2p would dial the relay from inside start(), during
  // the bring-up quiet period that denies exactly that dial). Entries are the BARE relay addrs; cadre-core
  // appends the circuit suffix itself. Blank entries are dropped, so an empty validated list yields []
  // (degraded, not a crash; the caller reports the config fault). The identifier is named for the relay gates.
  // Each node puts the relays in its own rendezvous (HRW) order (relay-order.ts): the control node takes the
  // first relay that answers in list order, so one shared order sent every control reservation to relay #1.
  // Only the first k of that order are used (RELAY_FANOUT): every listed relay used to be dialed by every node.
  const fanout = input.relayFanout ?? RELAY_FANOUT
  if (!Number.isInteger(fanout) || fanout < 1) throw new CadreNodeOptionsError('relay-fanout-invalid')
  const RELAY_POOL = clientRelayPool(privateKey, input.relay ?? [])
  const CONTROL_RELAY_ADDRS = RELAY_POOL.slice(0, fanout)
  // Profiled runs only (vt run --profile, a VT_PROFILE=1 app bundle): the whole pool order and how many of it
  // this node uses are recorded as join keys. With no profiler installed this is one property read; it never
  // changes the lists.
  try {
    ;(globalThis as { __VT_PROFILER__?: { relayOrder?: (r: readonly string[], used?: number) => void } }).__VT_PROFILER__?.relayOrder?.(RELAY_POOL, CONTROL_RELAY_ADDRS.length)
  } catch {
    // the profiler never affects the node's options
  }
  // A hint that names a pool relay past k (the apps pass their relays as bootstrap peers too) is dropped, so
  // the bootstrap dial does not bring the fan-out back. A hint THROUGH such a relay to a member is kept.
  const unusedRelayIds = new Set(RELAY_POOL.slice(fanout).map(relayKey))
  // Bootstrap = relays first, then the caller's extra peers (a join code's dial hints). Those hints are
  // bootstrap peers ONLY and never relay targets: a member is not necessarily a relay, and one that does not
  // answer a reservation would keep the relay supervisor re-driving it for nothing.
  // A hint that reaches one of our relays through another relay is dropped (withoutRelayedHintsToRelays).
  const hints = withoutRelayedHintsToRelays(RELAY_POOL, input.bootstrap ?? []).filter((hint) => !unusedRelayIds.has(relayKey(hint)))
  const bootstrapNodes = [...new Set([...CONTROL_RELAY_ADDRS, ...hints])]
  const voterOnly = role === 'voter'
  const ownAddrsFn = ownAddrs as (() => readonly string[]) | undefined
  // Off when absent (every current caller): no key below is added, so the options are exactly as before.
  const authorityDevice = role === 'authority' && nodeClass === 'device'
  const relayServer =
    input.relayServer === undefined
      ? null
      : relayServerNetwork(
          input.relayServer,
          nodeClass === 'server' ? undefined : authorityDevice ? AUTHORITY_DEVICE_CONNECTION_LIMITS.maxConnections : DEVICE_DEFAULT_MAX_CONNECTIONS,
        )

  return {
    privateKey,
    controlNetwork: { partyId, bootstrapNodes },
    // Each store is spread only when it opened. The caller reuses the same input across a recovery rebuild,
    // so the rebuilt node gets the SAME store objects.
    ...(stores?.strandNetworkState !== undefined ? { strandNetworkState: { store: stores.strandNetworkState } } : {}),
    ...(stores?.trustedOwners !== undefined ? { trustedOwners: { store: stores.trustedOwners } } : {}),
    ...(stores?.bootstrapPeers !== undefined ? { bootstrapPeers: { store: stores.bootstrapPeers } } : {}),
    nodeClass,
    // sApp-schema signing is DISABLED for VoteTorrent: a deliberate project decision, not an oversight.
    // The policy was never a VoteTorrent requirement. It arrived as an UPSTREAM fail-closed default when the
    // project de-vendored to the published cadre-core (`config.requireSignedSchemas ?? true`, which throws
    // SchemaVerificationError('missing signature') for any sAppConfig without a `signature`). VoteTorrent's
    // sApp schema has no signature, so EVERY network creation failed, reproduced on-device
    // in the release build. A literal `false` (NOT a dev-only flag, which left release builds broken) is what
    // "remove entirely" requires. The relaxation excuses ONLY an absent signature; cadre-core still rejects a
    // present-but-invalid one, so a signed schema would still be verified if VoteTorrent ever adopts signing.
    requireSignedSchemas: false,
    strandFilter: { mode: 'all' },
    // Per-scope storage: cadre-core 1.25 invokes open(scopeId) once per scope (the control scope and
    // each strand), and the returned NodeStorage holds blocks, kv and pieces for that scope.
    storage: { open },
    // CONTROL node network block: it reserves through the configured CONTROL relay(s). cadre-core forwards
    // this one object to the control node AND every strand node (strand nodes derive their own transport
    // peer id, so one relay is correct and no per-strand override exists).
    network: {
      // cadre-core 1.13 stamps the strand-addr refresh per (sibling, strand) from the sibling's OUTCOME: an
      // answer, even an empty one, waits the full default (10 min). A sibling that answered before it held the
      // strand's addresses therefore blinds this node (no strand socket for >60 s after Connect). Re-ask
      // every 30 s until the upstream fix lands.
      controlCohort: { strandAddrRefreshMs: STRAND_ADDR_REFRESH_MS },
      // Voter only (F2): publish only relay-circuit addresses to the cadre, never this phone's own IP. The
      // source is read at call time, so the resolver follows the live node.
      ...(voterOnly && ownAddrsFn ? { inviteAddressResolver: async () => relayOnlyAddrs(ownAddrsFn()) } : {}),
      transports: [
        // With a relay server and a listen-only transport (a phone): the stock one dials, the other listens.
        ...(relayServer !== null && wsListener !== undefined
          ? [dialOnlyTransport(webSockets() as Parameters<typeof dialOnlyTransport>[0]) as unknown as ReturnType<typeof webSockets>, wsListener()]
          : [webSockets()]),
        // Cast by the global transport symbol, not structural type: the pattern for multi-copy
        // @libp2p/interface brand skew (not load-bearing on Node's single-copy graph, re-verified on device).
        circuitRelayTransport({
          // N relay entries ALONE do NOT yield N reservations under the default transport: the default
          // reservation concurrency of 1 serialises the reserve queue and drops any 2nd+ reservation. Size it
          // to the number of relays this node uses (the first RELAY_FANOUT; never less than 1).
          reservationConcurrency: Math.max(1, CONTROL_RELAY_ADDRS.length),
        }) as unknown as ReturnType<typeof webSockets>,
      ],
      // Always-on relay reservation-seeking, scoped to the CONTROL relay(s) the caller named.
      relayAddrs: CONTROL_RELAY_ADDRS,
      // Fail-soft on the FIRST reservation attempt. cadre-core's default (requireRelay unset) throws
      // RelayReservationFailedError out of start() when that attempt lands nothing inside its budget (18 s at
      // the default link), and the boot then stops the node for the whole process: no strand network can open
      // until the app is killed. A relaunched keyholder on a loaded emulator hit exactly that while the relay
      // refused nothing and admitted a reservation within the same minute. `false` runs the SAME drive and
      // keeps the SAME background supervisor re-driving the reservation; only the throw is dropped, so a slow
      // relay or a starved JS thread costs dialability for a while instead of the session.
      requireRelay: false,
      // Permissive gater by default (loopback / emulator host dials). Per-strand enrollment gating is later scope.
      connectionGater: input.connectionGater ?? { denyDialMultiaddr: async () => false },
      // Native Noise crypto on the apps (pure-JS Noise on Hermes saturated the JS thread during bring-up);
      // the caller decides, so it is spread only when given.
      ...(noiseCrypto !== undefined ? { noiseCrypto } : {}),
      // Spread only when given: omitted keeps cadre-core's DEFAULT_CONNECTION_MONITOR.
      ...(input.connectionMonitor !== undefined ? { connectionMonitor: input.connectionMonitor } : {}),
      // An authority phone serves, so it takes 64; every other node keeps cadre-core's class default
      // (server 256, device 32). cadre-core forwards this one block to the control node and every strand node.
      ...(authorityDevice ? { connectionLimits: { ...AUTHORITY_DEVICE_CONNECTION_LIMITS } } : {}),
      // A relay server (T4): direct listen address(es), the relay server on, its slot caps, and a raised
      // connection cap that replaces the one above. Absent: nothing is added.
      ...(relayServer ?? {}),
    },
    hibernation: { enabled: false },
    // Change notifications (cadre-core 1.20 `strandReactivity`, optimystic cohort-topic substrate): every strand
    // node announces the commits it coordinates, and tables tagged "optimystic.network_watch" get a network
    // watch, so a screen is woken by a commit made on ANOTHER machine instead of waiting for its focus reload
    // or a timer. It is also what gives the strand node its matchmaking handlers. Cost: one cohort-topic host
    // per strand node (db-p2p builds it as a core host, 30 s renewals, even on a phone); the CLI role node
    // gains this too, so measure its RSS against the budget.
    strandReactivity: { enabled: true },
    // Keeps strand peers that declared themselves read-only edge readers (an officer's browser dashboard, which
    // stores nothing; a phone Voter) out of this node's write cohorts and coordinator choice, so a write never
    // waits on an approval that peer cannot give. Reads are unaffected. A peer is refused only on its own
    // identify, so no peer can get another one refused.
    strandCohortRefusal: refusal.hook,
    // VoteTorrent's SQL functions on each strand database before cadre-core applies the schema (patched
    // cadre-core `strandDatabaseSetup`): quereus 5.6 refuses a CHECK calling an unregistered function at
    // CREATE TABLE, so registering them after the strand opened is too late.
    strandDatabaseSetup,
    // The same refusal for the CONTROL network (VoteTorrent cadre-core patch): a paired dashboard is a cadre
    // member, and the control cohort is every member, so without it every control write (a voter's admission,
    // a join code, a record refresh) waited on the browser; with the browser unresponsive a control write took
    // well over a minute on the host. Reads are unaffected.
    controlCohortRefusal: refusal.control,
    // Voter only: a phone approves nothing (doc/architecture.md "Transaction only"). It declares itself an edge
    // reader, so every machine's refusal keeps it out of their control and strand write cohorts and coordinator
    // picks, and its strand node withdraws the storage services and stores nothing. Without it a phone asleep
    // held every write in the network for ~20 s per round (db-p2p waits on every cohort member). Its own writes
    // still land through the authority's machines.
    // Except a voter that hosts its own network (`hostsOwnNetwork`, development builds only).
    ...(declaresEdgeReader ? { edgeReaderProtocol: protocol as string } : {}),
  }
}
