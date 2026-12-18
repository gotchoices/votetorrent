/**
 * results-publish.ts — when the officer may publish an election's count, and the late-vote check that runs before
 * the count is signed (user decisions 2026-12-08). The Results screen owns the dialogs and the signing.
 *
 * ONE rule for every result, a count of zero votes included (it publishes and certifies like any other:
 * vote-engine tally-publication.spec.ts / election-certification.spec.ts). Publish is enabled only when:
 *   - the count is 'tallied', which already means the required keyholders released their shares (below);
 *   - the count covers exactly the vote blocks this device holds, each with all its voter rows (BlockCoverage);
 *   - the revision's Validation phase has started. During Tallying, vote blocks may still be replicating to this
 *     phone, and a published tally can never be replaced (schema: ElectionTally.NoUpdate), so a block that
 *     arrived after an early publish would be left out for good. No Validation start known (the route carried no
 *     timeline) keeps Publish locked: it is never opened blind.
 *
 * Keys released: the results engine reports `status: 'tallied'` only after KeyReleaseEngine.getKeyReleaseStatus
 * says 'reconstructable' (key-release-evaluator.ts rule 8: at least ElectionKey.Threshold accepted releases, each
 * signature-checked and validated against the DKG commitments, with Threshold equal to the current revision's
 * KeyholderThreshold) AND reconstructGroupSecret rebuilt the key from at least that many valid shares and matched
 * the published JointPublicKey (election-results-engine.ts getElectionResults, crypto/dkg.ts). Fewer shares give
 * 'awaiting-keys' or 'unavailable: insufficient-shares', never 'tallied'. The schema backs it on insert:
 * ElectionTally.KeysReleased refuses the row unless count(KeyholderShareRelease) >= ElectionKey.Threshold. So the
 * screen needs no separate threshold check.
 *
 * The late-vote check (checkForLateVotes), run after the officer confirms and BEFORE anything is signed:
 *   1. Sync. The strand has no separate sync call for app tables: cadre-core's StrandDatabase offers reads, writes
 *      and watchTables; CadreNode.forceStrandPoll polls the control database's strand rows, not table data; and
 *      the Optimystic plugin's own table pull (pullEveryTree, its materialized-view follower's) is private. What it
 *      does instead is pull on read: every non-committed read of an Optimystic table first refreshes that table's
 *      trees from the network (quereus-plugin-optimystic runQuery -> refreshLive -> Collection.update(), which reads
 *      the collection's log ends from the cohort and drops the cached blocks other writers changed). So the sync is
 *      a read of both vote tables, TallyPublicationEngine.blockCoverage (a count over App.VoteBlock joined to
 *      App.VoteBlockVoter), bounded by LATE_VOTE_SYNC_TIMEOUT_MS. A phone with no connection, or one that reaches
 *      only the relays (NetworkReach 'offline' / 'no-peers'), can only read what it already holds, so the check
 *      refuses before reading. Read-only: no write, no signer and no vault, so no biometric prompt. It is NOT the
 *      officer's Peer Sync (attach-peer-sync-binding.ts), which takes in and signs registration and association
 *      items.
 *   2. Recount (ElectionResultsEngine.getElectionResults, whose reads pull again) and read the publication state.
 *   3. Publish only when the recount has the same block count, tally root and block root as the count on screen,
 *      covers every block on this device, and nothing is published yet. Otherwise the screen shows the new count
 *      and the officer checks it and presses Publish again.
 */
import type {
	BlockCoverage,
	ElectionResults,
	ElectionResultsEngine,
	PublishedTally,
	TallyPublicationEngine,
} from "@votetorrent/vote-engine/rn";
import type { NetworkReach } from "../../engines/network-reach";

export type TalliedResults = Extract<ElectionResults, { status: "tallied" }>;

export type GetEngine = <T>(name: string) => Promise<T>;

/** 'unknown': nothing to read yet (not tallied) or the published tally could not be read. */
export type Publication =
	| { kind: "unknown" }
	| { kind: "published"; published: PublishedTally }
	| { kind: "unpublished"; coverage: BlockCoverage };

export async function readPublication(getEngine: GetEngine, results: ElectionResults): Promise<Publication> {
	if (results.status !== "tallied") return { kind: "unknown" };
	try {
		const engine = await getEngine<TallyPublicationEngine>("tallyPublication");
		const published = await engine.readPublishedTally(results.electionId, results.revision, results.tally);
		if (published !== null) return { kind: "published", published };
		return { kind: "unpublished", coverage: await engine.blockCoverage(results.electionId, results.revision) };
	} catch {
		return { kind: "unknown" };
	}
}

/** The count covers exactly the blocks this device holds, and every one of them has all its voter rows. */
export function coversDeviceBlocks(tallied: TalliedResults, publication: Publication): boolean {
	return (
		publication.kind === "unpublished" && publication.coverage.complete && publication.coverage.blocks === tallied.blockCount
	);
}

/** A timeline event as epoch ms. The timeline stores numbers (ms); ISO text is accepted defensively. */
export function timelineEventMs(timeline: unknown, event: string): number | undefined {
	if (timeline === null || typeof timeline !== "object") return undefined;
	const raw = (timeline as Record<string, unknown>)[event];
	if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : undefined;
	if (typeof raw === "string") {
		const ms = Date.parse(raw);
		return Number.isFinite(ms) ? ms : undefined;
	}
	return undefined;
}

export type PublishGate =
	/** the route carried no Validation start: Publish is never opened blind */
	| { kind: "no-timeline" }
	/** Tallying is still running: vote blocks may still arrive */
	| { kind: "too-early"; validationStartsMs: number }
	/** a block, or a block's voter rows, reached this device after the count: count again first */
	| { kind: "blocks-arriving" }
	| { kind: "ready" };

/** The gate for a tallied, unpublished count (zero blocks or more); the officer check is the screen's. */
export function resultsPublishGate(input: {
	validationStartsMs: number | undefined;
	now: number;
	/** coversDeviceBlocks() */
	coverageReady: boolean;
}): PublishGate {
	const { validationStartsMs, now, coverageReady } = input;
	if (validationStartsMs === undefined) return { kind: "no-timeline" };
	if (now < validationStartsMs) return { kind: "too-early", validationStartsMs };
	if (!coverageReady) return { kind: "blocks-arriving" };
	return { kind: "ready" };
}

/** How long the sync may take before the publish is abandoned. */
export const LATE_VOTE_SYNC_TIMEOUT_MS = 45_000;

export class LateVoteSyncTimeout extends Error {
	constructor(ms: number) {
		super(`late-vote sync took longer than ${ms} ms`);
		this.name = "LateVoteSyncTimeout";
	}
}

/** `work`, or a LateVoteSyncTimeout after `ms`. The work itself is not cancelled; its result is ignored. */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new LateVoteSyncTimeout(ms)), ms);
	});
	return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/** Same count: the same blocks (count and block root) give the same tally (tally root). */
export function sameCount(a: TalliedResults, b: TalliedResults): boolean {
	return a.blockCount === b.blockCount && a.tallyRoot === b.tallyRoot && a.blockRoot === b.blockRoot;
}

export type LateVoteCheck =
	/** nothing new: publish `results` (the same tree as the count on screen) */
	| { kind: "unchanged"; results: TalliedResults }
	/** the recount differs, still has blocks arriving, or a count was published meanwhile: show it, publish nothing */
	| { kind: "changed"; results: ElectionResults; publication: Publication; computedAt: number }
	/** the member phones could not be reached, or the sync failed or timed out: publish nothing */
	| { kind: "unreachable" }
	/** the recount, or the publication read after it, failed: publish nothing */
	| { kind: "recount-failed" };

/** Sync, then recount, then compare with the count on screen (module doc). Never throws, never signs. */
export async function checkForLateVotes(input: {
	getEngine: GetEngine;
	shown: TalliedResults;
	reach: NetworkReach;
	timeoutMs?: number;
	now?: () => number;
}): Promise<LateVoteCheck> {
	const { getEngine, shown, reach, timeoutMs = LATE_VOTE_SYNC_TIMEOUT_MS, now = Date.now } = input;
	if (reach !== "online") return { kind: "unreachable" };

	try {
		const sync = (async () => {
			const engine = await getEngine<TallyPublicationEngine>("tallyPublication");
			await engine.blockCoverage(shown.electionId, shown.revision);
		})();
		await withTimeout(sync, timeoutMs);
	} catch (err) {
		console.warn("[results] late-vote sync failed:", err instanceof LateVoteSyncTimeout ? "timeout" : "error");
		return { kind: "unreachable" };
	}

	const computedAt = now();
	let fresh: ElectionResults;
	try {
		const engine = await getEngine<ElectionResultsEngine>("electionResults");
		fresh = await engine.getElectionResults(shown.electionId);
	} catch {
		return { kind: "recount-failed" };
	}
	if (fresh.status !== "tallied") {
		// The engine's reason code goes to the log only (as the screen's own count does).
		if (fresh.status === "unavailable") console.warn("[results] recount unavailable:", fresh.reason);
		return { kind: "recount-failed" };
	}
	const publication = await readPublication(getEngine, fresh);
	if (publication.kind === "unknown") return { kind: "recount-failed" };
	if (publication.kind === "unpublished" && coversDeviceBlocks(fresh, publication) && sameCount(fresh, shown)) {
		return { kind: "unchanged", results: fresh };
	}
	return { kind: "changed", results: fresh, publication, computedAt };
}
