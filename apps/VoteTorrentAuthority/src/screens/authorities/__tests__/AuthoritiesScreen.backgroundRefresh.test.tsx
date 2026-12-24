/**
 * AuthoritiesScreen.backgroundRefresh.test.tsx - 2026-12-07, Redmi 8 rehearsal build: "while i stay at
 * the authority tab, it reloads automatically and show loading". The strand change hub re-runs the
 * tab's read on every change and at least every 60 s (its backstop), and every read replaced the whole
 * tab with "Loading…" until it settled, which on that phone took 20-60 s. A refresh of the same network
 * now keeps the list on screen; "Loading…" shows only before the first list.
 */

import React from "react";
import renderer from "react-test-renderer";
import { Text } from "react-native";

// The strand-change listener, so a test can fire it the way the hub's backstop does.
const mockStrandListener: { current: (() => void) | null } = { current: null };
jest.mock("../../../hooks/useStrandChanges", () => ({
	useStrandChanges: (_tables: readonly string[], listener: () => void) => {
		mockStrandListener.current = listener;
	},
}));

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");

const mockT = (key: string) => key;
jest.mock("react-i18next", () => ({
	useTranslation: () => ({ t: mockT }),
}));

jest.mock("@react-navigation/native", () => {
	const R = require("react");
	return {
		useTheme: () => ({
			colors: {
				primary: "p", background: "b", card: "c", text: "t", border: "bo", notification: "n",
				error: "e", textSecondary: "ts", important: "i", success: "s", accent: "a", warning: "w",
			},
		}),
		useNavigation: () => ({ navigate: jest.fn() }),
		useFocusEffect: (cb: () => void) => R.useEffect(() => cb(), [cb]),
	};
});

const SUN = { id: "sun-auth", name: "Sun Auth", domainName: "sun.test", imageRef: undefined };
const DAWN = { id: "dawn-auth", name: "Dawn Auth", domainName: "dawn.test", imageRef: undefined };

// Each read waits on a gate the test opens, so the refresh can be observed while it is still running.
let mockAll: any[] = [SUN];
let mockGate: Promise<void> = Promise.resolve();
const mockEngine = {
	getPinnedAuthorities: jest.fn(async () => []),
	getAuthoritiesByName: jest.fn(async () => {
		await mockGate;
		return { buffer: mockAll };
	}),
	pinAuthority: jest.fn(async () => {}),
	unpinAuthority: jest.fn(async () => {}),
};
const mockGetEngine = jest.fn(async (_n: string): Promise<any> => mockEngine);

jest.mock("../../../providers/AppProvider", () => ({
	useApp: () => ({ getEngine: mockGetEngine, hasNetwork: true }),
}));

async function flush() {
	for (let i = 0; i < 8; i++) {
		await renderer.act(async () => {
			await Promise.resolve();
		});
	}
}

function textContent(node: renderer.ReactTestInstance): string {
	return node.children.map((c) => (typeof c === "string" ? c : textContent(c))).join("");
}
function allText(tr: renderer.ReactTestRenderer): string {
	return tr.root.findAllByType(Text).map(textContent).join("|");
}

beforeEach(() => {
	mockAll = [SUN];
	mockGate = Promise.resolve();
	mockStrandListener.current = null;
	jest.spyOn(console, "warn").mockImplementation(() => {});
});

describe("AuthoritiesScreen - a background refresh keeps the list on screen", () => {
	it("shows Loading only before the first list, then keeps the list while a refresh runs", async () => {
		let openFirst!: () => void;
		mockGate = new Promise<void>((resolve) => {
			openFirst = resolve;
		});
		const Screen = require("../AuthoritiesScreen").default;
		let tr!: renderer.ReactTestRenderer;
		await renderer.act(async () => {
			tr = renderer.create(<Screen />);
		});
		await flush();
		expect(allText(tr)).toContain("loading");

		await renderer.act(async () => {
			openFirst();
		});
		await flush();
		expect(allText(tr)).toContain("Sun Auth");

		// The hub's backstop fires while the tab is open; this read is slow (the gate stays shut).
		let openRefresh!: () => void;
		mockGate = new Promise<void>((resolve) => {
			openRefresh = resolve;
		});
		mockAll = [SUN, DAWN];
		await renderer.act(async () => {
			mockStrandListener.current!();
		});
		await flush();
		const during = allText(tr);
		expect(during).not.toContain("loading");
		expect(during).toContain("Sun Auth");

		await renderer.act(async () => {
			openRefresh();
		});
		await flush();
		const after = allText(tr);
		expect(after).toContain("Dawn Auth");
		expect(after).toContain("Sun Auth");
		tr.unmount();
	});
});
