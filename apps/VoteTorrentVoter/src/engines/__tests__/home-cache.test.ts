import AsyncStorage from '@react-native-async-storage/async-storage';
import {HOME_CACHE_KEY, readHomeSnapshot, writeHomeSnapshot, writeHomeSnapshotVote} from '../home-cache';

const election = {id: 'e1', title: 'City Election', lifecycleState: 'Voting'} as never;

describe('home-cache (Home while connecting)', () => {
	beforeEach(async () => {
		await AsyncStorage.clear();
	});

	it('keeps one network snapshot and never answers for another network', async () => {
		await writeHomeSnapshot('net-a', election, {state: 'sent'}, 1000);
		expect(await readHomeSnapshot('net-a')).toEqual({networkHash: 'net-a', election, savedVote: {state: 'sent'}, savedAt: 1000});
		expect(await readHomeSnapshot('net-b')).toBeUndefined();
		expect(await readHomeSnapshot(undefined)).toBeUndefined();
	});

	it('keeps the saved-vote line across an election-only write for the same election, and updates it alone', async () => {
		await writeHomeSnapshot('net-a', election, {state: 'saved', revisionKnown: true}, 1000);
		await writeHomeSnapshot('net-a', election, undefined, 2000);
		expect((await readHomeSnapshot('net-a'))!.savedVote).toEqual({state: 'saved', revisionKnown: true});
		await writeHomeSnapshotVote('net-a', 'e1', {state: 'sent'});
		const snap = await readHomeSnapshot('net-a');
		expect(snap!.savedVote).toEqual({state: 'sent'});
		expect(snap!.savedAt).toBe(2000);
		await writeHomeSnapshotVote('net-a', 'other-election', {state: 'none'});
		expect((await readHomeSnapshot('net-a'))!.savedVote).toEqual({state: 'sent'});
	});

	it('a corrupt or foreign-shaped record reads as no snapshot, and a missing hash writes nothing', async () => {
		await AsyncStorage.setItem(HOME_CACHE_KEY, '{nope');
		expect(await readHomeSnapshot('net-a')).toBeUndefined();
		await AsyncStorage.setItem(HOME_CACHE_KEY, JSON.stringify({networkHash: 'net-a', savedAt: 1, election: {id: 1}}));
		expect(await readHomeSnapshot('net-a')).toBeUndefined();
		await AsyncStorage.clear();
		await writeHomeSnapshot(undefined, election);
		expect(await AsyncStorage.getItem(HOME_CACHE_KEY)).toBeNull();
	});
});
