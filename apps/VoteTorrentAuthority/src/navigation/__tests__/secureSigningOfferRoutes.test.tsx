/**
 * secureSigningOfferRoutes.test.tsx — the first-launch secure signing offer through the REAL
 * navigator: the REAL `RootNavigator` and Home tab navigator (whose launch hook opens the offer),
 * the REAL offer screen, the REAL storage module over the jest AsyncStorage mock.
 *
 * Stood in: the providers (as in every navigation suite here), the four tab screens (markers, so a
 * fresh tab does not boot engines), and the setup screen (a marker recording its params; the
 * ceremony itself is ProvisionSigningKeyScreen.test.tsx's job).
 */

import React from "react";
import renderer from "react-test-renderer";
import AsyncStorage from "@react-native-async-storage/async-storage";

// Rendering the REAL RootNavigator eagerly loads every screen module in the app: see
// phase50Routes.test.tsx for the measured cold cost behind this budget.
jest.setTimeout(60_000);

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");
jest.mock("react-native-splash-view", () => ({ hideSplash: jest.fn() }));

jest.mock("../../providers/AppProvider", () => ({
	useApp: () => ({ hasNetwork: false }),
	AppProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock("../../providers/CadreNodeProvider", () => ({
	useCadreNode: () => ({ node: null, syncState: "offline", connectedPeers: () => 0 }),
	CadreNodeProvider: ({ children }: { children: React.ReactNode }) => children,
}));

function mockMarker(testID: string) {
	return {
		__esModule: true,
		default: function MockScreen() {
			const ReactLib = require("react");
			const { Text } = require("react-native");
			return ReactLib.createElement(Text, { testID }, testID);
		},
	};
}

jest.mock("../../screens/elections/ElectionsScreen", () => mockMarker("mock-elections-screen"));
jest.mock("../../screens/tasks/TasksScreen", () => mockMarker("mock-tasks-screen"));
jest.mock("../../screens/authorities/AuthoritiesScreen", () => mockMarker("mock-authorities-screen"));
jest.mock("../../screens/settings/SettingsScreen", () => mockMarker("mock-settings-screen"));

let mockProvisionParams: unknown = "unset";
jest.mock("../../screens/users/ProvisionSigningKeyScreen", () => ({
	__esModule: true,
	default: function MockProvisionSigningKeyScreen() {
		const ReactLib = require("react");
		const { Text } = require("react-native");
		const { useRoute } = require("@react-navigation/native");
		mockProvisionParams = (useRoute() as { params?: unknown }).params;
		return ReactLib.createElement(Text, { testID: "mock-provision-signing-key-screen" }, "mock");
	},
}));

const OFFER = "secure-signing-offer-screen";

async function flush(times = 6): Promise<void> {
	for (let i = 0; i < times; i++) {
		await renderer.act(async () => {
			await new Promise((resolve) => setImmediate(resolve));
		});
	}
}

function has(tr: renderer.ReactTestRenderer, testID: string): boolean {
	return tr.root.findAll((n) => n.props.testID === testID).length > 0;
}

/** A cold launch: the navigator opens on Home, as App.tsx's does. */
async function launch(): Promise<renderer.ReactTestRenderer> {
	const { NavigationContainer } = require("@react-navigation/native");
	const { SafeAreaProvider } = require("react-native-safe-area-context");
	const { RootNavigator } = require("../index");
	const { lightTheme } = require("../../theme/themes");

	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(
			<SafeAreaProvider
				initialMetrics={{
					frame: { x: 0, y: 0, width: 320, height: 640 },
					insets: { top: 0, left: 0, right: 0, bottom: 0 },
				}}
			>
				<NavigationContainer theme={lightTheme}>
					<RootNavigator />
				</NavigationContainer>
			</SafeAreaProvider>,
		);
	});
	await flush();
	return tr;
}

async function press(tr: renderer.ReactTestRenderer, testID: string): Promise<void> {
	const node = tr.root.findAll((n) => n.props.testID === testID && typeof n.props.onPress === "function")[0];
	expect(node).toBeDefined();
	await renderer.act(async () => {
		node!.props.onPress();
	});
	await flush();
}

beforeEach(async () => {
	mockProvisionParams = "unset";
	await AsyncStorage.clear();
});

describe("first launch: the secure signing offer", () => {
	it("a fresh install opens on the offer, over the app", async () => {
		const tr = await launch();
		expect(has(tr, OFFER)).toBe(true);
		expect(has(tr, "secure-signing-offer-set-up-button")).toBe(true);
		expect(has(tr, "secure-signing-offer-not-now-button")).toBe(true);
	});

	it("a phone that already set up secure signing never sees it", async () => {
		await AsyncStorage.setItem(
			"deviceUser",
			JSON.stringify({ user: { id: "user-1", name: "Officer", activeKeys: [{ key: "02ab", type: "p256", expiration: 1 }] } }),
		);
		const tr = await launch();
		expect(has(tr, "mock-elections-screen")).toBe(true);
		expect(has(tr, OFFER)).toBe(false);
	});

	it("Set up opens the existing setup screen in place of the offer, starting the ceremony", async () => {
		const tr = await launch();
		await press(tr, "secure-signing-offer-set-up-button");
		expect(has(tr, "mock-provision-signing-key-screen")).toBe(true);
		expect(mockProvisionParams).toEqual({ reason: "first-run", autoStart: true });
		expect(has(tr, OFFER)).toBe(false);
	});

	it("Not now returns to the app, and the next launch does not show it again", async () => {
		const first = await launch();
		await press(first, "secure-signing-offer-not-now-button");
		expect(has(first, OFFER)).toBe(false);
		expect(has(first, "mock-elections-screen")).toBe(true);
		await renderer.act(async () => first.unmount());

		const next = await launch();
		expect(has(next, "mock-elections-screen")).toBe(true);
		expect(has(next, OFFER)).toBe(false);
	});
});
