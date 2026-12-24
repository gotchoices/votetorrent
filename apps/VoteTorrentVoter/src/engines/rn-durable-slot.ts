/**
 * A cadre-core `DurableSlot` over AsyncStorage, and the three node-local stores a joined voter
 * needs to survive a restart (spike 100; the strand network state since run 2026-12-08).
 *
 * WHY. A voter joins the authority's cadre by redeeming a cadre invitation, which pins the
 * invitation's owner keys into the node's trusted-owner ANCHOR. Without an injected store that
 * anchor is in-memory: measured on real CadreNodes (spike 100 `product-join.ts`,
 * TRUST_STORE=memory), a restarted voter held 0 anchored owners and could no longer verify its
 * own admission row. The bootstrap-peer store keeps the dial target the redemption retained
 * (cadre-core `retainDialTarget`) for the cold-start reconcile. Both are NON-replicated and
 * per-party; nothing in either is secret.
 *
 * The strand network state is each strand node's saved FRET routing table (every entry carries
 * the peer's signed address record) plus the peers it saw serving the strand. db-p2p re-imports
 * it when the strand node is next built, and cadre-core's strand redial loop dials the members it
 * names. Without it a restarted voter's strand node knows only its launch seed, which right after
 * a restart is the relays alone: an edge reader is in no cohort, so nothing dials it in, and
 * phone re-attaches took 27 s to never (run 2026-12-08). The Authority has passed this store
 * since cadre-core 1.9.0.
 *
 * Copied from the Authority's `engines/rn-durable-slot.ts` (itself adapted from sereus-chat).
 *
 * THE FAULT/ABSENT DISTINCTION IS LOAD-BEARING (cadre-core's own contract). `undefined` means
 * "cold start, nothing was ever written", and the caller then snapshot-writes the whole record.
 * So a read that FAILS must throw. It must never be caught into `undefined`, or a transient
 * AsyncStorage error would destroy an intact anchor on the next save.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
	PersistentBootstrapPeerStore,
	PersistentStrandNetworkStateStore,
	PersistentTrustedOwnerStore,
	type BootstrapPeerStore,
	type DurableSlot,
	type StrandNetworkStateStore,
	type TrustedOwnerStore,
} from '@serfab/cadre-core';

export class AsyncStorageDurableSlot implements DurableSlot {
	constructor(private readonly key: string) {}

	async load(): Promise<string | undefined> {
		// A rejection propagates on purpose (see header): absence is `null` from a RESOLVED call.
		const raw = await AsyncStorage.getItem(this.key);
		return raw ?? undefined;
	}

	async save(text: string): Promise<void> {
		await AsyncStorage.setItem(this.key, text);
	}
}

/** The voter node's trusted-owner anchor, namespaced by store scope and party. */
export async function openTrustedOwnerStore(partyId: string, scope: string): Promise<TrustedOwnerStore> {
	return PersistentTrustedOwnerStore.open(new AsyncStorageDurableSlot(`@votetorrent/trustedOwners/${scope}/${partyId}`), partyId);
}

/** The voter node's cold-start bootstrap-peer store, namespaced like the anchor. */
export async function openBootstrapPeerStore(partyId: string, scope: string): Promise<BootstrapPeerStore> {
	return PersistentBootstrapPeerStore.open(new AsyncStorageDurableSlot(`@votetorrent/bootstrapPeers/${scope}/${partyId}`), partyId);
}

/**
 * All three openers are `async` so that a synchronous throw (e.g. a store class missing from a stubbed
 * cadre-core) still arrives as a REJECTION, which CadreNodeProvider's `.catch` degrades to the in-memory
 * default instead of failing boot.
 *
 * The voter node's strand network state (every strand's saved routing table), namespaced by store
 * scope and party like the other two. The same key scheme as the Authority's, so two nodes on one
 * device (two apps, or an app and a proof runner) never share one as long as their scopes differ.
 */
export async function openStrandNetworkState(partyId: string, scope: string): Promise<StrandNetworkStateStore> {
	return PersistentStrandNetworkStateStore.open(new AsyncStorageDurableSlot(`@votetorrent/strandNetworkState/${scope}/${partyId}`), partyId);
}
