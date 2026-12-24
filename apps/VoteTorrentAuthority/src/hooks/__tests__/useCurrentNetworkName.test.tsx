/**
 * useCurrentNetworkName — 2026-12-07, Redmi 8 rehearsal build: after a reopen the header said "Select
 * Network" until well after the elections list appeared, because it waited for a strand read of the
 * network's own row. The recent-networks entry (local storage) now shows at once; the row still wins.
 */
import React from "react";
import renderer from "react-test-renderer";
import { Text } from "react-native";
import { useCurrentNetworkName } from "../useCurrentNetworkName";

const mockFocus: { current: (() => void) | null } = { current: null };
jest.mock("@react-navigation/native", () => {
	const R = require("react");
	return {
		useFocusEffect: (cb: () => void) =>
			R.useEffect(() => {
				mockFocus.current = cb;
				return cb();
			}, [cb]),
	};
});

let mockRecent: Array<{ hash: string; name: string }> = [];
let mockDetailsGate: Promise<void> = Promise.resolve();
let mockDetailsName = "Sun Net";
const mockNetworksEngine = { getRecentNetworks: jest.fn(async () => mockRecent) };
const mockNetworkEngine = {
	getDetails: jest.fn(async () => {
		await mockDetailsGate;
		return { network: { name: mockDetailsName } };
	}),
};
const mockGetEngine = jest.fn(async () => mockNetworkEngine);
jest.mock("../../providers/AppProvider", () => ({
	useApp: () => ({ hasNetwork: true, getEngine: mockGetEngine, networksEngine: mockNetworksEngine }),
}));

function Probe() {
	const name = useCurrentNetworkName();
	return <Text>{name ?? "(none)"}</Text>;
}

async function flush() {
	for (let i = 0; i < 8; i++) {
		await renderer.act(async () => {
			await Promise.resolve();
		});
	}
}

function shown(tr: renderer.ReactTestRenderer): string {
	return String(tr.root.findByType(Text).props.children);
}

function gate(): () => void {
	let open!: () => void;
	mockDetailsGate = new Promise<void>((resolve) => {
		open = resolve;
	});
	return open;
}

beforeEach(() => {
	mockRecent = [{ hash: "sun", name: "Sun Net" }];
	mockDetailsName = "Sun Net";
	mockDetailsGate = Promise.resolve();
	mockFocus.current = null;
	jest.spyOn(console, "error").mockImplementation(() => {});
});

describe("useCurrentNetworkName", () => {
	it("shows the recent entry's name before the network's own row arrives, then the row's", async () => {
		const openDetails = gate();
		mockDetailsName = "Sun Net (renamed)";
		let tr!: renderer.ReactTestRenderer;
		await renderer.act(async () => {
			tr = renderer.create(<Probe />);
		});
		await flush();
		expect(shown(tr)).toBe("Sun Net");

		await renderer.act(async () => {
			openDetails();
		});
		await flush();
		expect(shown(tr)).toBe("Sun Net (renamed)");
		tr.unmount();
	});

	it("a refocus on the same network never flashes the recent entry's older name", async () => {
		mockDetailsName = "Sun Net (renamed)";
		let tr!: renderer.ReactTestRenderer;
		await renderer.act(async () => {
			tr = renderer.create(<Probe />);
		});
		await flush();
		expect(shown(tr)).toBe("Sun Net (renamed)");

		const openDetails = gate();
		await renderer.act(async () => {
			mockFocus.current!();
		});
		await flush();
		expect(shown(tr)).toBe("Sun Net (renamed)");
		await renderer.act(async () => {
			openDetails();
		});
		await flush();
		tr.unmount();
	});

	it("after a switch, the new network's recent name shows while its row is read", async () => {
		let tr!: renderer.ReactTestRenderer;
		await renderer.act(async () => {
			tr = renderer.create(<Probe />);
		});
		await flush();
		expect(shown(tr)).toBe("Sun Net");

		mockRecent = [{ hash: "moon", name: "Moon Net" }, { hash: "sun", name: "Sun Net" }];
		mockDetailsName = "Moon Net";
		const openDetails = gate();
		await renderer.act(async () => {
			mockFocus.current!();
		});
		await flush();
		expect(shown(tr)).toBe("Moon Net");
		await renderer.act(async () => {
			openDetails();
		});
		await flush();
		expect(shown(tr)).toBe("Moon Net");
		tr.unmount();
	});
});
