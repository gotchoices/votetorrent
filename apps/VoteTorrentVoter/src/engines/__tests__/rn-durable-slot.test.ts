/**
 * The Voter's node-local stores over AsyncStorage, run against cadre-core's REAL persistent classes and the
 * AsyncStorage jest mock this app's config maps.
 *
 * Run 2026-12-08: the Voter passed no strand network state store, so a restarted Voter's strand node started
 * with an empty FRET table and a relays-only launch seed, and re-attaches took 27 s to never on phones. The
 * store must survive a reopen, keep the Authority's key scheme under the Voter's own scope, and must REJECT an
 * unreadable slot rather than open empty (an empty open would snapshot-write over an intact table on the next
 * save; cadre-core's fault/absent contract).
 *
 * WHY THE PACKAGE ROOT IS NARROWED (as the Authority's owner-trust-store.spec.ts): the @serfab/cadre-core root
 * pulls in the whole libp2p graph, which this config cannot load. The two leaf modules these stores need load
 * standalone, so the mock serves exactly those.
 */
// Virtual: the root's exports map is import-only, which this CJS resolver cannot follow at all.
jest.mock(
	'@serfab/cadre-core',
	() => ({
		...jest.requireActual('../../../node_modules/@serfab/cadre-core/dist/trusted-owner-store.js'),
		...jest.requireActual('../../../node_modules/@serfab/cadre-core/dist/strand-network-state.js'),
	}),
	{ virtual: true },
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { PersistentStrandNetworkStateStore, type StrandNetworkStateStore } from '@serfab/cadre-core';
import { openStrandNetworkState, openTrustedOwnerStore } from '../rn-durable-slot';

const PARTY = 'votetorrent';
/** The Voter provider's CADRE_STORE_SCOPE. */
const VOTER_SCOPE = 'votetorrent-voter-cadre-node';
/** The Authority provider's scope: a second app on the same phone must never read the Voter's table. */
const AUTHORITY_SCOPE = 'votetorrent-cadre-node';
const SLOT_KEY = `@votetorrent/strandNetworkState/${VOTER_SCOPE}/${PARTY}`;
const STRAND = 'a1b2c3d4e5f60718';

type SavedState = Parameters<StrandNetworkStateStore['save']>[1];

/**
 * A db-p2p-shaped saved state, cut down: the store treats it as opaque past "an object with a numeric
 * version", so the FRET entries carry only an id (a real one also carries a coordinate and an address record).
 */
function savedState(peers: string[]): SavedState {
	return {
		version: 1,
		networkHighWaterMark: peers.length + 1,
		lastConnectedTimestamp: 1_765_000_000_000,
		consecutiveIsolatedSessions: 0,
		fretTable: { v: 1, peerId: 'self', timestamp: 1_765_000_000_000, entries: peers.map((id) => ({ id })) },
		servingPeers: peers,
	} as unknown as SavedState;
}

describe('Voter strand network state over the AsyncStorage slot', () => {
	beforeEach(async () => {
		await AsyncStorage.clear();
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('SNS-1 opens empty on a cold AsyncStorage, scoped to the party, and is the real persistent class', async () => {
		const store = await openStrandNetworkState(PARTY, VOTER_SCOPE);
		expect(store).toBeInstanceOf(PersistentStrandNetworkStateStore);
		expect(store.partyId).toBe(PARTY);
		expect(store.load(STRAND)).toBeUndefined();
	});

	it('SNS-2 a saved routing table is back after the store is reopened (a restart), under the Voter-scoped key', async () => {
		const first = await openStrandNetworkState(PARTY, VOTER_SCOPE);
		await first.save(STRAND, savedState(['peer-a', 'peer-b']));
		expect(typeof (await AsyncStorage.getItem(SLOT_KEY))).toBe('string');

		const second = await openStrandNetworkState(PARTY, VOTER_SCOPE);
		expect(second.load(STRAND)).toEqual(savedState(['peer-a', 'peer-b']));
	});

	it('SNS-3 the Authority scope and the trusted-owner slot never see the Voter table', async () => {
		const voter = await openStrandNetworkState(PARTY, VOTER_SCOPE);
		await voter.save(STRAND, savedState(['peer-a']));

		const authority = await openStrandNetworkState(PARTY, AUTHORITY_SCOPE);
		expect(authority.load(STRAND)).toBeUndefined();
		// The trusted-owner anchor shares the scope but not the key.
		const owners = await openTrustedOwnerStore(PARTY, VOTER_SCOPE);
		expect(owners.all().size).toBe(0);
		expect((await AsyncStorage.getAllKeys()).filter((k) => k.startsWith('@votetorrent/strandNetworkState/'))).toEqual([SLOT_KEY]);
	});

	it('SNS-4 rejects when AsyncStorage cannot be read, instead of opening an empty table', async () => {
		jest.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('planted-io'));
		await expect(openStrandNetworkState(PARTY, VOTER_SCOPE)).rejects.toThrow('planted-io');
	});

	it('SNS-5 an entry without a numeric version is dropped at open and its siblings kept', async () => {
		const first = await openStrandNetworkState(PARTY, VOTER_SCOPE);
		await first.save(STRAND, savedState(['peer-a']));
		const raw = JSON.parse((await AsyncStorage.getItem(SLOT_KEY)) as string);
		raw.strands.broken = { version: 'one' };
		await AsyncStorage.setItem(SLOT_KEY, JSON.stringify(raw));

		const second = await openStrandNetworkState(PARTY, VOTER_SCOPE);
		expect(second.load('broken')).toBeUndefined();
		expect(second.load(STRAND)).toEqual(savedState(['peer-a']));
	});
});
