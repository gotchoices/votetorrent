/**
 * results-publish.test.ts — the one Publish gate for every result (zero votes included) and the late-vote check
 * that syncs and counts again before anything is signed (user decisions 2026-12-08).
 */
import {
	checkForLateVotes,
	LATE_VOTE_SYNC_TIMEOUT_MS,
	resultsPublishGate,
	timelineEventMs,
	type TalliedResults,
} from "../results-publish";

const V = Date.UTC(2026, 11, 8, 9, 8); // 14:53 NPT, the run's Validation start

describe("timelineEventMs", () => {
	it("reads a stored epoch-ms event, and ISO text defensively", () => {
		expect(timelineEventMs({ validation: V }, "validation")).toBe(V);
		expect(timelineEventMs({ validation: new Date(V).toISOString() }, "validation")).toBe(V);
	});

	it("is undefined for a missing, unreadable or non-positive event, or no timeline", () => {
		expect(timelineEventMs({}, "validation")).toBeUndefined();
		expect(timelineEventMs({ validation: "not a date" }, "validation")).toBeUndefined();
		expect(timelineEventMs({ validation: 0 }, "validation")).toBeUndefined();
		expect(timelineEventMs({ validation: Number.NaN }, "validation")).toBeUndefined();
		expect(timelineEventMs(undefined, "validation")).toBeUndefined();
		expect(timelineEventMs(null, "validation")).toBeUndefined();
	});
});

describe("resultsPublishGate", () => {
	it("opens only at or after the Validation start, with the count covering this device's blocks", () => {
		expect(resultsPublishGate({ validationStartsMs: V, now: V, coverageReady: true })).toEqual({ kind: "ready" });
		expect(resultsPublishGate({ validationStartsMs: V, now: V + 60_000, coverageReady: true })).toEqual({ kind: "ready" });
	});

	it("stays locked during Tallying, saying when it opens", () => {
		expect(resultsPublishGate({ validationStartsMs: V, now: V - 1, coverageReady: true })).toEqual({
			kind: "too-early",
			validationStartsMs: V,
		});
	});

	it("never opens blind: no Validation start is its own refusal", () => {
		expect(resultsPublishGate({ validationStartsMs: undefined, now: V, coverageReady: true })).toEqual({ kind: "no-timeline" });
	});

	it("waits while blocks or voter rows are still arriving", () => {
		expect(resultsPublishGate({ validationStartsMs: V, now: V, coverageReady: false })).toEqual({ kind: "blocks-arriving" });
	});
});

describe("checkForLateVotes", () => {
	const SHOWN = {
		status: "tallied",
		electionId: "election-1",
		revision: 1,
		threshold: 2,
		keyholdersUsed: 2,
		blockCount: 1,
		totals: { blocks: 1, entries: 3, valid: 3, invalid: 0, excluded: 0, undecryptable: 0 },
		ballots: [],
		tallyRoot: "root-1",
		blockRoot: "blocks-1",
		tally: { root: "root-1" },
	} as unknown as TalliedResults;
	const COVERAGE = { blocks: 1, declaredEntries: 3, voterRows: 3, complete: true };

	function engines(opts: { recount?: unknown; syncCoverage?: () => Promise<unknown>; published?: unknown; coverage?: unknown } = {}) {
		const calls: string[] = [];
		let coverageCalls = 0;
		const publication = {
			blockCoverage: jest.fn(async () => {
				coverageCalls += 1;
				calls.push(coverageCalls === 1 ? "sync" : "coverage");
				if (coverageCalls === 1 && opts.syncCoverage) return opts.syncCoverage();
				return opts.coverage ?? COVERAGE;
			}),
			readPublishedTally: jest.fn(async () => opts.published ?? null),
		};
		const results = {
			getElectionResults: jest.fn(async () => {
				calls.push("recount");
				return opts.recount ?? SHOWN;
			}),
		};
		const getEngine = jest.fn(async (name: string) => {
			if (name === "tallyPublication") return publication;
			if (name === "electionResults") return results;
			throw new Error(`unexpected engine ${name}`);
		}) as unknown as <T>(name: string) => Promise<T>;
		return { getEngine, publication, results, calls };
	}

	beforeEach(() => {
		jest.spyOn(console, "warn").mockImplementation(() => undefined);
	});
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("syncs the vote tables first, then counts again, and is unchanged when the recount is the same", async () => {
		const e = engines();
		const out = await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach: "online" });
		expect(out).toEqual({ kind: "unchanged", results: SHOWN });
		expect(e.calls).toEqual(["sync", "recount", "coverage"]);
		expect(e.publication.blockCoverage).toHaveBeenNthCalledWith(1, "election-1", 1);
		expect(e.results.getElectionResults).toHaveBeenCalledWith("election-1");
	});

	it("bounds the sync by 30-60 s", () => {
		expect(LATE_VOTE_SYNC_TIMEOUT_MS).toBeGreaterThanOrEqual(30_000);
		expect(LATE_VOTE_SYNC_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
	});

	it("is unchanged for a zero count too: zero goes through the same check", async () => {
		const zero = { ...SHOWN, blockCount: 0, tallyRoot: "empty", blockRoot: "empty-blocks" } as TalliedResults;
		const e = engines({ recount: zero, coverage: { blocks: 0, declaredEntries: 0, voterRows: 0, complete: true } });
		expect(await checkForLateVotes({ getEngine: e.getEngine, shown: zero, reach: "online" })).toEqual({ kind: "unchanged", results: zero });
	});

	it("refuses before reading when this phone reaches nobody, or only the relays", async () => {
		for (const reach of ["offline", "no-peers"] as const) {
			const e = engines();
			expect(await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach })).toEqual({ kind: "unreachable" });
			expect(e.calls).toEqual([]);
		}
	});

	it("is unreachable when the sync read fails, and never counts again", async () => {
		const e = engines({ syncCoverage: async () => Promise.reject(new Error("Missing block")) });
		expect(await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach: "online" })).toEqual({ kind: "unreachable" });
		expect(e.results.getElectionResults).not.toHaveBeenCalled();
	});

	it("is unreachable when the sync times out, and never counts again", async () => {
		const e = engines({ syncCoverage: () => new Promise(() => undefined) });
		const out = await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach: "online", timeoutMs: 20 });
		expect(out).toEqual({ kind: "unreachable" });
		expect(e.results.getElectionResults).not.toHaveBeenCalled();
	});

	it("reports a new count (more blocks, a different root) as changed, with its publication state", async () => {
		const newer = { ...SHOWN, blockCount: 2, tallyRoot: "root-2", blockRoot: "blocks-2" } as TalliedResults;
		const coverage = { blocks: 2, declaredEntries: 6, voterRows: 6, complete: true };
		const e = engines({ recount: newer, coverage });
		const out = await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach: "online", now: () => V });
		expect(out).toEqual({ kind: "changed", results: newer, publication: { kind: "unpublished", coverage }, computedAt: V });
	});

	it("reports the same block count with a different root as changed", async () => {
		const e = engines({ recount: { ...SHOWN, tallyRoot: "root-other" } });
		expect((await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach: "online" })).kind).toBe("changed");
	});

	it("reports a recount whose voter rows are still arriving as changed (never publishes a half-arrived block)", async () => {
		const e = engines({ coverage: { blocks: 1, declaredEntries: 3, voterRows: 2, complete: false } });
		expect((await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach: "online" })).kind).toBe("changed");
	});

	it("reports a count published meanwhile as changed, so nothing is written over it", async () => {
		const e = engines({ published: { blockCount: 1, tallyRoot: "root-1" } });
		const out = await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach: "online" });
		expect(out.kind).toBe("changed");
		expect(out.kind === "changed" && out.publication.kind).toBe("published");
	});

	it("is recount-failed when the recount is not a tally", async () => {
		const e = engines({ recount: { status: "unavailable", electionId: "election-1", reason: "read-failed", detail: "x" } });
		expect(await checkForLateVotes({ getEngine: e.getEngine, shown: SHOWN, reach: "online" })).toEqual({ kind: "recount-failed" });
	});
});
