/**
 * home-cache.ts — the last Home card this phone read, kept on the device so Home can show it while
 * the app reconnects to its network (tester item 1, 2026-11-28: "it stays at syncing for some time").
 *
 * Opening a joined network on a cold start waits for the node, the relay and the strand. Before this
 * cache the whole app sat behind a spinner for that wait. Now Home renders at once, shows this
 * snapshot marked as saved, and replaces it with the live read once the network is open.
 *
 * What is kept: the election card model (`VoterElection`: public election data the authority
 * published) and the saved-vote status line, for ONE network, the one last read. Never key material,
 * never a ballot choice: the status line says only none / saved / sent. The snapshot is display-only
 * and never an input to a decision (the live read always replaces it, and Home disables the card's
 * actions while it shows the snapshot).
 *
 * Every read and write is best effort: a failure reads as "no snapshot" and is never surfaced.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import type {VoterElection} from '@votetorrent/workflows/voter';
import type {SavedVoteStatus} from './saved-vote-status';

/** Persisted on-device key. Renaming it drops every install's snapshot (harmless: it refills). */
export const HOME_CACHE_KEY = '@votetorrent/voterHomeSnapshot';

export interface HomeSnapshot {
	networkHash: string;
	election: VoterElection;
	savedVote?: SavedVoteStatus;
	/** When the snapshot was read (ms since epoch), shown as "saved at". */
	savedAt: number;
}

function isSnapshot(value: unknown): value is HomeSnapshot {
	const v = value as Partial<HomeSnapshot> | null;
	const e = v?.election as Partial<VoterElection> | undefined;
	return (
		typeof v?.networkHash === 'string' &&
		typeof v.savedAt === 'number' &&
		typeof e?.id === 'string' &&
		typeof e.title === 'string' &&
		typeof e.lifecycleState === 'string'
	);
}

/** The snapshot for `networkHash`, or undefined (none, another network's, or unreadable). */
export async function readHomeSnapshot(networkHash: string | undefined): Promise<HomeSnapshot | undefined> {
	if (!networkHash) return undefined;
	try {
		const raw = await AsyncStorage.getItem(HOME_CACHE_KEY);
		if (!raw) return undefined;
		const parsed: unknown = JSON.parse(raw);
		return isSnapshot(parsed) && parsed.networkHash === networkHash ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Replaces the snapshot. `savedVote` is kept from the stored snapshot when this write has none and
 * the election is the same, so the election read and the status read can land in either order.
 */
export async function writeHomeSnapshot(
	networkHash: string | undefined,
	election: VoterElection,
	savedVote?: SavedVoteStatus,
	now: number = Date.now(),
): Promise<void> {
	if (!networkHash) return;
	try {
		let keptVote = savedVote;
		if (keptVote === undefined) {
			const prior = await readHomeSnapshot(networkHash);
			if (prior && prior.election.id === election.id) keptVote = prior.savedVote;
		}
		const snapshot: HomeSnapshot = {networkHash, election, savedAt: now, ...(keptVote ? {savedVote: keptVote} : {})};
		await AsyncStorage.setItem(HOME_CACHE_KEY, JSON.stringify(snapshot));
	} catch {
		// Best effort: a lost snapshot only means Home shows "connecting" without a card next time.
	}
}

/** Updates only the saved-vote line of the stored snapshot for this network and election. */
export async function writeHomeSnapshotVote(networkHash: string | undefined, electionId: string, savedVote: SavedVoteStatus): Promise<void> {
	const prior = await readHomeSnapshot(networkHash);
	if (!prior || prior.election.id !== electionId) return;
	await writeHomeSnapshot(networkHash, prior.election, savedVote, prior.savedAt);
}
