/**
 * relay-address.ts — the one definition of a usable relay (bootstrap) address's peer ids.
 *
 * A network's relays (Network.Relays) are seeded into its strand's bootstrap list on every reopen,
 * and Optimystic decodes each `/p2p/` value with peerIdFromString. One bad character there throws
 * "Non-base58btc character" and the network can never reopen (a Samsung M16 on 2026-11-28: both
 * relays carried a space inside the peer id). `multiaddr()` does not decode a `/p2p/` value, so it
 * cannot catch this. Pure, no dependencies: the app's form check, the workflows' seed repair and the
 * engine's store guard all use these.
 */

/** The base58btc alphabet: digits and letters without 0, O, I and l. */
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]+$/
/** 46 for a CIDv0-style `Qm…` peer id, 52 for an Ed25519 `12D3KooW…` one; a little room above. */
const PEER_ID_MIN = 46
const PEER_ID_MAX = 64

/** `address` with every whitespace character removed (a multiaddr never contains one). */
export function stripRelayWhitespace (address: string): string {
  return address.replace(/\s+/g, '')
}

/**
 * No whitespace anywhere, and every `/p2p/` or `/ipfs/` value is a base58 peer id of a plausible
 * length. An address with no peer id passes (whether it is otherwise a multiaddr is not checked here).
 */
export function hasValidPeerIds (address: string): boolean {
  if (/\s/.test(address)) return false
  const parts = address.split('/')
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] !== 'p2p' && parts[i] !== 'ipfs') continue
    const id = parts[i + 1] ?? ''
    if (!BASE58_RE.test(id) || id.length < PEER_ID_MIN || id.length > PEER_ID_MAX) return false
  }
  return true
}

/**
 * The relays a strand can safely be seeded with: whitespace stripped (which repairs a stray space),
 * empties and non-strings dropped, any address whose peer id is still not base58 dropped, duplicates
 * removed, order kept. Never throws.
 */
export function sanitizeRelayAddresses (addresses: readonly unknown[] | undefined): string[] {
  const out: string[] = []
  for (const value of addresses ?? []) {
    if (typeof value !== 'string') continue
    const address = stripRelayWhitespace(value)
    if (address.length === 0 || !hasValidPeerIds(address) || out.includes(address)) continue
    out.push(address)
  }
  return out
}
