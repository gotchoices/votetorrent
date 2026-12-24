/**
 * ElectionResultsScreen.test.tsx — the results screen renders each ElectionResultsEngine outcome, recomputes on
 * Refresh, and resolves its engine as 'electionResults'. The engine itself is covered by vote-engine's
 * election-results.spec.ts.
 *
 * Publishing (the officer-signed ElectionTally row, engine 'tallyPublication', covered by vote-engine's
 * tally-publication.spec.ts): who sees Publish, when it is enabled, the confirm-then-sign order, each refused
 * outcome's copy, the published card's three verdicts, and the background recount on a strand change.
 *
 * User decisions 2026-12-08: one gate for every result (zero votes included), open only once Validation has
 * started; and Publish syncs + counts again before signing, publishing only an unchanged count
 * (results-publish.ts, unit-tested in results-publish.test.ts).
 */

import React from "react";
import renderer from "react-test-renderer";
import { Alert, Platform } from "react-native";

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");

jest.mock("react-native-safe-area-context", () => ({
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key),
	}),
}));

const mockGetEngine = jest.fn();
jest.mock("../../../providers/AppProvider", () => ({
	useApp: () => ({ getEngine: mockGetEngine }),
}));

jest.mock("@react-navigation/native", () => ({
	useTheme: () => ({
		colors: {
			primary: "p", background: "b", card: "c", text: "t", border: "bo", notification: "n",
			error: "e", textSecondary: "ts", important: "i", success: "s", accent: "a", warning: "w",
		},
	}),
	useFocusEffect: (cb: () => void | (() => void)) => {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const ReactLib = require("react");
		ReactLib.useEffect(() => cb(), []);
	},
	useRoute: () => ({ params: mockRouteParams }),
}));

// A Validation start long past: Publish's timeline gate is open unless a test says otherwise.
const VALIDATED = Date.UTC(2020, 0, 1);
const ROUTE = { electionId: "election-1", electionTitle: "Fruit poll", authorityId: "authority-1", validationStartsMs: VALIDATED };
let mockRouteParams: Record<string, unknown> = { ...ROUTE };

// The debounced network reach (NetworkReachProvider); outside a provider it reads 'online'.
let mockReach: "online" | "offline" | "no-peers" = "online";
jest.mock("../../../providers/network-reach-context", () => ({
	useNetworkReach: () => mockReach,
}));

// The officer gate: undefined scopes = not an officer of the authority (useCurrentOfficerScopes' contract).
let mockScopes: { scopes: string[] | undefined; loading: boolean } = { scopes: ["adm"], loading: false };
jest.mock("../../../hooks/useCurrentOfficerScopes", () => ({
	useCurrentOfficerScopes: (authorityId: string) => {
		mockScopesAuthorityIds.push(authorityId);
		return { ...mockScopes, refresh: () => undefined };
	},
}));
const mockScopesAuthorityIds: string[] = [];

// Captures the screen's strand-change subscription so a test can fire it.
const mockStrandSubs: Array<{ tables: readonly string[]; onChange: () => void; label: string }> = [];
jest.mock("../../../hooks/useStrandChanges", () => ({
	useStrandChanges: (tables: readonly string[], onChange: () => void, label: string) => {
		mockStrandSubs.push({ tables, onChange, label });
	},
}));

const mockHandleSigningError = jest.fn((_err: unknown) => ({ handled: false, message: undefined as string | undefined }));
jest.mock("../../../hooks/useDeviceSigningErrorHandler", () => ({
	useDeviceSigningErrorHandler: () => mockHandleSigningError,
}));

const mockSign = jest.fn(async (_d: Uint8Array) => ({ signature: "sig", signerKey: "02officer" }));
const mockCreateDeviceSigner = jest.fn(async (_name: string) => mockSign);
jest.mock("../../../engines/device-signer", () => ({
	createDeviceSigner: (name: string) => mockCreateDeviceSigner(name),
}));
let mockDeviceUser: unknown = { id: "officer-1", name: "Officer", activeKeys: [{ key: "02officer" }] };
jest.mock("../../../engines/device-user", () => ({
	getDeviceUser: async () => mockDeviceUser,
}));

// The background reminder's native side (results-ready-notice.ts): whether the app is on screen, and the post.
let mockForeground = true;
const mockPostAppNotice = jest.fn(async (_notice: unknown) => true);
jest.mock("@votetorrent/attestation-native", () => ({
	isAppInForeground: () => mockForeground,
	postAppNotice: (notice: unknown) => mockPostAppNotice(notice),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ElectionResultsScreen = require("../ElectionResultsScreen").default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { LATE_VOTE_SYNC_TIMEOUT_MS } = require("../results-publish") as { LATE_VOTE_SYNC_TIMEOUT_MS: number };
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { __resetResultsReadyNoticesForTests } = require("../results-ready-notice") as typeof import("../results-ready-notice");

const TALLIED = {
	status: "tallied",
	electionId: "election-1",
	revision: 1,
	threshold: 2,
	keyholdersUsed: 2,
	blockCount: 1,
	totals: { blocks: 1, entries: 3, valid: 3, invalid: 0, excluded: 0, undecryptable: 0, disputed: 0 },
	ballots: [
		{
			ballotId: "ballot-1",
			description: "Fruit poll",
			votes: 3,
			valid: 3,
			invalid: 0,
			excluded: 0,
			disputed: 0,
			questions: [
				{
					code: "Q1", title: "Favourite fruit", type: "select", counted: true, answered: 3, blank: 0,
					options: [
						{ code: "A", title: "Apple", count: 2 },
						{ code: "B", title: "Banana", count: 1 },
						{ code: "C", title: "Mango", count: 0 },
					],
				},
			],
		},
	],
	disputed: [],
	tallyRoot: "abcdef0123456789abcdef",
	blockRoot: "00",
	tally: {},
};

function textOf(tr: renderer.ReactTestRenderer, testID: string): string {
	const node = tr.root.findAll((n) => n.props.testID === testID && typeof n.type !== "string")[0];
	if (!node) throw new Error(`no ${testID}`);
	const parts: string[] = [];
	const walk = (x: any): void => {
		if (typeof x === "string") parts.push(x);
		else if (x && x.children) x.children.forEach(walk);
	};
	walk(node);
	return parts.join("");
}

const has = (tr: renderer.ReactTestRenderer, testID: string): boolean => tr.root.findAll((n) => n.props.testID === testID).length > 0;

const COVERAGE_OK = { blocks: 1, declaredEntries: 3, voterRows: 3, complete: true };

interface PublicationStub {
	published?: unknown;
	coverage?: unknown;
	publishOutcome?: unknown;
	/** thrown by publishElectionTally */
	publishThrows?: Error;
	/** getEngine('tallyPublication') rejects */
	unavailable?: boolean;
}

/** `results` may be a list: one per count, in order, the last repeated (the late-vote recount is the second). */
async function render(results: unknown | Error, pub: PublicationStub = {}) {
	const queue = Array.isArray(results) ? [...results] : [results];
	const engine = {
		getElectionResults: jest.fn(async () => {
			const next = queue.length > 1 ? queue.shift() : queue[0];
			if (next instanceof Error) throw next;
			return next;
		}),
	};
	const publication = {
		readPublishedTally: jest.fn(async () => pub.published ?? null),
		blockCoverage: jest.fn(async () => pub.coverage ?? COVERAGE_OK),
		publishElectionTally: jest.fn(async () => {
			if (pub.publishThrows) throw pub.publishThrows;
			return pub.publishOutcome ?? { outcome: "published" };
		}),
	};
	mockGetEngine.mockReset();
	mockGetEngine.mockImplementation(async (name: string) => {
		if (name === "electionResults") return engine;
		if (name === "tallyPublication") {
			if (pub.unavailable) throw new Error("no strand");
			return publication;
		}
		throw new Error(`unexpected engine ${name}`);
	});
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<ElectionResultsScreen />);
	});
	mounted.push(tr);
	await renderer.act(async () => {
		await Promise.resolve();
	});
	return { tr, engine, publication };
}

// Every tree is unmounted after its test, so a Validation-start timer left behind never counts again later
// (against the next test's engines, which the shared mockGetEngine then serves).
const mounted: renderer.ReactTestRenderer[] = [];
afterEach(async () => {
	for (const tr of mounted.splice(0)) {
		await renderer.act(async () => {
			try {
				tr.unmount();
			} catch {
				// already unmounted by the test
			}
		});
	}
});

async function flush() {
	for (let i = 0; i < 5; i++) {
		await renderer.act(async () => {
			await Promise.resolve();
		});
	}
}

function pressable(tr: renderer.ReactTestRenderer, testID: string) {
	return tr.root.findAll((n) => n.props.testID === testID && typeof n.props.onPress === "function")[0]!;
}

beforeEach(() => {
	mockRouteParams = { ...ROUTE };
	mockReach = "online";
	mockForeground = true;
	mockPostAppNotice.mockClear();
	__resetResultsReadyNoticesForTests();
	mockScopes = { scopes: ["adm"], loading: false };
	mockScopesAuthorityIds.length = 0;
	mockStrandSubs.length = 0;
	mockDeviceUser = { id: "officer-1", name: "Officer", activeKeys: [{ key: "02officer" }] };
	mockHandleSigningError.mockReset();
	mockHandleSigningError.mockImplementation(() => ({ handled: false, message: undefined }));
	mockCreateDeviceSigner.mockClear();
	mockSign.mockClear();
	jest.restoreAllMocks();
});

describe("ElectionResultsScreen", () => {
	it("computes the election's results through the 'electionResults' engine and shows per-option counts", async () => {
		const { tr, engine } = await render(TALLIED);
		expect(mockGetEngine).toHaveBeenCalledWith("electionResults");
		expect(engine.getElectionResults).toHaveBeenCalledWith("election-1");
		expect(textOf(tr, "results-valid-total")).toContain('"count":3');
		expect(textOf(tr, "results-count-Q1-A")).toBe('resultsOptionCount:{"count":2,"percent":67}');
		expect(textOf(tr, "results-count-Q1-B")).toBe('resultsOptionCount:{"count":1,"percent":33}');
		expect(textOf(tr, "results-count-Q1-C")).toBe('resultsOptionCount:{"count":0,"percent":0}');
		expect(textOf(tr, "results-tally-root")).toContain("abcdef0123456789");
		expect(has(tr, "results-invalid-total")).toBe(false);
		expect(has(tr, "results-awaiting-keys")).toBe(false);
	});

	it("shows the locked state with the released-share count before the key is reconstructable", async () => {
		const { tr } = await render({
			status: "awaiting-keys", electionId: "election-1", phase: "releasing", revision: 1,
			threshold: 2, participants: 2, releasedCount: 1, releasingKeysAt: Date.UTC(2026, 10, 5, 8, 5),
		});
		expect(has(tr, "results-awaiting-keys")).toBe(true);
		expect(textOf(tr, "results-released-count")).toBe('resultsReleasedCount:{"released":1,"needed":2}');
		expect(has(tr, "results-summary")).toBe(false);
	});

	it("says the key is not generated yet when there is no election key", async () => {
		const { tr } = await render({
			status: "awaiting-keys", electionId: "election-1", phase: "no-election-key", revision: 1,
			threshold: null, participants: null, releasedCount: 0, releasingKeysAt: null,
		});
		expect(has(tr, "results-no-key")).toBe(true);
	});

	it.each([
		["group-key-mismatch", "resultsUnavailableKeyMismatch"],
		["election-key-inconsistent", "resultsUnavailableKeyMismatch"],
		["insufficient-shares", "resultsUnavailableKeyNotRebuilt"],
		["no-timeline", "resultsUnavailableElectionIncomplete"],
		["malformed-row", "resultsUnavailableVoteDataFailed"],
		["read-failed", "resultsUnavailableReadFailed"],
		["some-future-code", "resultsUnavailableGeneral"],
	])("explains refusal %s in plain copy (%s) and never shows the reason code", async (reason, key) => {
		const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
		const { tr } = await render({ status: "unavailable", electionId: "election-1", reason, detail: "x" });
		expect(textOf(tr, "results-unavailable-reason")).toBe(key);
		expect(textOf(tr, "results-unavailable-reason")).not.toContain(reason);
		expect(warn).toHaveBeenCalledWith("[results] unavailable:", reason);
		warn.mockRestore();
	});


	it("shows a load failure when the engine throws, and Refresh computes again", async () => {
		const { tr, engine } = await render(new Error("no network"));
		expect(has(tr, "results-failed")).toBe(true);
		const button = tr.root.findAll((n) => n.props.testID === "results-refresh" && typeof n.props.onPress === "function")[0]!;
		await renderer.act(async () => {
			button.props.onPress();
		});
		await renderer.act(async () => {
			await Promise.resolve();
		});
		expect(engine.getElectionResults).toHaveBeenCalledTimes(2);
	});

	it("says no vote blocks have arrived (never a bare 0) when the device has none yet", async () => {
		const { tr } = await render({ ...TALLIED, blockCount: 0, totals: { ...TALLIED.totals, blocks: 0, entries: 0, valid: 0 } });
		expect(has(tr, "results-no-blocks")).toBe(true);
		expect(has(tr, "results-summary")).toBe(false);
		expect(has(tr, "results-count-Q1-A")).toBe(false);
	});

	it("flags invalid and excluded votes when there are any", async () => {
		const { tr } = await render({ ...TALLIED, totals: { ...TALLIED.totals, invalid: 1, excluded: 3 } });
		expect(textOf(tr, "results-invalid-total")).toContain('"count":1');
		expect(textOf(tr, "results-excluded-total")).toContain('"count":3');
	});

	describe("disputed voters (one registrant, two different votes)", () => {
		const DISPUTED = {
			...TALLIED,
			totals: { ...TALLIED.totals, disputed: 2 },
			ballots: [{ ...TALLIED.ballots[0]!, disputed: 2 }],
			disputed: [
				{ ballotId: "ballot-1", registrantId: "reg-aaa" },
				{ ballotId: "ballot-1", registrantId: "reg-bbb" },
			],
		};

		it("says nothing when no voter is disputed", async () => {
			const { tr } = await render(TALLIED);
			expect(has(tr, "results-disputed-ballot-1")).toBe(false);
			expect(has(tr, "results-disputed-ids-ballot-1")).toBe(false);
		});

		it("shows the ballot's disputed count, and the registrant ids to an officer of the authority", async () => {
			const { tr } = await render(DISPUTED);
			expect(textOf(tr, "results-disputed-ballot-1")).toBe('resultsDisputed:{"count":2}');
			expect(textOf(tr, "results-disputed-ids-ballot-1")).toBe('resultsDisputedRegistrants:{"ids":"reg-aaa, reg-bbb"}');
			// the counts are the engine's: a disputed voter's first recorded vote is already in them
			expect(textOf(tr, "results-valid-total")).toContain('"count":3');
		});

		it("uses the singular key for one disputed voter", async () => {
			const { tr } = await render({ ...DISPUTED, ballots: [{ ...TALLIED.ballots[0]!, disputed: 1 }], disputed: [DISPUTED.disputed[0]] });
			expect(textOf(tr, "results-disputed-ballot-1")).toBe('resultsDisputedOne:{"count":1}');
		});

		it("shows the count but never the registrant ids to a device that is not an officer of the authority", async () => {
			mockScopes = { scopes: undefined, loading: false };
			const { tr } = await render(DISPUTED);
			expect(has(tr, "results-disputed-ballot-1")).toBe(true);
			expect(has(tr, "results-disputed-ids-ballot-1")).toBe(false);
			expect(JSON.stringify(tr.toJSON())).not.toContain("reg-aaa");
		});
	});

	describe("publishing the count (ElectionTally)", () => {
		const PUBLISHED = {
			electionId: "election-1", revision: 1, blockRoot: "00", tallyRoot: "abcdef0123456789abcdef", blockCount: 1,
			publishedAt: "2026-11-02T10:00:00.000Z", publisherUserId: "officer-1", publisherKey: "02officer",
			signatureValid: true, treeCheck: { ok: true }, matchesRecomputed: true, tally: {},
		};

		it("reads the published tally with this device's own tree, and offers an officer Publish when coverage is complete", async () => {
			const { tr, publication } = await render(TALLIED);
			expect(publication.readPublishedTally).toHaveBeenCalledWith("election-1", 1, TALLIED.tally);
			expect(publication.blockCoverage).toHaveBeenCalledWith("election-1", 1);
			expect(mockScopesAuthorityIds).toContain("authority-1");
			expect(has(tr, "results-publish-explain")).toBe(true);
			expect(pressable(tr, "results-publish").props.disabled).toBe(false);
		});

		it("asks for confirmation with the block and vote counts, and signs nothing until the officer confirms", async () => {
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, publication } = await render(TALLIED);
			await renderer.act(async () => {
				pressable(tr, "results-publish").props.onPress();
			});
			expect(alert).toHaveBeenCalledTimes(1);
			const [title, body, buttons] = alert.mock.calls[0]!;
			expect(title).toBe("resultsPublishConfirmTitle");
			expect(body).toBe('resultsPublishConfirmBody:{"blocks":1,"votes":3}');
			expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
			expect(publication.publishElectionTally).not.toHaveBeenCalled();
			// Cancel signs nothing.
			expect((buttons as Array<{ style?: string; onPress?: () => void }>)[0]!.style).toBe("cancel");
		});

		it("on confirm, syncs and counts again, then publishes this device's tree signed with the device user's key, then counts again", async () => {
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, engine, publication } = await render(TALLIED);
			await renderer.act(async () => {
				pressable(tr, "results-publish").props.onPress();
			});
			const buttons = alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>;
			await renderer.act(async () => {
				buttons[1]!.onPress!();
			});
			await flush();
			expect(mockCreateDeviceSigner).toHaveBeenCalledTimes(1);
			expect(publication.publishElectionTally).toHaveBeenCalledTimes(1);
			const [tally, publisher] = publication.publishElectionTally.mock.calls[0] as unknown as [unknown, { userId: string; signingPublicKey: string; sign: unknown }];
			expect(tally).toBe(TALLIED.tally);
			expect(publisher.userId).toBe("officer-1");
			expect(publisher.signingPublicKey).toBe("02officer");
			expect(publisher.sign).toBe(mockSign);
			// the first count, the late-vote recount, and the count after publishing
			expect(engine.getElectionResults).toHaveBeenCalledTimes(3);
			// Order: the sync (2nd coverage read, the 1st was the screen's count) and the recount (2nd count) both
			// run before the signer exists, and the signer before the write.
			const syncAt = publication.blockCoverage.mock.invocationCallOrder[1]!;
			const recountAt = engine.getElectionResults.mock.invocationCallOrder[1]!;
			const signerAt = mockCreateDeviceSigner.mock.invocationCallOrder[0]!;
			const writeAt = publication.publishElectionTally.mock.invocationCallOrder[0]!;
			expect(publication.blockCoverage).toHaveBeenNthCalledWith(2, "election-1", 1);
			expect(syncAt).toBeLessThan(recountAt);
			expect(recountAt).toBeLessThan(signerAt);
			expect(signerAt).toBeLessThan(writeAt);
			expect(has(tr, "results-publish-error")).toBe(false);
		});

		const publishAndRead = async (pub: PublicationStub) => {
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const r = await render(TALLIED, pub);
			await renderer.act(async () => {
				pressable(r.tr, "results-publish").props.onPress();
			});
			await renderer.act(async () => {
				(alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>)[1]!.onPress!();
			});
			await flush();
			return r;
		};

		// Device run 2026-12-10: the officer saw no feedback while Publish ran, and right after the write the card went
		// back to an enabled PUBLISH until the recount (as slow as the first count on the iPhone) read the tally back.
		it("shows a spinner and a status line that stays while publishing, then 'Published' with Publish gone until the recount", async () => {
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, engine, publication } = await render(TALLIED);
			let write!: (v: unknown) => void;
			publication.publishElectionTally.mockImplementation(() => new Promise<any>((r) => { write = r; }));
			await renderer.act(async () => {
				pressable(tr, "results-publish").props.onPress();
			});
			await renderer.act(async () => {
				(alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>)[1]!.onPress!();
			});
			await flush();
			expect(pressable(tr, "results-publish").props.busy).toBe(true);
			expect(textOf(tr, "results-publish-status")).toBe("resultsPublishSigningStatus");
			// The recount after the write never finishes in this test: the screen must not offer Publish again meanwhile.
			engine.getElectionResults.mockImplementation(() => new Promise(() => undefined));
			await renderer.act(async () => {
				write({ outcome: "published" });
			});
			await flush();
			expect(has(tr, "results-publish-status")).toBe(false);
			expect(textOf(tr, "results-publish-done")).toBe("resultsPublishDone");
			expect(has(tr, "results-publish")).toBe(false);
			expect(has(tr, "results-ready-reminder")).toBe(false);
		});

		it("shows the checking status line during the late-vote check", async () => {
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, publication } = await render(TALLIED);
			publication.blockCoverage.mockImplementationOnce(async () => COVERAGE_OK).mockImplementation(() => new Promise(() => undefined));
			await renderer.act(async () => {
				pressable(tr, "results-publish").props.onPress();
			});
			await renderer.act(async () => {
				(alert.mock.calls[0]![2] as Array<{ onPress?: () => void }>)[1]!.onPress!();
			});
			await flush();
			expect(textOf(tr, "results-publish-status")).toBe("resultsPublishCheckingStatus");
		});

		it("a refused publish keeps Publish and never says 'Published'", async () => {
			const { tr } = await publishAndRead({ publishOutcome: { outcome: "conflict" } });
			expect(has(tr, "results-publish-done")).toBe(false);
			expect(has(tr, "results-publish")).toBe(true);
		});

		it.each([
			[{ publishOutcome: { outcome: "conflict" } }, "resultsPublishConflict"],
			[{ publishOutcome: { outcome: "signer-key-mismatch" } }, "resultsPublishKeyMismatch"],
			[{ publishOutcome: { outcome: "invalid-tally", reason: "x" } }, "resultsPublishInvalid"],
			[{ publishOutcome: { outcome: "not-officer" } }, "resultsPublishNotOfficer"],
			[{ publishOutcome: { outcome: "keys-not-released" } }, "resultsPublishKeysNotReleased"],
			[{ publishThrows: new Error("CHECK constraint failed: something else") }, "resultsPublishFailed"],
		])("shows translated copy, never the raw error, for %j", async (pub, key) => {
			const { tr } = await publishAndRead(pub as PublicationStub);
			expect(textOf(tr, "results-publish-error")).toBe(key);
		});

		it("leaves a signing failure the device-signing handler owns to the handler, with no message of its own", async () => {
			mockHandleSigningError.mockImplementation(() => ({ handled: true, message: undefined }));
			const { tr } = await publishAndRead({ publishThrows: new Error("KEY_INVALIDATED") });
			expect(mockHandleSigningError).toHaveBeenCalledTimes(1);
			expect(has(tr, "results-publish-error")).toBe(false);
		});

		it("refuses to publish without a device signing key, before asking the engine", async () => {
			mockDeviceUser = undefined;
			const { tr, publication } = await publishAndRead({});
			expect(publication.publishElectionTally).not.toHaveBeenCalled();
			expect(textOf(tr, "results-publish-error")).toBe("resultsPublishNoKey");
		});

		it("disables Publish while blocks are still arriving: voter rows short of the declared entries, or more blocks than were counted", async () => {
			let r = await render(TALLIED, { coverage: { blocks: 1, declaredEntries: 3, voterRows: 2, complete: false } });
			expect(has(r.tr, "results-publish-waiting")).toBe(true);
			expect(pressable(r.tr, "results-publish").props.disabled).toBe(true);
			r = await render(TALLIED, { coverage: { blocks: 2, declaredEntries: 6, voterRows: 6, complete: true } });
			expect(pressable(r.tr, "results-publish").props.disabled).toBe(true);
		});

		it("offers no Publish to a device that is not an officer of the election's authority, or when the authority is unknown", async () => {
			mockScopes = { scopes: undefined, loading: false };
			let r = await render(TALLIED);
			expect(has(r.tr, "results-publish-officer-only")).toBe(true);
			expect(has(r.tr, "results-publish")).toBe(false);
			mockScopes = { scopes: ["adm"], loading: false };
			mockRouteParams = { electionId: "election-1" };
			r = await render(TALLIED);
			expect(has(r.tr, "results-publish")).toBe(false);
		});

		it("shows a published count that matches, one that differs (naming both block counts), and one that fails its checks", async () => {
			let r = await render(TALLIED, { published: PUBLISHED });
			expect(has(r.tr, "results-published-matches")).toBe(true);
			expect(has(r.tr, "results-publish-card")).toBe(false);
			r = await render(TALLIED, { published: { ...PUBLISHED, blockCount: 4, matchesRecomputed: false } });
			expect(textOf(r.tr, "results-published-differs")).toBe('resultsPublishedDiffers:{"published":4,"local":1}');
			r = await render(TALLIED, { published: { ...PUBLISHED, signatureValid: false } });
			expect(has(r.tr, "results-published-invalid")).toBe(true);
			expect(has(r.tr, "results-published-matches")).toBe(false);
		});

		it("still shows the results, with no publication card, when the publication engine is unavailable", async () => {
			const { tr } = await render(TALLIED, { unavailable: true });
			expect(textOf(tr, "results-valid-total")).toContain('"count":3');
			expect(has(tr, "results-publish-card")).toBe(false);
			expect(has(tr, "results-published")).toBe(false);
		});

		it("counts again in the background on a key release, block or published tally, keeping the results on screen", async () => {
			const { tr, engine } = await render(TALLIED);
			const sub = mockStrandSubs[mockStrandSubs.length - 1]!;
			expect([...sub.tables].sort()).toEqual(["App.ElectionKey", "App.ElectionTally", "App.KeyholderShareRelease", "App.VoteBlock", "App.VoteBlockVoter", "App.VoteDispute"]);
			await renderer.act(async () => {
				sub.onChange();
			});
			expect(has(tr, "results-loading")).toBe(false);
			expect(has(tr, "results-summary")).toBe(true);
			await flush();
			expect(engine.getElectionResults).toHaveBeenCalledTimes(2);
		});
	});

	// User decisions 2026-12-08: one Publish for every result, zero votes included, open only once Validation has
	// started (finding 1 of that run: nobody voted, Publish needed at least one block, and certification needs a
	// published tally, so the election could never close; the engine and schema accept the empty tally).
	describe("the Publish gate: Validation start, for zero and non-zero alike", () => {
		const V = Date.UTC(2026, 11, 8, 9, 8); // 14:53 NPT, the run's Validation start
		const ZERO = {
			...TALLIED,
			blockCount: 0,
			totals: { blocks: 0, entries: 0, valid: 0, invalid: 0, excluded: 0, undecryptable: 0 },
			ballots: [],
			tallyRoot: "empty",
			blockRoot: "empty-blocks",
			tally: { size: 0 },
		};
		const NO_BLOCKS = { coverage: { blocks: 0, declaredEntries: 0, voterRows: 0, complete: true } };
		const PUBLISHED_ZERO = {
			electionId: "election-1", revision: 1, blockRoot: "00", tallyRoot: "ab", blockCount: 0,
			publishedAt: "2026-12-08T09:10:00.000Z", publisherUserId: "officer-1", publisherKey: "02officer",
			signatureValid: true, treeCheck: { ok: true }, matchesRecomputed: true, tally: {},
		};
		const at = (ms: number) => jest.spyOn(Date, "now").mockReturnValue(ms);
		const CASES = [
			["a count of zero", ZERO, NO_BLOCKS],
			["a count with votes", TALLIED, {}],
		] as const;

		beforeEach(() => {
			mockRouteParams = { ...ROUTE, validationStartsMs: V };
		});

		it.each(CASES)("before the Validation start, %s stays locked and says when it opens", async (_label, counted, pub) => {
			at(V - 120_000);
			const { tr } = await render(counted, pub);
			expect(has(tr, "results-publish-card")).toBe(true);
			expect(textOf(tr, "results-publish-too-early")).toContain("resultsPublishFrom");
			expect(has(tr, "results-publish-explain")).toBe(false);
			expect(pressable(tr, "results-publish").props.disabled).toBe(true);
		});

		it.each(CASES)("after the Validation start, with the keys released (tallied), %s is publishable", async (_label, counted, pub) => {
			at(V + 60_000);
			const { tr } = await render(counted, pub);
			expect(has(tr, "results-publish-too-early")).toBe(false);
			expect(has(tr, "results-publish-explain")).toBe(true);
			expect(pressable(tr, "results-publish").props.disabled).toBe(false);
		});

		it.each(CASES)("without the election's Validation start, %s stays locked and says why", async (_label, counted, pub) => {
			at(V + 60_000);
			mockRouteParams = { electionId: "election-1", electionTitle: "Fruit poll", authorityId: "authority-1" };
			const { tr } = await render(counted, pub);
			expect(textOf(tr, "results-publish-no-timeline")).toBe("resultsPublishNoTimeline");
			expect(pressable(tr, "results-publish").props.disabled).toBe(true);
		});

		it("offers no Publish while the keys are not released, whatever the clock says", async () => {
			at(V + 60_000);
			const { tr } = await render({
				status: "awaiting-keys", electionId: "election-1", phase: "releasing", revision: 1,
				threshold: 2, participants: 3, releasedCount: 1, releasingKeysAt: V - 3_600_000,
			});
			expect(has(tr, "results-awaiting-keys")).toBe(true);
			expect(has(tr, "results-publish-card")).toBe(false);
			expect(has(tr, "results-publish")).toBe(false);
		});

		it("publishes zero through the same confirm, sync, recount and signature as any count", async () => {
			at(V + 60_000);
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, engine, publication } = await render(ZERO, NO_BLOCKS);
			expect(has(tr, "results-no-blocks")).toBe(true);
			// once Publish is possible, zero is a result to publish, not "wait, then tap Refresh"
			expect(textOf(tr, "results-no-blocks")).toContain("resultsZeroReadyToPublish");
			await renderer.act(async () => {
				pressable(tr, "results-publish").props.onPress();
			});
			const [title, body, buttons] = alert.mock.calls[0]!;
			expect(title).toBe("resultsPublishConfirmTitle");
			// the same dialog, saying plainly that no votes were counted
			expect(body).toBe("resultsPublishConfirmBodyZero");
			const list = buttons as Array<{ text: string; style?: string; onPress?: () => void }>;
			expect(list[0]!.style).toBe("cancel");
			expect(list[1]!.text).toBe("resultsPublishConfirm");
			expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
			await renderer.act(async () => {
				list[1]!.onPress!();
			});
			await flush();
			expect(publication.blockCoverage).toHaveBeenNthCalledWith(2, "election-1", 1);
			expect(publication.publishElectionTally).toHaveBeenCalledTimes(1);
			const [tally, publisher] = publication.publishElectionTally.mock.calls[0] as unknown as [unknown, { userId: string }];
			expect(tally).toBe(ZERO.tally);
			expect(publisher.userId).toBe("officer-1");
			expect(engine.getElectionResults).toHaveBeenCalledTimes(3);
		});

		it("waits when a block reached this device after the count", async () => {
			at(V + 60_000);
			const { tr } = await render(ZERO, { coverage: { blocks: 1, declaredEntries: 3, voterRows: 3, complete: true } });
			expect(has(tr, "results-publish-waiting")).toBe(true);
			expect(pressable(tr, "results-publish").props.disabled).toBe(true);
		});

		it("offers no Publish of zero to a device that is not an officer", async () => {
			at(V + 60_000);
			mockScopes = { scopes: undefined, loading: false };
			const { tr } = await render(ZERO, NO_BLOCKS);
			expect(has(tr, "results-publish-officer-only")).toBe(true);
			expect(has(tr, "results-publish")).toBe(false);
		});

		it("a published zero count reads 'no votes were cast', not 'no blocks yet'", async () => {
			at(V + 60_000);
			const { tr } = await render(ZERO, { published: PUBLISHED_ZERO });
			expect(has(tr, "results-no-votes-cast")).toBe(true);
			expect(textOf(tr, "results-no-votes-cast")).toBe("resultsNoVotesCast");
			expect(has(tr, "results-no-blocks")).toBe(false);
			expect(has(tr, "results-published-matches")).toBe(true);
			expect(has(tr, "results-publish-card")).toBe(false);
		});

		it("a published count of more blocks than this device holds still says this device lacks blocks", async () => {
			at(V + 60_000);
			const { tr } = await render(ZERO, { published: { ...PUBLISHED_ZERO, blockCount: 2, matchesRecomputed: false } });
			expect(has(tr, "results-no-votes-cast")).toBe(false);
			expect(has(tr, "results-no-blocks")).toBe(true);
			expect(has(tr, "results-published-differs")).toBe(true);
		});

		// Device run 2026-12-10: at the Validation start the timer started a recount, and the card kept saying "can be
		// published from…" until that recount (minutes on the iPhone) finished. The gate is a function of the clock.
		it("opens Publish at the Validation start even while the recount that the same timer starts is still running", async () => {
			jest.useFakeTimers({ now: V - 5_000 });
			try {
				const { tr, engine } = await render(TALLIED);
				expect(has(tr, "results-publish-too-early")).toBe(true);
				engine.getElectionResults.mockImplementation(() => new Promise(() => undefined));
				await renderer.act(async () => {
					jest.advanceTimersByTime(7_000);
				});
				await flush();
				expect(engine.getElectionResults).toHaveBeenCalledTimes(2);
				expect(has(tr, "results-publish-too-early")).toBe(false);
				expect(pressable(tr, "results-publish").props.disabled).toBe(false);
			} finally {
				jest.useRealTimers();
			}
		});

		it("counts again by itself at the Validation start, so Publish opens without a Refresh; leaving clears the timer", async () => {
			jest.useFakeTimers({ now: V - 5_000 });
			try {
				const { tr, engine } = await render(TALLIED);
				expect(has(tr, "results-publish-too-early")).toBe(true);
				expect(engine.getElectionResults).toHaveBeenCalledTimes(1);
				await renderer.act(async () => {
					jest.advanceTimersByTime(7_000);
				});
				await flush();
				expect(engine.getElectionResults).toHaveBeenCalledTimes(2);
				expect(has(tr, "results-publish-explain")).toBe(true);
				expect(pressable(tr, "results-publish").props.disabled).toBe(false);
			} finally {
				jest.useRealTimers();
			}
			// A screen left before the Validation start clears its timer.
			at(V - 120_000);
			const { tr } = await render(ZERO, NO_BLOCKS);
			const clear = jest.spyOn(global, "clearTimeout");
			await renderer.act(async () => {
				tr.unmount();
			});
			expect(clear).toHaveBeenCalled();
		});
	});

	// User decision 2026-12-08: Publish pulls the latest vote blocks, counts again, and publishes only an unchanged
	// count. The pull is read-only and runs before the signer exists, so it can never raise a biometric prompt.
	describe("the late-vote check before signing", () => {
		const NEWER = {
			...TALLIED,
			blockCount: 2,
			totals: { ...TALLIED.totals, blocks: 2, entries: 6, valid: 6 },
			tallyRoot: "fedcba9876543210fedcba",
			blockRoot: "11",
			tally: { newer: true },
		};
		const NEWER_COVERAGE = { blocks: 2, declaredEntries: 6, voterRows: 6, complete: true };

		async function pressAndConfirm(tr: renderer.ReactTestRenderer, alert: jest.SpyInstance) {
			await renderer.act(async () => {
				pressable(tr, "results-publish").props.onPress();
			});
			const buttons = alert.mock.calls[alert.mock.calls.length - 1]![2] as Array<{ onPress?: () => void }>;
			await renderer.act(async () => {
				buttons[1]!.onPress!();
			});
		}

		it("shows progress while checking, and raises no biometric prompt until the check has passed", async () => {
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, publication } = await render(TALLIED);
			let finishSync!: () => void;
			publication.blockCoverage.mockImplementationOnce(
				() => new Promise((resolve) => (finishSync = () => resolve(COVERAGE_OK))) as never,
			);
			await pressAndConfirm(tr, alert);
			await flush();
			expect(pressable(tr, "results-publish").props.title).toBe("resultsPublishChecking");
			expect(pressable(tr, "results-publish").props.disabled).toBe(true);
			expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
			expect(mockSign).not.toHaveBeenCalled();
			expect(publication.publishElectionTally).not.toHaveBeenCalled();
			await renderer.act(async () => {
				finishSync();
			});
			await flush();
			expect(mockCreateDeviceSigner).toHaveBeenCalledTimes(1);
			expect(publication.publishElectionTally).toHaveBeenCalledTimes(1);
		});

		it("a changed recount publishes nothing, shows the new count, and asks the officer to check it and press again", async () => {
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, publication } = await render([TALLIED, NEWER], { coverage: COVERAGE_OK });
			expect(textOf(tr, "results-valid-total")).toContain('"count":3');
			publication.blockCoverage.mockImplementation(async () => NEWER_COVERAGE as never);
			await pressAndConfirm(tr, alert);
			await flush();
			expect(publication.publishElectionTally).not.toHaveBeenCalled();
			expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
			expect(textOf(tr, "results-valid-total")).toContain('"count":6');
			expect(textOf(tr, "results-publish-count-changed")).toBe("resultsPublishCountChanged");
			expect(pressable(tr, "results-publish").props.title).toBe("resultsPublish");
			expect(pressable(tr, "results-publish").props.disabled).toBe(false);
			// Pressing again confirms the NEW counts, and publishes the new tree once the check finds it unchanged.
			await pressAndConfirm(tr, alert);
			expect(alert.mock.calls[1]![1]).toBe('resultsPublishConfirmBody:{"blocks":2,"votes":6}');
			await flush();
			expect(publication.publishElectionTally).toHaveBeenCalledTimes(1);
			expect((publication.publishElectionTally.mock.calls[0] as unknown as [unknown])[0]).toBe(NEWER.tally);
			expect(has(tr, "results-publish-count-changed")).toBe(false);
		});

		it("a failed sync publishes nothing, says the member phones couldn't be reached, and offers to try again", async () => {
			const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, engine, publication } = await render(TALLIED);
			publication.blockCoverage.mockImplementationOnce(async () => {
				throw new Error("Missing block");
			});
			await pressAndConfirm(tr, alert);
			await flush();
			expect(textOf(tr, "results-publish-error")).toBe("resultsPublishUnreachable");
			expect(pressable(tr, "results-publish").props.title).toBe("resultsPublishTryAgain");
			expect(pressable(tr, "results-publish").props.disabled).toBe(false);
			expect(engine.getElectionResults).toHaveBeenCalledTimes(1);
			expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
			expect(publication.publishElectionTally).not.toHaveBeenCalled();
			// Trying again runs the whole check again, and publishes once the phones answer.
			await pressAndConfirm(tr, alert);
			await flush();
			expect(publication.publishElectionTally).toHaveBeenCalledTimes(1);
			expect(has(tr, "results-publish-error")).toBe(false);
			warn.mockRestore();
		});

		it("a sync that times out publishes nothing", async () => {
			const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
			jest.useFakeTimers();
			try {
				const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
				const { tr, publication } = await render(TALLIED);
				publication.blockCoverage.mockImplementationOnce(() => new Promise(() => undefined) as never);
				await pressAndConfirm(tr, alert);
				await flush();
				expect(pressable(tr, "results-publish").props.title).toBe("resultsPublishChecking");
				await renderer.act(async () => {
					jest.advanceTimersByTime(LATE_VOTE_SYNC_TIMEOUT_MS);
				});
				await flush();
				expect(textOf(tr, "results-publish-error")).toBe("resultsPublishUnreachable");
				expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
				expect(publication.publishElectionTally).not.toHaveBeenCalled();
			} finally {
				jest.useRealTimers();
				warn.mockRestore();
			}
		});

		it("a phone that reaches no member phones publishes nothing, without reading", async () => {
			mockReach = "no-peers";
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, engine, publication } = await render(TALLIED);
			await pressAndConfirm(tr, alert);
			await flush();
			expect(textOf(tr, "results-publish-error")).toBe("resultsPublishUnreachable");
			expect(publication.blockCoverage).toHaveBeenCalledTimes(1);
			expect(engine.getElectionResults).toHaveBeenCalledTimes(1);
			expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
		});

		it("a recount that fails publishes nothing and offers to try again", async () => {
			const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
			const alert = jest.spyOn(Alert, "alert").mockImplementation(() => undefined);
			const { tr, publication } = await render([TALLIED, { status: "unavailable", electionId: "election-1", reason: "read-failed", detail: "x" }]);
			await pressAndConfirm(tr, alert);
			await flush();
			expect(textOf(tr, "results-publish-error")).toBe("resultsPublishRecountFailed");
			expect(pressable(tr, "results-publish").props.title).toBe("resultsPublishTryAgain");
			// the count on screen stays
			expect(textOf(tr, "results-valid-total")).toContain('"count":3');
			expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
			expect(publication.publishElectionTally).not.toHaveBeenCalled();
			warn.mockRestore();
		});
	});

	// User decision 2026-12-08: publishing stays MANUAL, with a reminder once Publish is possible.
	describe("the 'ready to publish' reminder", () => {
		const V = Date.UTC(2026, 11, 8, 9, 8);
		const originalOS = Platform.OS;
		const setOS = (os: string) => Object.defineProperty(Platform, "OS", { value: os, configurable: true });
		afterEach(() => setOS(originalOS));

		it("says 'Results are ready to publish' once Publish is possible for an officer, and publishes nothing by itself", async () => {
			const { tr, publication } = await render(TALLIED);
			expect(textOf(tr, "results-ready-reminder")).toContain("resultsReadyToPublish");
			await flush();
			expect(mockCreateDeviceSigner).not.toHaveBeenCalled();
			expect(publication.publishElectionTally).not.toHaveBeenCalled();
		});

		it("shows no reminder before Validation, without a timeline, while blocks arrive, to a non-officer, or once published", async () => {
			jest.spyOn(Date, "now").mockReturnValue(V - 60_000);
			mockRouteParams = { ...ROUTE, validationStartsMs: V };
			let r = await render(TALLIED);
			expect(has(r.tr, "results-ready-reminder")).toBe(false);
			jest.restoreAllMocks();
			mockRouteParams = { electionId: "election-1", electionTitle: "Fruit poll", authorityId: "authority-1" };
			r = await render(TALLIED);
			expect(has(r.tr, "results-ready-reminder")).toBe(false);
			mockRouteParams = { ...ROUTE };
			r = await render(TALLIED, { coverage: { blocks: 2, declaredEntries: 6, voterRows: 6, complete: true } });
			expect(has(r.tr, "results-ready-reminder")).toBe(false);
			r = await render(TALLIED, { published: { electionId: "election-1", revision: 1, blockRoot: "00", tallyRoot: "abcdef0123456789abcdef", blockCount: 1, publishedAt: "2026-12-08T10:00:00.000Z", publisherUserId: "officer-1", publisherKey: "02officer", signatureValid: true, treeCheck: { ok: true }, matchesRecomputed: true, tally: {} } });
			expect(has(r.tr, "results-ready-reminder")).toBe(false);
			mockScopes = { scopes: undefined, loading: false };
			r = await render(TALLIED);
			expect(has(r.tr, "results-ready-reminder")).toBe(false);
		});

		it("on Android, posts one tap-to-open notice when Publish becomes possible while the app is in the background", async () => {
			setOS("android");
			mockForeground = false;
			mockRouteParams = { ...ROUTE, validationStartsMs: V };
			jest.useFakeTimers({ now: V - 5_000 });
			try {
				const { tr } = await render(TALLIED);
				expect(has(tr, "results-publish-too-early")).toBe(true);
				expect(mockPostAppNotice).not.toHaveBeenCalled();
				// The screen's own check at the Validation start opens Publish.
				await renderer.act(async () => {
					jest.advanceTimersByTime(7_000);
				});
				await flush();
				expect(has(tr, "results-ready-reminder")).toBe(true);
				expect(mockPostAppNotice).toHaveBeenCalledTimes(1);
				expect(mockPostAppNotice).toHaveBeenCalledWith({
					channelName: "resultsReadyNoticeChannel",
					title: 'resultsReadyNoticeTitle:{"election":"Fruit poll"}',
					text: "resultsReadyNoticeText",
				});
				// Later recounts, and the same election opened again, post nothing more in this launch.
				await renderer.act(async () => {
					mockStrandSubs[mockStrandSubs.length - 1]!.onChange();
				});
				await flush();
				await render(TALLIED);
				expect(mockPostAppNotice).toHaveBeenCalledTimes(1);
			} finally {
				jest.useRealTimers();
			}
		});

		it("posts no notice when Publish becomes possible while the officer is looking at the screen", async () => {
			setOS("android");
			mockForeground = true;
			const { tr } = await render(TALLIED);
			await flush();
			expect(has(tr, "results-ready-reminder")).toBe(true);
			expect(mockPostAppNotice).not.toHaveBeenCalled();
		});

		it("posts no notice on iOS", async () => {
			setOS("ios");
			mockForeground = false;
			await render(TALLIED);
			await flush();
			expect(mockPostAppNotice).not.toHaveBeenCalled();
		});
	});
});
