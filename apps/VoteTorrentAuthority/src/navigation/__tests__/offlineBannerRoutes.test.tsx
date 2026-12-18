/**
 * offlineBannerRoutes.test.tsx — where the offline banner lands in the REAL navigator (run
 * 2026-12-08, finding 25): under the header of every tab and of every root-stack screen that has a
 * header, and never twice (the root stack's Home route is the tab navigator itself) nor on a
 * full-screen route (SecureSigningOffer draws no header).
 *
 * Stood in, as in every navigation suite here: the providers and the screens (markers).
 */
import React from "react";
import renderer from "react-test-renderer";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { NetworkReachContext } from "../../providers/network-reach-context";

// Rendering the REAL RootNavigator eagerly loads every screen module in the app (phase50Routes.test.tsx).
jest.setTimeout(60_000);

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");
jest.mock("react-native-splash-view", () => ({ hideSplash: jest.fn() }));

jest.mock("../../providers/AppProvider", () => ({
	useApp: () => ({ hasNetwork: false }),
	AppProvider: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock("../../providers/CadreNodeProvider", () => ({
	useCadreNode: () => ({ node: null, syncState: "connected", configFault: null, connectedPeers: () => 0 }),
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
jest.mock("../../screens/networks/NetworksScreen", () => mockMarker("mock-networks-screen"));

const BANNER = "offline-banner";

async function flush(times = 6): Promise<void> {
	for (let i = 0; i < times; i++) {
		await renderer.act(async () => {
			await new Promise((resolve) => setImmediate(resolve));
		});
	}
}

function count(tr: renderer.ReactTestRenderer, testID: string): number {
	return tr.root.findAll((n) => n.props.testID === testID && typeof n.type === "string").length;
}

async function launch(): Promise<renderer.ReactTestRenderer> {
	const { NavigationContainer } = require("@react-navigation/native");
	const { SafeAreaProvider } = require("react-native-safe-area-context");
	const { RootNavigator } = require("../index");
	const { lightTheme } = require("../../theme/themes");

	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(
			<SafeAreaProvider
				initialMetrics={{ frame: { x: 0, y: 0, width: 320, height: 640 }, insets: { top: 0, left: 0, right: 0, bottom: 0 } }}
			>
				<NetworkReachContext.Provider value="offline">
					<NavigationContainer theme={lightTheme}>
						<RootNavigator />
					</NavigationContainer>
				</NetworkReachContext.Provider>
			</SafeAreaProvider>,
		);
	});
	await flush();
	return tr;
}

const SET_UP_DEVICE = JSON.stringify({ user: { id: "user-1", name: "Officer", activeKeys: [{ key: "02ab", type: "p256", expiration: 1 }] } });

beforeEach(async () => {
	await AsyncStorage.clear();
});

describe("the offline banner in the navigator", () => {
	it("shows once under the tab header, and again under a pushed screen's header", async () => {
		await AsyncStorage.setItem("deviceUser", SET_UP_DEVICE);
		const tr = await launch();
		expect(count(tr, "mock-elections-screen")).toBe(1);
		expect(count(tr, BANNER)).toBe(1);
		// The header's own Offline chip agrees with it.
		expect(JSON.stringify(tr.toJSON())).toContain("link-slash");

		const chooseNetwork = tr.root.findAll(
			(n) => n.props.accessibilityRole === "button" && typeof n.props.onPress === "function" && n.props.accessibilityLabel === "Choose network",
		)[0];
		expect(chooseNetwork).toBeDefined();
		await renderer.act(async () => {
			chooseNetwork!.props.onPress();
		});
		await flush();
		expect(count(tr, "mock-networks-screen")).toBe(1);
		expect(count(tr, BANNER)).toBe(2);
	});

	it("is not drawn on the full-screen first-launch offer", async () => {
		const tr = await launch();
		expect(count(tr, "secure-signing-offer-screen")).toBe(1);
		// Only the tab underneath carries it.
		expect(count(tr, BANNER)).toBe(1);
	});
});
