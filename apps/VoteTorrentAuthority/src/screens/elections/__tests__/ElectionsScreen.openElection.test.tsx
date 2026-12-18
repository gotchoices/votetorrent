/** ElectionsScreen.openElection.test.tsx — a tap on an election gives feedback, times out and can be retried. */
import React from "react";
import { Text } from "react-native";
import renderer from "react-test-renderer";

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");
jest.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

const RAW = "Block default/app/TidHighWater is unavailable (cohort-unreachable): the repo could not determine whether it exists";
function peerError(): Error {
	return Object.assign(new Error(RAW), { name: "BlockUnavailableError", reason: "cohort-unreachable" });
}

const THEME = {
	colors: {
		primary: "p", background: "b", card: "c", text: "t", border: "bo", notification: "n", error: "e",
		textSecondary: "ts", important: "i", success: "s", accent: "a", warning: "w",
	},
};
const mockNavigate = jest.fn();
const mockSetOptions = jest.fn();
jest.mock("@react-navigation/native", () => ({
	useTheme: () => THEME,
	useNavigation: () => ({ navigate: mockNavigate, setOptions: mockSetOptions, goBack: jest.fn() }),
	useFocusEffect: (cb: () => void | (() => void)) => {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const ReactLib = require("react");
		ReactLib.useEffect(() => {
			cb();
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, []);
	},
}));

async function flush() {
	for (let i = 0; i < 8; i++) {
		// eslint-disable-next-line no-await-in-loop
		await renderer.act(async () => {
			await Promise.resolve();
		});
	}
}
function textContent(node: renderer.ReactTestInstance): string {
	return node.children.map((c) => (typeof c === "string" ? c : textContent(c))).join("");
}
function allText(tr: renderer.ReactTestRenderer): string {
	return tr.root.findAllByType(Text).map(textContent).join(" | ");
}
function noticeCount(tr: renderer.ReactTestRenderer): number {
	return tr.root.findAll((n) => n.props?.testID === "peer-read-unavailable-notice" && typeof n.type === "string").length;
}
beforeEach(() => {
	jest.clearAllMocks();
	jest.spyOn(console, "warn").mockImplementation(() => {});
	jest.spyOn(console, "error").mockImplementation(() => {});
	jest.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
	jest.useRealTimers();
	jest.restoreAllMocks();
});

const ELECTION = { id: "e1", title: "Run election", authorityName: "Run Authority", date: Date.UTC(2026, 11, 10) };
const OTHER = { id: "e2", title: "Other election", authorityName: "Run Authority", date: Date.UTC(2026, 11, 11) };
const mockOpenElection = jest.fn();
const mockEngine = {
	getElections: async () => [ELECTION, OTHER],
	getProposedElections: async () => [],
	getElectionHistory: async () => [],
	openElection: (...a: unknown[]) => mockOpenElection(...a),
};
const mockGetEngine = async () => mockEngine;
jest.mock("../../../providers/AppProvider", () => ({
	useApp: () => ({ getEngine: mockGetEngine, hasNetwork: true }),
}));

function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

async function renderScreen() {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const Screen = require("../ElectionsScreen").default;
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<Screen />);
	});
	await flush();
	return tr;
}
function card(tr: renderer.ReactTestRenderer, id: string) {
	const found = tr.root.findAll((n) => n.props?.election?.id === id && typeof n.props?.onPress === "function");
	expect(found.length).toBeGreaterThan(0);
	return found[0];
}
async function tap(tr: renderer.ReactTestRenderer, id: string) {
	await renderer.act(async () => {
		card(tr, id).props.onPress();
	});
	await flush();
}
function byTestId(tr: renderer.ReactTestRenderer, id: string) {
	return tr.root.findAll((n) => n.props?.testID === id && typeof n.type === "string");
}

// Device run 2026-12-10: with one dead Voter in the cohort, openElection stalled for minutes and the
// tap on the election did nothing (no spinner, no timeout, a rejection swallowed unhandled).
describe("ElectionsScreen opening an election", () => {
	it("O-1: the tapped row shows a spinner while it opens, then navigates", async () => {
		const open = deferred<unknown>();
		mockOpenElection.mockReturnValue(open.promise);
		const tr = await renderScreen();
		await tap(tr, "e1");
		expect(card(tr, "e1").props.busy).toBe(true);
		expect(card(tr, "e2").props.disabled).toBe(true);
		expect(allText(tr)).toContain("electionOpening");
		const engine = { id: "engine" };
		await renderer.act(async () => {
			open.resolve(engine);
		});
		await flush();
		expect(mockNavigate).toHaveBeenCalledWith("ElectionDetails", { electionEngine: engine, authorityName: "Run Authority" });
		expect(card(tr, "e1").props.busy).toBe(false);
		expect(allText(tr)).not.toContain("electionOpening");
	});

	it("O-2: a second tap while one open is pending does not start another open", async () => {
		jest.useFakeTimers();
		mockOpenElection.mockReturnValue(new Promise(() => undefined));
		const tr = await renderScreen();
		await tap(tr, "e1");
		await tap(tr, "e2");
		expect(mockOpenElection).toHaveBeenCalledTimes(1);
	});

	it("O-3: an open that never settles times out with the can't-reach copy and Try Again; the late result is dropped", async () => {
		jest.useFakeTimers();
		const first = deferred<unknown>();
		mockOpenElection.mockReturnValueOnce(first.promise);
		const tr = await renderScreen();
		await tap(tr, "e1");
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const { OPEN_ELECTION_TIMEOUT_MS } = require("../ElectionsScreen");
		await renderer.act(async () => {
			jest.advanceTimersByTime(OPEN_ELECTION_TIMEOUT_MS);
		});
		await flush();
		expect(byTestId(tr, "election-open-failure").length).toBeGreaterThan(0);
		expect(allText(tr)).toContain("electionOpenPeerUnavailable");
		expect(card(tr, "e1").props.busy).toBe(false);
		expect(card(tr, "e2").props.disabled).toBe(false);

		const second = deferred<unknown>();
		mockOpenElection.mockReturnValueOnce(second.promise);
		const retry = tr.root.findAll((n) => n.props?.testID === "election-open-retry" && typeof n.props?.onPress === "function");
		await renderer.act(async () => {
			retry[0].props.onPress();
		});
		await flush();
		expect(mockOpenElection).toHaveBeenCalledTimes(2);
		expect(byTestId(tr, "election-open-failure").length).toBe(0);
		// The first (timed-out) open finally settles: it must not navigate.
		await renderer.act(async () => {
			first.resolve({ id: "stale" });
		});
		await flush();
		expect(mockNavigate).not.toHaveBeenCalled();
		await renderer.act(async () => {
			second.resolve({ id: "fresh" });
		});
		await flush();
		expect(mockNavigate).toHaveBeenCalledTimes(1);
		expect(mockNavigate.mock.calls[0][1].electionEngine).toEqual({ id: "fresh" });
	});

	it("O-4: a peer-unreachable rejection shows the can't-reach copy, never engine text", async () => {
		mockOpenElection.mockRejectedValue(peerError());
		const tr = await renderScreen();
		await tap(tr, "e1");
		expect(allText(tr)).toContain("electionOpenPeerUnavailable");
		expect(allText(tr)).not.toContain("TidHighWater");
		expect(mockNavigate).not.toHaveBeenCalled();
	});

	it("O-5: any other rejection shows the generic copy and is not left unhandled", async () => {
		mockOpenElection.mockRejectedValue(new Error("constraint exploded: secret-table"));
		const tr = await renderScreen();
		await tap(tr, "e1");
		expect(allText(tr)).toContain("electionOpenFailed");
		expect(allText(tr)).not.toContain("secret-table");
		expect(byTestId(tr, "election-open-retry").length).toBeGreaterThan(0);
	});
});
