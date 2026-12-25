/**
 * SigningWorkCard — the inbox's "waiting for your signature" card. Whenever work is waiting and the
 * inbox is open, the card starts one officer sync after the inbox has been left alone for
 * SIGNING_WORK_AUTO_START_MS; opening a request (blur) or the background stops the wait. Each waiting
 * set starts by itself at most once (a cancelled or unfinished sync, or a cancelled Sign now, is not
 * retried automatically); the button always starts one. A failed sync says why in fixed copy. Nothing
 * renders without 'vrg' or with nothing waiting. react-test-renderer only, fake timers.
 */
import React from "react";
import renderer from "react-test-renderer";
import { AppState } from "react-native";
import {
	SIGNING_WORK_AUTO_START_MS,
	SigningWorkCard,
	resetSigningWorkAutoStartForTests,
} from "../SigningWorkCard";
import { clearSyncBindings, registerSyncBinding, type PeerSigningWork } from "../../bulk-import-sync-model";

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");
jest.mock("@votetorrent/vote-engine/rn", () => ({}), { virtual: true });
jest.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) =>
			options && Object.keys(options).length > 0
				? key + "|" + Object.entries(options).map(([k, v]) => k + "=" + String(v)).join(",")
				: key,
	}),
}));
// The signing-error hook navigates; here it is "not mine" for every error the card does not classify itself.
jest.mock("../../../../hooks/useDeviceSigningErrorHandler", () => ({
	useDeviceSigningErrorHandler: () => () => ({ handled: false, message: undefined }),
}));

// Focus registry: mount focuses; `mockBlur` runs the focus cleanups; `mockFocusAgain` focuses again.
type FocusCb = () => void | (() => void);
let mockFocus: Array<{ cb: FocusCb; cleanup?: () => void }> = [];
function mockFocusAgain(): void {
	for (const f of mockFocus) {
		const c = f.cb();
		f.cleanup = typeof c === "function" ? c : undefined;
	}
}
function mockBlur(): void {
	for (const f of mockFocus) {
		f.cleanup?.();
		f.cleanup = undefined;
	}
}
jest.mock("@react-navigation/native", () => ({
	useTheme: () => ({ colors: { textSecondary: "sentinel-textSecondary" } }),
	useFocusEffect: (cb: FocusCb) => {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const ReactLib = require("react");
		ReactLib.useEffect(() => {
			const entry: { cb: FocusCb; cleanup?: () => void } = { cb };
			mockFocus.push(entry);
			const c = cb();
			entry.cleanup = typeof c === "function" ? c : undefined;
			return () => {
				mockFocus = mockFocus.filter((f) => f !== entry);
				entry.cleanup?.();
			};
		}, [cb]);
	},
}));

// The strand-change hook: captured so a test can fire "a change while the inbox is open".
let mockStrandListener: (() => void) | undefined;
jest.mock("../../../../hooks/useStrandChanges", () => ({
	useStrandChanges: (_tables: readonly string[], onChange: () => void) => {
		mockStrandListener = onChange;
	},
}));

// AppState: the current state, and the listener the card registers.
let appState = "active";
let appStateListener: ((s: string) => void) | undefined;

function work(association: string[], decisions: string[] = []): PeerSigningWork {
	return { associationRequestIds: association, unpublishedDecisionIds: decisions };
}

const cleanReport = { syncedAt: "t", imported: 0, pending: 0, errorItemIds: [] as string[] };

function bindPeer(opts: { works: PeerSigningWork[]; syncImpl?: () => Promise<unknown> }) {
	let i = 0;
	const readSigningWork = jest.fn(async () => opts.works[Math.min(i++, opts.works.length - 1)]!);
	const syncNow = jest.fn(opts.syncImpl ?? (async () => cleanReport));
	registerSyncBinding({ id: "peer", syncNow: syncNow as never, readSigningWork });
	return { readSigningWork, syncNow };
}

async function flush(): Promise<void> {
	await renderer.act(async () => {
		for (let n = 0; n < 8; n++) await Promise.resolve();
	});
}

/** Lets the idle wait run out (or `ms` of it), then settles the sync it starts. */
async function wait(ms = SIGNING_WORK_AUTO_START_MS): Promise<void> {
	await renderer.act(async () => {
		jest.advanceTimersByTime(ms);
	});
	await flush();
}

async function act(fn: () => void): Promise<void> {
	await renderer.act(async () => fn());
	await flush();
}

async function mount(canWrite = true): Promise<renderer.ReactTestRenderer> {
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<SigningWorkCard authorityId="auth-1" canWrite={canWrite} />);
	});
	await flush();
	return tr;
}

function has(tr: renderer.ReactTestRenderer, testID: string): boolean {
	return tr.root.findAll((n) => n.props.testID === testID).length > 0;
}

function text(tr: renderer.ReactTestRenderer): string {
	return JSON.stringify(tr.toJSON());
}

async function pressSignNow(tr: renderer.ReactTestRenderer): Promise<void> {
	const button = tr.root.find((n) => n.props.testID === "registration-inbox-signing-work-button");
	await act(() => button.findByProps({ label: "signingWorkSignNow" }).props.onPress());
}

const cancelled = () => Object.assign(new Error("user cancelled"), { code: "CANCELED" });

beforeEach(() => {
	jest.useFakeTimers({ doNotFake: ["queueMicrotask", "nextTick", "setImmediate"] });
	clearSyncBindings();
	resetSigningWorkAutoStartForTests();
	mockFocus = [];
	mockStrandListener = undefined;
	appState = "active";
	appStateListener = undefined;
	jest.spyOn(AppState, "addEventListener").mockImplementation(((_type: string, l: (s: string) => void) => {
		appStateListener = l;
		return { remove: () => undefined };
	}) as never);
	Object.defineProperty(AppState, "currentState", { get: () => appState, configurable: true });
});

afterEach(() => {
	jest.useRealTimers();
	jest.restoreAllMocks();
});

describe("SigningWorkCard", () => {
	it("S0 a clean sync that leaves the same requests waiting says where to look, and a changed set does not", async () => {
		// A device change that needs the officer's own review is counted as waiting but never signed by the sync.
		const peer = bindPeer({ works: [work(["as-1"])] });
		const tr = await mount();
		await pressSignNow(tr);
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
		expect(text(tr)).toContain("signingWorkStillWaiting");
		expect(text(tr)).toContain("signingWorkWaiting|count=1");

		clearSyncBindings();
		resetSigningWorkAutoStartForTests();
		const moved = bindPeer({ works: [work(["as-1", "as-2"]), work(["as-2"])] });
		const tr2 = await mount();
		await pressSignNow(tr2);
		expect(moved.syncNow).toHaveBeenCalledTimes(1);
		expect(text(tr2)).not.toContain("signingWorkStillWaiting");
	});

	it("S1 opening the inbox with waiting requests starts one sync for the batch after the idle wait", async () => {
		const peer = bindPeer({ works: [work(["as-1", "as-2"], ["reg-1"]), work([])] });
		const tr = await mount();
		expect(peer.syncNow).not.toHaveBeenCalled();
		expect(has(tr, "registration-inbox-signing-work-soon")).toBe(true);

		await wait(SIGNING_WORK_AUTO_START_MS - 1);
		expect(peer.syncNow).not.toHaveBeenCalled();
		await wait(1);
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
		expect(peer.syncNow).toHaveBeenCalledWith({ authorityId: "auth-1" });
		// After the sync, nothing is waiting: the card is gone.
		expect(has(tr, "registration-inbox-signing-work")).toBe(false);
	});

	it("S2 approving one request after another: each return to the inbox restarts the wait, one sync at the end", async () => {
		const peer = bindPeer({ works: [work(["as-1"]), work(["as-1", "as-2"]), work(["as-1", "as-2", "as-3"]), work([])] });
		await mount();
		await wait(3_000);
		await act(() => mockBlur()); // opens a request
		await wait(SIGNING_WORK_AUTO_START_MS * 3); // approves it, however long that takes
		expect(peer.syncNow).not.toHaveBeenCalled();
		await act(() => mockFocusAgain()); // back on the inbox: a new set
		await wait(5_000);
		await act(() => mockBlur());
		await act(() => mockFocusAgain());
		expect(peer.syncNow).not.toHaveBeenCalled();
		await wait();
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
	});

	it("S3 a cancelled prompt says so; the same set does not start again on focus or remount; the button does", async () => {
		const peer = bindPeer({
			works: [work(["as-1"])],
			syncImpl: async () => {
				throw cancelled();
			},
		});
		const tr = await mount();
		await wait();
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
		expect(text(tr)).toContain("signingWorkCancelled");
		expect(text(tr)).toContain("signingWorkWaiting|count=1");
		expect(has(tr, "registration-inbox-signing-work-soon")).toBe(false);

		await act(() => mockBlur());
		await act(() => mockFocusAgain());
		await wait();
		expect(peer.syncNow).toHaveBeenCalledTimes(1);

		await renderer.act(async () => tr.unmount());
		const tr2 = await mount();
		await wait();
		expect(peer.syncNow).toHaveBeenCalledTimes(1);

		await pressSignNow(tr2);
		expect(peer.syncNow).toHaveBeenCalledTimes(2);
	});

	it("S4 a cancelled Sign now does not come back by itself", async () => {
		const peer = bindPeer({
			works: [work(["as-1"])],
			syncImpl: async () => {
				throw cancelled();
			},
		});
		const tr = await mount();
		await pressSignNow(tr);
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
		await wait(SIGNING_WORK_AUTO_START_MS * 2);
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
	});

	it("S5 a new waiting set after an unfinished sync starts again", async () => {
		const peer = bindPeer({
			works: [work(["as-1"]), work(["as-1"]), work(["as-1", "as-2"]), work([])],
			syncImpl: async () => ({ ...cleanReport, errorItemIds: ["as-1"] }),
		});
		const tr = await mount();
		await wait();
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
		expect(text(tr)).toContain("signingWorkItemsFailed|count=1");
		await act(() => mockStrandListener?.());
		await wait();
		expect(peer.syncNow).toHaveBeenCalledTimes(2);
	});

	it("S6 work that arrives while the inbox is open is signed after the wait; a burst of changes does not hold it off", async () => {
		const peer = bindPeer({ works: [work([]), work(["as-1", "as-2", "as-3"])] });
		const tr = await mount();
		expect(has(tr, "registration-inbox-signing-work")).toBe(false);
		await act(() => mockStrandListener?.());
		expect(text(tr)).toContain("signingWorkWaiting|count=3");
		for (let n = 0; n < 4; n++) {
			await wait(SIGNING_WORK_AUTO_START_MS / 4 - 1);
			await act(() => mockStrandListener?.());
		}
		expect(peer.syncNow).not.toHaveBeenCalled();
		await wait(4);
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
	});

	it("S7 never prompts from the background; coming back starts the wait again", async () => {
		const peer = bindPeer({ works: [work(["as-1"]), work(["as-1"]), work([])] });
		await mount();
		appState = "background";
		await act(() => appStateListener?.("background"));
		await wait();
		expect(peer.syncNow).not.toHaveBeenCalled();
		appState = "active";
		await act(() => appStateListener?.("active"));
		await wait();
		expect(peer.syncNow).toHaveBeenCalledTimes(1);
	});

	it("S8 a network failure and an unknown failure each get their own fixed copy, never the error text", async () => {
		const peer = bindPeer({
			works: [work(["as-1"]), work(["as-2"])],
			syncImpl: async () => {
				throw new Error("Block blk-SENTINEL is unavailable (cohort-unreachable)");
			},
		});
		const tr = await mount();
		await wait();
		expect(text(tr)).toContain("peerWriteUnavailable");
		expect(text(tr)).not.toContain("SENTINEL");

		peer.syncNow.mockImplementationOnce(async () => {
			throw new Error("SENTINEL engine text");
		});
		await pressSignNow(tr);
		expect(text(tr)).toContain("signingWorkNotFinished");
		expect(text(tr)).not.toContain("SENTINEL");
	});

	it("S9 without the 'vrg' scope it reads nothing, starts nothing and renders nothing", async () => {
		const peer = bindPeer({ works: [work(["as-1"])] });
		const tr = await mount(false);
		await act(() => mockStrandListener?.());
		await wait();
		expect(peer.readSigningWork).not.toHaveBeenCalled();
		expect(peer.syncNow).not.toHaveBeenCalled();
		expect(tr.toJSON()).toBeNull();
	});

	it("S10 with no peer binding attached it renders nothing", async () => {
		const tr = await mount();
		expect(tr.toJSON()).toBeNull();
	});
});
