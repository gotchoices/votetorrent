/**
 * HostingScreen.test.tsx: the Server(s) screen's statistics rows come from the network engine.
 * They were the literals 42 and 12, which testers read as real figures.
 */
import React from "react";
import renderer from "react-test-renderer";

let mockStats: { estimatedNodes: number; serverCount: number } | Error = { estimatedNodes: 3, serverCount: 2 };
const mockGetEngine = jest.fn(async () => ({
	getStatistics: jest.fn(async () => {
		if (mockStats instanceof Error) throw mockStats;
		return mockStats;
	}),
}));

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");
jest.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock("@react-navigation/native", () => ({
	useTheme: () => ({ colors: new Proxy({}, { get: (_t, p) => `c-${String(p)}` }) }),
}));
jest.mock("../../../providers/AppProvider", () => ({ useApp: () => ({ getEngine: mockGetEngine }) }));
jest.mock("../../../hooks/useKeyboardInset", () => ({ useKeyboardInset: () => 0 }));
jest.mock("../../../components/CustomTextInput", () => ({ CustomTextInput: () => null }));

import HostingScreen from "../HostingScreen";

async function render(): Promise<renderer.ReactTestRenderer> {
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<HostingScreen />);
	});
	await renderer.act(async () => {
		await Promise.resolve();
	});
	return tr;
}

function text(tr: renderer.ReactTestRenderer, testID: string): string {
	const node = tr.root.findAll((n) => n.props.testID === testID)[0]!;
	return String(node.props.children);
}

describe("HostingScreen statistics", () => {
	beforeEach(() => {
		jest.spyOn(console, "warn").mockImplementation(() => undefined);
	});
	afterEach(() => jest.restoreAllMocks());

	it("shows the engine's estimated nodes and server count, never the old literals", async () => {
		mockStats = { estimatedNodes: 3, serverCount: 2 };
		const tr = await render();
		expect(text(tr, "hosting-estimated-nodes")).toBe("3");
		expect(text(tr, "hosting-server-count")).toBe("2");
		expect(JSON.stringify(tr.toJSON())).not.toMatch(/"42"|"12"/);
	});

	it("shows a dash when the statistics cannot be read", async () => {
		mockStats = new Error("no network");
		const tr = await render();
		expect(text(tr, "hosting-estimated-nodes")).toBe("-");
		expect(text(tr, "hosting-server-count")).toBe("-");
	});
});
