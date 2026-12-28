/**
 * strand-relay-seed.ts — feeds a network's relays into its strand's bootstrap seed.
 *
 * The relays entered on Add Network are stored in `Network.Relays` and in the network's reference
 * (`NetworkReference.relays`). Before this module they reached nothing: `addStrand` takes no relay
 * or bootstrap option (cadre-core 1.24's `StrandConfig` has none), and the node's own
 * `network.relayAddrs` is fixed at node construction and shared by every network.
 *
 * cadre-core 1.24's per-strand route is `CadreNode.recordCarriedStrandAddrs(strandId, addrs)`: the
 * addresses join the strand's cross-party discovery seed (`resolveCohortSeed`), which every launch
 * and resume of THAT strand hands its strand node as `bootstrapNodes`. Scoped to one strand, it
 * never seeds another strand or the control peer store. Entries must name a peer (`/p2p/<id>`);
 * cadre-core drops one that does not. A list that names a peer REPLACES the strand's earlier one,
 * so the relays are merged with whatever is already carried rather than written over it.
 *
 * STALE RELAYS ARE DROPPED. A carried bare address of a relay (a peer a carried `.../p2p-circuit/...`
 * address goes through) is dropped once the network lists no address for that peer. Circuit addresses
 * and other peers' bare addresses (a listening member's own address, carried by a formation) are kept
 * (withoutStaleRelays). A relay the network replaced, kept, stays a bootstrap peer that never answers, and Optimystic will not rule a block absent while one is unheard: measured on the
 * host 2026-12-21, a network whose officer still carried a dead loopback relay after a network
 * revision let voters join but refused their registration (`AuthorityIntakePolicy is unavailable
 * (cohort-unreachable)`) until the entry was removed by hand.
 *
 * NOT ON A FOUNDING CREATE. A founder normally launches with no seed and commits alone. Given a
 * seed it cannot hear (a relay that is down, offline, or a typo'd peer id), the founder cannot
 * create its catalog: Optimystic will not rule a block absent while a configured bootstrap peer is
 * unheard. Measured on the host (vote-engine's two-node harness, cadre-core 1.24 / optimystic 1.29,
 * 2026-11-23): the first strand a process founds with an unreachable seed was not writable after
 * 60 s (2 of 2 runs), where the same open with no seed, or with a reachable seed, took ~2.2-2.4 s.
 * That is the network-create hang this seed must never reintroduce. So only a RE-ATTACH carries
 * relays: `NetworksEngine.open` passes the stored ones on a cache miss (a cold reopen), while
 * create, import and join pass none. The `founding` guard below is a second line for a caller that
 * ever passes relays to a create.
 *
 * NOT MEASURED: a cold reopen whose relay is unreachable. The founder's blocks are local by then,
 * so no absence ruling should wait on the seed, but no host run has shown it yet.
 *
 * Fail-soft: a failed seed write is logged with a closed token and the open goes on unseeded.
 * Logs carry counts and closed tokens only, never an address or a network hash.
 */
import { sanitizeRelayAddresses } from '@votetorrent/vote-core'
import { relayKey } from './relay-order.js'

/** The part of `CadreNode` this module calls. Optional so test fakes without it stay valid. */
export interface StrandSeedHost {
  getCarriedStrandAddrs?(strandId: string): string[]
  recordCarriedStrandAddrs?(strandId: string, addrs: readonly string[]): Promise<void>
}

/** What happened to the relays, as a closed token for the factory's attach log. */
export type RelaySeedOutcome = 'seeded' | 'no-relays' | 'founding-skipped' | 'unsupported' | 'failed'

/** Trimmed, non-empty, de-duplicated, in the order given. */
export function normalizeRelaySeed(relays: readonly string[] | undefined): string[] {
  // Repairs as well as normalizes: whitespace anywhere is stripped and an address whose /p2p/ id is
  // still not a base58 peer id is dropped (vote-core sanitizeRelayAddresses). A relay stored with a
  // space inside its peer id made every reopen throw "Non-base58btc character" in Optimystic's
  // bootstrap planning, so the network could never open again (Samsung M16, 2026-11-28).
  return sanitizeRelayAddresses(relays)
}

const CIRCUIT_HOP = /\/p2p\/([^/]+)\/p2p-circuit(?:\/|$)/g

/**
 * The carried list less the relays the network no longer lists. A bare carried address is dropped when
 * its peer is a relay (a carried circuit address goes through it) and the network lists no address for
 * that peer now. Circuit addresses, a relay the network still lists (at any address: the peer is heard
 * by id), and the bare address of any other peer (a listening member's own, carried by a formation) are
 * kept.
 */
export function withoutStaleRelays(carried: readonly string[], seed: readonly string[]): string[] {
  const listed = new Set(seed.map(relayKey))
  const stale = new Set<string>()
  for (const addr of carried) for (const m of addr.matchAll(CIRCUIT_HOP)) if (!listed.has(m[1]!)) stale.add(m[1]!)
  return carried.filter((addr) => addr.includes('/p2p-circuit') || !stale.has(relayKey(addr)))
}

/**
 * Merge `relays` into `strandId`'s carried seed before the strand launches. Never throws.
 *
 * @param founding true for the open a founding window was installed for (`NetworksEngine.create`).
 */
export async function seedStrandWithRelays(
  node: StrandSeedHost,
  strandId: string,
  relays: readonly string[] | undefined,
  founding: boolean,
): Promise<RelaySeedOutcome> {
  const seed = normalizeRelaySeed(relays)
  if (seed.length === 0) return 'no-relays'
  if (founding) return 'founding-skipped'
  if (typeof node.recordCarriedStrandAddrs !== 'function') return 'unsupported'
  try {
    // The carried list is sanitized too: it is rebuilt from earlier seeds, which may predate the repair.
    const carried = sanitizeRelayAddresses(typeof node.getCarriedStrandAddrs === 'function' ? node.getCarriedStrandAddrs(strandId) : [])
    const kept = withoutStaleRelays(carried, seed)
    const merged = [...kept, ...seed.filter((addr) => !kept.includes(addr))]
    await node.recordCarriedStrandAddrs(strandId, merged)
    return 'seeded'
  } catch {
    console.warn('[strand-factory] relay seed not recorded', { reason: 'record-failed' })
    return 'failed'
  }
}
