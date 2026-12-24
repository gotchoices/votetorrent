/**
 * relay-address.ts — the relay-address form check shared by the Authority app (Add Network, Network
 * Revision) and the vt CLI, so both refuse the same addresses. Moved here from the app's
 * utils/relayAddressValidation.ts, which now re-exports it.
 *
 * Whitespace-only entries are normalized away (absent, not invalid), so the engine's own
 * "no relay supplied" validation keeps that case. A non-empty entry is invalid when it has
 * whitespace, a `/p2p/` value that is not a base58 peer id (vote-core hasValidPeerIds; multiaddr()
 * does not decode it, which is how a peer id with a space was stored and later made the network
 * unopenable), or does not parse as a multiaddr.
 */
import { multiaddr } from '@multiformats/multiaddr'
import { hasValidPeerIds } from '@votetorrent/vote-core'

export { hasValidPeerIds } from '@votetorrent/vote-core'

/** Trims every entry and drops the ones empty after trimming. Returns a new array. */
export function normalizeRelayAddresses(addresses: readonly string[]): string[] {
  const normalized: string[] = []
  for (const address of addresses) {
    const trimmed = address.trim()
    if (trimmed.length > 0) normalized.push(trimmed)
  }
  return normalized
}

/**
 * The first address that is not a usable relay, or undefined. Pass already-normalized input: an
 * untrimmed entry is reported as-is (whitespace is refused). `parse` is injectable for tests; only
 * a throw means invalid.
 */
export function findInvalidRelayAddress(
  addresses: readonly string[],
  parse: (value: string) => unknown = multiaddr,
): string | undefined {
  for (const address of addresses) {
    if (!hasValidPeerIds(address)) return address
    try {
      parse(address)
    } catch {
      return address
    }
  }
  return undefined
}
