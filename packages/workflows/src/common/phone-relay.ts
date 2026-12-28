// phone-relay.ts: when a phone may relay for others, decided while the app runs (T4-phone).
//
// The relay server itself is a boot-time option (cadre-core builds it into every node), so a phone that may ever
// relay boots with it on and this gate decides, at each moment, what the phone actually does:
//
// - ADVERTISE: the phone publishes its Wi-Fi address (the listener's `hostAddresses`) and accepts connections on
//   it (`admit`) only while it is in the foreground, on an unmetered network with an IPv4 address, and its network
//   has TRANSIENT_RELAY_MIN_MEMBERS or more members. Otherwise it publishes nothing and refuses every socket, so
//   off Wi-Fi or in the background it is exactly the relay-only phone it was before.
// - RELAY: it grants a reservation, and forwards a circuit, only when transientRelayRefusal says it may: all of
//   the above AND its direct address is confirmed.
// - CONFIRMED: a peer on another machine dialled the phone's direct address and the libp2p upgrade completed
//   (onInboundConnection). That is the dial-back the gate needs, observed rather than requested: once the address
//   is published, peers that can reach it dial it in preference to the relay circuit. A connection from the phone
//   itself (loopback, or its own address) does not count. A change of Wi-Fi address clears it.
//
// Nothing here imports libp2p, so the apps' jest runs can load it through the barrel.
import { transientRelayRefusal, type TransientRelayGateInput, type TransientRelayRefusal } from './relay-policy.js'

/** The phone's relay listen entry: every interface, a port the OS picks (strand nodes get their own). */
export const PHONE_RELAY_LISTEN = '/ip4/0.0.0.0/tcp/0/ws'
/** Reservations a phone grants at once (it is a fallback, not a relay for the whole network). */
export const PHONE_RELAY_SLOTS = 8
/** Of those, the most the control node grants to peers it cannot place as members. */
export const PHONE_RELAY_UNAUTHORIZED_SLOTS = 2
/**
 * How old the member count may be. Older, the gate reads it again the next time it is asked (an address lookup,
 * a socket, a reservation); nothing polls. A reservation waits for that read; the other questions do not.
 */
export const PHONE_RELAY_MEMBERS_REFRESH_MS = 60_000

/** The phone's network, as the app last read it (NetInfo on a phone). */
export interface PhoneRelayNetwork {
  /** Wi-Fi or Ethernet and not marked expensive. */
  unmetered: boolean
  /** The phone's own IPv4 address on that network, or null when it has none or it is not known. */
  ipv4: string | null
}

export interface PhoneRelayGateInit {
  /** Read at call time: the app is in the foreground (AppState 'active'). */
  foreground(): boolean
  /** Read at call time: the phone's current network. */
  network(): PhoneRelayNetwork
  /** The network's authorized member count (the control node's listAuthorizedMembers). */
  readMembers(): Promise<number>
  /** Called with the refusal reason (or null) each time it changes. Reason tokens only, never an address. */
  onRefusalChange?(refusal: TransientRelayRefusal | null): void
  /**
   * Whether an inbound connection from `from` came from another machine, so it confirms `ownIp`. Default: not
   * loopback, not the wildcard and not `ownIp` itself. Host tests replace it (client and relay share one IP).
   */
  isFromOtherMachine?(from: string, ownIp: string): boolean
  /** Default {@link PHONE_RELAY_MEMBERS_REFRESH_MS}. */
  membersMaxAgeMs?: number
  /** Default Date.now. */
  now?(): number
}

export interface PhoneRelayGate {
  /** The gate's inputs now. */
  input(): TransientRelayGateInput
  /** Why the phone must not relay now, or null when it may. */
  refusal(): TransientRelayRefusal | null
  /** The listener's `hostAddresses`: the phone's IPv4 address while it may advertise, else none. */
  hostAddresses(): string[]
  /** The listener's `admit`: true while the phone may advertise. */
  admit(remote: { address: string }): boolean
  /** The listener's `onInboundConnection`: confirms the direct address on a dial from another machine. */
  onInboundConnection(remote: { address: string }): void
  /** The listener's `onAddressesChanged`. */
  onAddressesChanged(notify: () => void): () => void
  /** The connection gater for the node options: reservations and circuits only while refusal() is null. */
  connectionGater: {
    denyDialMultiaddr(): Promise<boolean>
    denyInboundRelayReservation(): Promise<boolean>
    denyOutboundRelayedConnection(): Promise<boolean>
  }
  /** Re-read the member count now (one read at a time). A failed read keeps the last count. */
  refreshMembers(): Promise<void>
  /** The app calls this when foreground or the network changes; it re-reads both and tells the listeners. */
  changed(): void
}

const LOOPBACK = /^(127\.|::1$|0\.0\.0\.0$|::$|localhost$)/

const defaultFromOtherMachine = (from: string, ownIp: string): boolean => !LOOPBACK.test(from) && from !== ownIp

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

/** A usable unicast IPv4 address (not loopback, wildcard, link-local or out of range). */
export function isUsableIpv4(ip: unknown): ip is string {
  if (typeof ip !== 'string') return false
  const m = IPV4.exec(ip)
  if (m === null) return false
  const parts = m.slice(1).map(Number)
  if (parts.some((p) => p > 255)) return false
  const [a, b] = parts as [number, number, number, number]
  if (a === 0 || a === 127 || a >= 224) return false
  if (a === 169 && b === 254) return false
  return true
}

export function createPhoneRelayGate(init: PhoneRelayGateInit): PhoneRelayGate {
  let members = 0
  let membersReadAt = Number.NEGATIVE_INFINITY
  let reading: Promise<void> | null = null
  const now = init.now ?? Date.now
  const maxAge = init.membersMaxAgeMs ?? PHONE_RELAY_MEMBERS_REFRESH_MS
  const stale = () => now() - membersReadAt >= maxAge
  let confirmedFor: string | null = null
  let lastIp: string | null = null
  let lastAdvertised = ''
  let lastRefusal: TransientRelayRefusal | null | undefined
  const subscribers = new Set<() => void>()

  const network = (): PhoneRelayNetwork => {
    try {
      const n = init.network()
      return { unmetered: n?.unmetered === true, ipv4: isUsableIpv4(n?.ipv4) ? n.ipv4 : null }
    } catch {
      return { unmetered: false, ipv4: null }
    }
  }
  const foreground = (): boolean => {
    try {
      return init.foreground() === true
    } catch {
      return false
    }
  }

  const input = (): TransientRelayGateInput => {
    if (stale() && reading === null) void refreshMembers()
    const net = network()
    if (net.ipv4 !== lastIp) {
      // A new address has not been dialled yet.
      lastIp = net.ipv4
      if (confirmedFor !== net.ipv4) confirmedFor = null
    }
    return {
      foreground: foreground(),
      directAddrConfirmed: net.ipv4 !== null && confirmedFor === net.ipv4,
      unmetered: net.unmetered,
      members,
    }
  }

  const refusal = (): TransientRelayRefusal | null => transientRelayRefusal(input())

  // Advertising needs every gate except the confirmation, which advertising is what earns.
  const advertisedIp = (): string | null => {
    const ip = network().ipv4
    if (ip === null) return null
    return transientRelayRefusal({ ...input(), directAddrConfirmed: true }) === null ? ip : null
  }

  const notify = () => {
    const ip = advertisedIp() ?? ''
    if (ip !== lastAdvertised) {
      lastAdvertised = ip
      for (const fn of [...subscribers]) {
        try {
          fn()
        } catch {
          // one listener's failure never stops the others
        }
      }
    }
    const r = refusal()
    if (r !== lastRefusal) {
      lastRefusal = r
      try {
        init.onRefusalChange?.(r)
      } catch {
        // logging never affects the gate
      }
    }
  }

  const deny = async () => {
    if (stale()) await refreshMembers()
    return refusal() !== null
  }

  function refreshMembers(): Promise<void> {
    if (reading !== null) return reading
    reading = (async () => {
      try {
        const n = await init.readMembers()
        if (Number.isInteger(n) && n >= 0) members = n
      } catch {
        // keep the last count
      }
      membersReadAt = now()
      reading = null
      notify()
    })()
    return reading
  }

  return {
    input,
    refusal,
    hostAddresses: () => {
      const ip = advertisedIp()
      return ip === null ? [] : [ip]
    },
    admit: () => advertisedIp() !== null,
    onInboundConnection: (remote) => {
      const ip = network().ipv4
      const from = typeof remote?.address === 'string' ? remote.address : ''
      if (ip === null || from === '' || confirmedFor === ip) return
      let other = false
      try {
        other = (init.isFromOtherMachine ?? defaultFromOtherMachine)(from, ip) === true
      } catch {
        other = false
      }
      if (!other) return
      confirmedFor = ip
      notify()
    },
    onAddressesChanged: (fn) => {
      subscribers.add(fn)
      return () => {
        subscribers.delete(fn)
      }
    },
    connectionGater: {
      denyDialMultiaddr: async () => false,
      denyInboundRelayReservation: deny,
      denyOutboundRelayedConnection: deny,
    },
    refreshMembers,
    changed: notify,
  }
}
