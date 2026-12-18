// The vt daemon's port for @votetorrent/workflows `superviseRelayHomecoming` (T4 step 4d), over a CadreNode's
// public relay API: getRelayReservationState, reserveRelays and getControlNode. The relay list is the one the
// node was started with (cadre-node-options orders it by rendezvous hash), read from the reservation state.
// The log line carries pool positions only, never an address or a peer id.
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr'
import { relayKey, superviseRelayHomecoming, type RelayHomecoming, type RelayHomecomingOutcome, type RelayHomecomingPort } from '@votetorrent/workflows'

interface ReservationState { status: string, addrs: string[], circuitAddrs: string[], retryAtMs: number | null }
interface ControlConnection { remotePeer: { toString(): string }, close(): Promise<void> }
interface DialedConnection { remotePeer: unknown, remoteAddr: { toString(): string } }
export interface HomecomingCadreNode {
  getRelayReservationState(): ReservationState
  reserveRelays(addrs: string[]): Promise<ReservationState>
  getControlNode(): {
    getConnections(): ControlConnection[]
    dial?(addr: Multiaddr, opts: { signal: AbortSignal }): Promise<DialedConnection>
    peerStore?: { get(peerId: unknown): Promise<{ protocols: string[] }> }
  } | null
}

/** circuit-relay-v2's hop protocol: what a relay that can take a reservation offers. */
export const RELAY_HOP_PROTOCOL = '/libp2p/circuit/relay/0.2.0/hop'
/** How long a probe waits for the dial plus identify to name the relay's protocols. */
export const RELAY_PROBE_TIMEOUT_MS = 8_000

/** The relays in `relays` that some circuit address in `circuitAddrs` goes through. */
export function relaysUnder (relays: readonly string[], circuitAddrs: readonly string[]): string[] {
  return relays.filter((r) => circuitAddrs.some((c) => c.includes(`/p2p/${relayKey(r)}/p2p-circuit`)))
}

export function homecomingPort (node: HomecomingCadreNode, relays: readonly string[]): RelayHomecomingPort {
  return {
    settled () {
      const s = node.getRelayReservationState()
      // reserved, and the supervisor has its next healthy tick scheduled (null while it drives)
      return s.status === 'reserved' && s.retryAtMs !== null
    },
    heldRelays: () => relaysUnder(relays, node.getRelayReservationState().circuitAddrs),
    async reserve (addrs) {
      const s = await node.reserveRelays([...addrs])
      return relaysUnder(addrs, s.circuitAddrs).length > 0
    },
    async release (addr) {
      const key = relayKey(addr)
      const conns = node.getControlNode()?.getConnections() ?? []
      await Promise.all(conns.filter((c) => c.remotePeer.toString() === key).map((c) => c.close().catch(() => undefined)))
    },
    probe: (addr) => probeRelay(node, addr)
  }
}

/**
 * Dial the relay directly and wait for identify to list its protocols: true only for a direct (not relayed)
 * connection to a peer that offers the hop protocol. Holds no reservation and frees nothing, so a node on
 * its fallback relay loses nothing when the probe fails.
 */
export async function probeRelay (node: HomecomingCadreNode, addr: string, timeoutMs = RELAY_PROBE_TIMEOUT_MS): Promise<boolean> {
  const control = node.getControlNode()
  if (control?.dial === undefined || control.peerStore === undefined) return false
  const deadline = Date.now() + timeoutMs
  try {
    const conn = await control.dial(multiaddr(addr), { signal: AbortSignal.timeout(timeoutMs) })
    if (conn.remoteAddr.toString().includes('/p2p-circuit')) return false
    while (Date.now() < deadline) {
      const peer = await control.peerStore.get(conn.remotePeer).catch(() => null)
      if (peer?.protocols.includes(RELAY_HOP_PROTOCOL) === true) return true
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return false
  } catch {
    return false
  }
}

export function describeHomecoming (o: RelayHomecomingOutcome): string | null {
  if (o.kind === 'moved') return `VT-RELAY-HOMECOMING moved to=${o.to} released=${o.released.join(',') || '-'}`
  if (o.kind === 'stayed') return `VT-RELAY-HOMECOMING stayed tried=${o.tried.join(',')}`
  if (o.kind === 'failover') return `VT-RELAY-HOMECOMING failover to=${o.to}`
  return null
}

/**
 * Starts the loop; null when there is no list of two or more. `pool` is the node's whole relay pool in its own
 * rendezvous order (workflows `clientRelayPool`); the node's own list (its top RELAY_FANOUT relays) is its first
 * part, so the loop can fall back past it. Without `pool` the loop runs over the node's own list only.
 */
export interface StartRelayHomecomingOptions {
  checkMs?: number
  pool?: readonly string[]
  fallbackAfterMs?: number
}

export function startRelayHomecoming (node: HomecomingCadreNode, log: (line: string) => void, opts: StartRelayHomecomingOptions = {}): RelayHomecoming | null {
  const { checkMs, pool, fallbackAfterMs } = opts
  const own = node.getRelayReservationState().addrs
  const usePool = pool !== undefined && pool.length > own.length && own.every((a, i) => relayKey(a) === relayKey(pool[i] as string))
  const relays = usePool ? [...pool] : own
  if (relays.length < 2) return null
  return superviseRelayHomecoming(relays, homecomingPort(node, relays), {
    ...(checkMs !== undefined ? { checkMs } : {}),
    ...(usePool ? { fanout: own.length } : {}),
    ...(fallbackAfterMs !== undefined ? { fallbackAfterMs } : {}),
    onOutcome: (o) => {
      const line = describeHomecoming(o)
      if (line !== null) log(line)
    }
  })
}
