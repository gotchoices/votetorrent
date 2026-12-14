/**
 * relay-order.ts: each node puts the known relays in its own order, so control reservations spread
 * over the relays instead of all landing on the first one.
 *
 * WHY. cadre-core resolves a control node's `relayAddrs` to ONE circuit listener, filled by the first
 * relay that answers in list order. With the same list on every node, every control reservation lands
 * on relay #1 (spike 113 leg A: 9 of 9, and 16 of 16 at its connection cap). Rendezvous hashing (HRW)
 * gives each node its own order with no coordination: a relay's score for a node is the first 8 bytes,
 * big-endian, of sha256(`<node peer id>|<relay peer id>`), and the list is sorted highest first. Spike
 * 113 leg B: 9 clients over 3 relays split 4/4/1, each on its predicted first choice. When a relay
 * goes away, only ITS nodes move, each to its own second choice; every other node keeps its order.
 *
 * WHAT IT DID NOT CHANGE, AT FIRST. Every node still dialed every relay (they were bootstrap peers, and
 * strand nodes reserve on each), so connections per relay did not drop. T4 step 4e: cadre-node-options now
 * uses only the first RELAY_FANOUT (2) relays of this order, so a relay carries about 2/N of the clients.
 *
 * Pure and synchronous. The node's peer id is read from `privateKey.publicKey.toString()` (libp2p
 * crypto 5: the base58btc multihash, i.e. the peer id string). With no usable key, or fewer than two
 * relays, the list comes back in its given order, copied. A relay with no `/p2p/<id>` is scored by its
 * whole address string.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'

const P2P_SUFFIX = /\/p2p\/([^/]+)\/?$/

/** The peer id a relay address ends with, or the whole address when it names none. */
export function relayKey(addr: string): string {
  const m = P2P_SUFFIX.exec(addr)
  return m?.[1] ?? addr
}

/** The node's own peer id string from a libp2p private key, or undefined when it cannot be read. */
export function clientKeyFromPrivateKey(privateKey: unknown): string | undefined {
  const pub = (privateKey as { publicKey?: unknown } | null | undefined)?.publicKey as
    | { toString?: () => unknown }
    | null
    | undefined
  if (pub == null || typeof pub.toString !== 'function' || pub.toString === Object.prototype.toString) return undefined
  const s = pub.toString()
  return typeof s === 'string' && s.length > 0 && !s.startsWith('[object') ? s : undefined
}

/** A relay's HRW score for a node: sha256(`client|relay`), first 8 bytes big-endian. */
export function rendezvousScore(clientKey: string, relay: string): bigint {
  const d = sha256(utf8ToBytes(`${clientKey}|${relay}`))
  let v = 0n
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(d[i]!)
  return v
}

/** `relays` sorted by HRW score for `clientKey`, highest first; ties fall back to address order. */
export function orderRelaysByRendezvous(clientKey: string, relays: readonly string[]): string[] {
  const scored = relays.map((addr) => ({ addr, score: rendezvousScore(clientKey, relayKey(addr)) }))
  scored.sort((a, b) => (a.score === b.score ? (a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0) : a.score > b.score ? -1 : 1))
  return scored.map((s) => s.addr)
}

/** The relay list in this node's own order; the given order when the key is unreadable or there is one relay. */
export function orderRelaysForClient(privateKey: unknown, relays: readonly string[]): string[] {
  const clientKey = clientKeyFromPrivateKey(privateKey)
  if (clientKey === undefined || relays.length < 2) return [...relays]
  return orderRelaysByRendezvous(clientKey, relays)
}
