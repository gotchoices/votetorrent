// The bounded relay-reservation wait every role daemon runs after its node started (RESEARCH §4
// "Relay"): READY means the node advertises a `/p2p/<relay>/p2p-circuit` address through ANY of the
// configured relays (a relay.env may list a pool) and NO direct address (a phone-shaped posture; the rig's `circuitViaRelay == true
// and nonCircuitAddrs == 0`). The poll is 1 s, the bound at most 90 s, and the failure is a named error
// whose message carries a duration only: a loopback relay's address and peer id are secrets.

export const RELAY_READY_MAX_MS = 90_000
const DEFAULT_INTERVAL_MS = 1000

export class RelayNotReadyError extends Error {
  readonly code = 'relay-reservation-timeout' as const
  readonly waitedMs: number
  readonly lastCircuit: number
  readonly lastDirect: number

  constructor(waitedMs: number, lastCircuit: number, lastDirect: number) {
    super(`relay reservation not ready within ${Math.round(waitedMs / 1000)} s`)
    this.name = 'RelayNotReadyError'
    this.waitedMs = waitedMs
    this.lastCircuit = lastCircuit
    this.lastDirect = lastDirect
  }
}

export interface RelayReadinessOptions {
  /** 1..RELAY_READY_MAX_MS. */
  timeoutMs: number
  intervalMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export interface RelayReadiness {
  waitedMs: number
  circuitAddrs: number
  /** Index into the given relay list of the first relay that carries a circuit address. Never the id itself: it can be a secret. */
  relayIndex: number
}

/** The last `/p2p/<id>` segment of a multiaddr (for a circuit address, the target; for a bare relay address, the relay). */
export function relayPeerIdOf(multiaddr: string): string {
  const parts = multiaddr.split('/p2p/')
  const last = parts[parts.length - 1] ?? ''
  const end = last.indexOf('/')
  return end === -1 ? last : last.slice(0, end)
}

function addrsOf(node: { getMultiaddrs(): ReadonlyArray<unknown> }): string[] {
  try {
    return (node.getMultiaddrs() ?? []).map((a) => String(a))
  } catch {
    return []
  }
}

/** Rejects synchronously (a thrown RangeError) on a bad bound; otherwise a promise that polls to the bound. */
export function awaitRelayReservation(
  node: { getMultiaddrs(): ReadonlyArray<unknown> },
  relayPeerId: string | readonly string[],
  opts: RelayReadinessOptions
): Promise<RelayReadiness> {
  const { timeoutMs } = opts
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > RELAY_READY_MAX_MS) throw new RangeError('relay readiness bound out of range')
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const ids = typeof relayPeerId === 'string' ? [relayPeerId] : [...relayPeerId]
  if (ids.length === 0) throw new RangeError('relay readiness needs at least one relay')
  const markers = ids.map((id) => `/p2p/${id}/p2p-circuit`)
  return (async () => {
    const started = now()
    for (;;) {
      const addrs = addrsOf(node)
      const circuit = addrs.filter((a) => a.includes('/p2p-circuit'))
      const relayIndex = markers.findIndex((m) => circuit.some((a) => a.includes(m)))
      const direct = addrs.length - circuit.length
      const waitedMs = now() - started
      if (relayIndex !== -1 && direct === 0) return { waitedMs, circuitAddrs: circuit.length, relayIndex }
      if (waitedMs >= timeoutMs) throw new RelayNotReadyError(waitedMs, circuit.length, direct)
      await sleep(Math.min(intervalMs, timeoutMs - waitedMs))
    }
  })()
}

export class RelayServerNotListeningError extends Error {
  readonly code = 'relay-server-not-listening' as const
  readonly waitedMs: number

  constructor(waitedMs: number) {
    super(`relay server not listening within ${Math.round(waitedMs / 1000)} s`)
    this.name = 'RelayServerNotListeningError'
    this.waitedMs = waitedMs
  }
}

export interface RelayServerListening {
  waitedMs: number
  /** The dialable relay address, ending in `/p2p/<self>`. A secret when private: never logged. */
  addr: string
}

/**
 * The relay-server readiness wait (T4 step 3). A relaying node HAS a direct address, so the phone-shaped rule
 * above (no direct address) does not apply: READY means the node advertises a non-circuit `/tcp/<port>/ws`
 * address ending in `/p2p/<self>`. The dialable address is the announce entry when given (with `/p2p/<self>`
 * appended), else the advertised entry on that port: an exact host match first, then a non-loopback one, then
 * loopback. Same bounds and seams as awaitRelayReservation.
 */
export function awaitRelayServerListening(
  node: { getMultiaddrs(): ReadonlyArray<unknown> },
  listen: { host: string, port: number, announce?: string, selfPeerId: string },
  opts: RelayReadinessOptions
): Promise<RelayServerListening> {
  const { timeoutMs } = opts
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > RELAY_READY_MAX_MS) throw new RangeError('relay readiness bound out of range')
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS
  const now = opts.now ?? Date.now
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const suffix = `/tcp/${listen.port}/ws/p2p/${listen.selfPeerId}`
  return (async () => {
    const started = now()
    for (;;) {
      const direct = addrsOf(node).filter((a) => !a.includes('/p2p-circuit') && a.endsWith(suffix))
      const waitedMs = now() - started
      if (direct.length > 0) {
        const exact = direct.find((a) => a.startsWith(`/${listen.host.includes(':') ? 'ip6' : 'ip4'}/${listen.host}/`))
        const outside = direct.find((a) => !a.startsWith('/ip4/127.') && !a.startsWith('/ip6/::1/'))
        const picked = listen.announce !== undefined
          ? `${listen.announce}/p2p/${listen.selfPeerId}`
          : exact ?? outside ?? direct[0]!
        return { waitedMs, addr: picked }
      }
      if (waitedMs >= timeoutMs) throw new RelayServerNotListeningError(waitedMs)
      await sleep(Math.min(intervalMs, timeoutMs - waitedMs))
    }
  })()
}
