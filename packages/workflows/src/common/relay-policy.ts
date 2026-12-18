// relay-policy.ts: T4 product rules from the step-4 host findings (user decision, 14 Dec 2026: enforce both).
//
// F-S4-1: a joiner whose only relay is a member relay cannot read its owner check, so it cannot join. Every relay
//         list therefore keeps at least one relay that is not a member of the network.
// F-S4-2: optimystic needs ceil(n * 0.75) approvals, so with 3 members every write needs all 3, and a member that
//         relays and goes away stops writes. A phone therefore relays (transiently) only when its network has 4
//         or more members.
import { relayKey } from './relay-order.js'

/** The fewest network members for which a phone may act as a transient relay (F-S4-2). */
export const TRANSIENT_RELAY_MIN_MEMBERS = 4

/**
 * True when at least one relay in `relays` is not one of `memberRelays` (F-S4-1). Relays are compared by their
 * trailing peer id, so two addresses of one relay count as one relay. An empty list has no non-member relay.
 */
export function hasNonMemberRelay(relays: readonly string[], memberRelays: readonly string[]): boolean {
  const members = new Set(memberRelays.map(relayKey))
  return relays.some((addr) => !members.has(relayKey(addr)))
}

/** What a phone knows when it decides whether to relay for others. */
export interface TransientRelayGateInput {
  /** The app is in the foreground. Relaying stops in the background. */
  foreground: boolean
  /** A peer dialled the phone back on its direct address and the dial landed. */
  directAddrConfirmed: boolean
  /** The phone is on an unmetered network (Wi-Fi, not mobile data). */
  unmetered: boolean
  /** The network's authorized member count, as the phone last read it. */
  members: number
}

export type TransientRelayRefusal = 'background' | 'no-direct-addr' | 'metered' | 'few-members'

/**
 * Why a phone must not relay now, or null when it may. Checked in this order, so the first reason is reported.
 * Every gate is required; there is no override.
 */
export function transientRelayRefusal(input: TransientRelayGateInput): TransientRelayRefusal | null {
  if (!input.foreground) return 'background'
  if (!input.directAddrConfirmed) return 'no-direct-addr'
  if (!input.unmetered) return 'metered'
  if (!Number.isInteger(input.members) || input.members < TRANSIENT_RELAY_MIN_MEMBERS) return 'few-members'
  return null
}
