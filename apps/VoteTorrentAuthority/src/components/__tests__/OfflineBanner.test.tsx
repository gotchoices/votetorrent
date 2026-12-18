/**
 * OfflineBanner + NetworkReachProvider + SyncChip — the "this phone is offline" banner
 * (run 2026-12-08, finding 25: the phones were offline for long spans and nothing said so).
 *
 * `t()` resolves against the REAL `resources` (en or es) and THROWS on a missing key. The node is a
 * plain double behind the REAL cadre-node context, so the provider's own wiring is exercised.
 */
import React from "react";
import renderer, { act } from "react-test-renderer";
import { AppState } from "react-native";
import { CadreNodeContext } from "../../providers/cadre-node-context";
import { NetworkReachContext } from "../../providers/network-reach-context";
import { NetworkReachProvider } from "../../providers/NetworkReachProvider";
import { BootOfflineBanner, OfflineBanner } from "../OfflineBanner";
import { OFFLINE_SHOW_AFTER_MS } from "../../engines/network-reach";
import type { NetworkReach } from "../../engines/network-reach";

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");

let mockLocale: "en" | "es" = "en";
jest.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string) => {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const { resources } = require("../../i18n");
			const value = (resources[mockLocale].translation as Record<string, string>)[key];
			if (typeof value !== "string") throw new Error("missing copy key " + key);
			return value;
		},
	}),
	initReactI18next: { type: "3rdParty", init: jest.fn() },
}));

jest.mock("@react-navigation/native", () => ({
	useTheme: () => {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		return require("../../theme/themes").lightTheme;
	},
	ThemeProvider: ({ children }: { children: React.ReactNode }) => children,
}));

let mockCadre: Record<string, unknown> = { syncState: "connected", configFault: null, node: null };
jest.mock("../../providers/CadreNodeProvider", () => ({
	useCadreNode: () => mockCadre,
}));

/** A control node double whose connections the test opens and closes. */
function fakeNode(open: number) {
	const listeners = new Set<() => void>();
	const conns = Array.from({ length: open }, (_, i) => ({ remotePeer: { toString: () => `peer${i}` } }));
	const control = {
		getConnections: () => conns,
		addEventListener: (_type: string, l: () => void) => listeners.add(l),
		removeEventListener: (_type: string, l: () => void) => listeners.delete(l),
	};
	return {
		getControlNode: () => control,
		getStrands: () => new Map(),
		on: () => undefined,
		off: () => undefined,
		drop() {
			conns.length = 0;
			listeners.forEach((l) => l());
		},
		reconnect() {
			conns.push({ remotePeer: { toString: () => "relay" } });
			listeners.forEach((l) => l());
		},
	};
}

function texts(tr: renderer.ReactTestRenderer): string {
	return JSON.stringify(tr.toJSON());
}

function renderWithNode(node: ReturnType<typeof fakeNode> | null) {
	let tr!: renderer.ReactTestRenderer;
	act(() => {
		tr = renderer.create(
			<CadreNodeContext.Provider value={{ node }}>
				<NetworkReachProvider>
					<OfflineBanner />
				</NetworkReachProvider>
			</CadreNodeContext.Provider>,
		);
	});
	return tr;
}

function renderState(reach: NetworkReach) {
	let tr!: renderer.ReactTestRenderer;
	act(() => {
		tr = renderer.create(
			<NetworkReachContext.Provider value={reach}>
				<OfflineBanner />
			</NetworkReachContext.Provider>,
		);
	});
	return tr;
}

beforeEach(() => {
	mockLocale = "en";
	jest.useFakeTimers();
});
afterEach(() => {
	jest.useRealTimers();
});

describe("OfflineBanner through NetworkReachProvider", () => {
	it("shows the offline banner only after the delay once the phone has no connection", () => {
		const node = fakeNode(1);
		const tr = renderWithNode(node);
		expect(tr.toJSON()).toBeNull();

		act(() => node.drop());
		act(() => jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS - 1));
		expect(tr.toJSON()).toBeNull();
		act(() => jest.advanceTimersByTime(1));
		expect(texts(tr)).toContain("This phone is offline. Check Wi-Fi or mobile data. Saves will wait until it's back.");
	});

	it("hides the banner at once when a connection opens again", () => {
		const node = fakeNode(0);
		const tr = renderWithNode(node);
		act(() => jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS));
		expect(tr.root.findAllByProps({ testID: "offline-banner" }).length).toBeGreaterThan(0);
		act(() => node.reconnect());
		expect(tr.toJSON()).toBeNull();
	});

	it("does not flash for a short drop", () => {
		const node = fakeNode(1);
		const tr = renderWithNode(node);
		act(() => node.drop());
		act(() => jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS / 2));
		act(() => node.reconnect());
		act(() => jest.advanceTimersByTime(60_000));
		expect(tr.toJSON()).toBeNull();
	});

	it("shows nothing while the node is still starting, however long it takes", () => {
		const tr = renderWithNode(null);
		act(() => jest.advanceTimersByTime(120_000));
		expect(tr.toJSON()).toBeNull();
	});

	it("an offline launch shows the banner as soon as the node is up with no connection", () => {
		let tr!: renderer.ReactTestRenderer;
		const tree = (node: ReturnType<typeof fakeNode> | null) => (
			<CadreNodeContext.Provider value={{ node }}>
				<NetworkReachProvider>
					<OfflineBanner />
				</NetworkReachProvider>
			</CadreNodeContext.Provider>
		);
		act(() => {
			tr = renderer.create(tree(null));
		});
		act(() => jest.advanceTimersByTime(18_000));
		expect(tr.toJSON()).toBeNull();
		act(() => tr.update(tree(fakeNode(0))));
		expect(tr.root.findAllByProps({ testID: "offline-banner" }).length).toBeGreaterThan(0);
	});

	it("listens to the app state (background pauses, return restarts the delay)", () => {
		const addSpy = AppState.addEventListener as jest.Mock;
		addSpy.mockClear();
		const node = fakeNode(1);
		const tr = renderWithNode(node);
		const handler = addSpy.mock.calls.find((c) => c[0] === "change")?.[1] as (s: string) => void;
		expect(typeof handler).toBe("function");

		act(() => handler("background"));
		act(() => node.drop());
		act(() => jest.advanceTimersByTime(60_000));
		expect(tr.toJSON()).toBeNull();
		act(() => handler("active"));
		act(() => jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS));
		expect(tr.root.findAllByProps({ testID: "offline-banner" }).length).toBeGreaterThan(0);
	});
});

describe("OfflineBanner presentation", () => {
	it("renders nothing when online and outside any provider", () => {
		expect(renderState("online").toJSON()).toBeNull();
		let tr!: renderer.ReactTestRenderer;
		act(() => {
			tr = renderer.create(<OfflineBanner />);
		});
		expect(tr.toJSON()).toBeNull();
	});

	it("is an accessible alert with a polite live region", () => {
		const banner = renderState("offline").root.findByProps({ testID: "offline-banner" });
		expect(banner.props.accessibilityRole).toBe("alert");
		expect(banner.props.accessibilityLiveRegion).toBe("polite");
	});

	it("says it in Spanish", () => {
		mockLocale = "es";
		expect(texts(renderState("offline"))).toContain(
			"Este teléfono no tiene conexión. Revisa el Wi-Fi o los datos móviles. Lo que guardes esperará hasta que vuelva la conexión.",
		);
		expect(texts(renderState("no-peers"))).toContain("No se puede llegar a los otros teléfonos.");
	});

	it("also shows on the boot screens (before the navigator and its theme exist), and nothing there when online", () => {
		const boot = (reach: NetworkReach) => {
			let tr!: renderer.ReactTestRenderer;
			act(() => {
				tr = renderer.create(
					<NetworkReachContext.Provider value={reach}>
						<BootOfflineBanner />
					</NetworkReachContext.Provider>,
				);
			});
			return tr;
		};
		expect(boot("online").toJSON()).toBeNull();
		expect(texts(boot("offline"))).toContain("This phone is offline.");
	});

	it("has a softer variant when the phone is online but no other phone answers", () => {
		const tr = renderState("no-peers");
		expect(tr.root.findAllByProps({ testID: "no-peers-banner" }).length).toBeGreaterThan(0);
		expect(texts(tr)).toContain("Can't reach the other phones.");
		expect(texts(tr)).not.toContain("This phone is offline.");
	});
});

describe("SyncChip agrees with the banner", () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { SyncChip } = require("../SyncChip");

	function chip(reach: NetworkReach) {
		let tr!: renderer.ReactTestRenderer;
		act(() => {
			tr = renderer.create(
				<NetworkReachContext.Provider value={reach}>
					<SyncChip />
				</NetworkReachContext.Provider>,
			);
		});
		return texts(tr);
	}

	it("reads Offline, not Connected, while the phone has no connection", () => {
		mockCadre = { syncState: "connected", configFault: null, node: null };
		expect(chip("offline")).toContain("link-slash");
		expect(chip("offline")).not.toContain('"wifi"');
		expect(chip("online")).toContain('"wifi"');
	});
});
