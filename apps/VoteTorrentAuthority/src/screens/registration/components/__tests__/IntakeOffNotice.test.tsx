import React from "react";
import renderer, { act } from "react-test-renderer";

const mockRead = jest.fn();
jest.mock("../../officer-intake-key", () => ({ readOfficerIntakeKeyState: (...args: unknown[]) => mockRead(...args) }));
jest.mock("../../../../providers/AppProvider", () => ({
	useApp: () => ({ getEngine: jest.fn(), resolveDeviceSigner: jest.fn() }),
}));
jest.mock("@react-navigation/native", () => {
	const ReactLocal = require("react");
	return {
		useTheme: () => ({ colors: { border: "#ccc", text: "#000" } }),
		useFocusEffect: (cb: () => void | (() => void)) => ReactLocal.useEffect(cb, [cb]),
	};
});
jest.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");

import { IntakeOffNotice } from "../IntakeOffNotice";

async function mount(state: string | Error, canWrite = true, onOpen = jest.fn()) {
	if (state instanceof Error) mockRead.mockRejectedValue(state);
	else mockRead.mockResolvedValue(state);
	let tree!: renderer.ReactTestRenderer;
	await act(async () => {
		tree = renderer.create(<IntakeOffNotice authorityId="a1" canWrite={canWrite} onOpen={onOpen} />);
	});
	return { tree, onOpen };
}

const shown = (tree: renderer.ReactTestRenderer) => tree.root.findAllByProps({ testID: "registration-intake-off-notice" }).length > 0;

describe("IntakeOffNotice", () => {
	beforeEach(() => mockRead.mockReset());

	it("shows the notice and opens Bulk Import / Sync when intake is not enabled", async () => {
		const { tree, onOpen } = await mount("not-enabled");
		expect(shown(tree)).toBe(true);
		expect(mockRead.mock.calls[0][1]).toBe("a1");
		const chip = tree.root.findByProps({ label: "intakeOffNoticeOpen" });
		act(() => chip.props.onPress());
		expect(onOpen).toHaveBeenCalledTimes(1);
	});

	it.each(["enabled", "enabled-contested", "unavailable"])("renders nothing when the state is %s", async (state) => {
		const { tree } = await mount(state);
		expect(shown(tree)).toBe(false);
	});

	it("renders nothing for someone who cannot act on requests", async () => {
		const { tree } = await mount("not-enabled", false);
		expect(shown(tree)).toBe(false);
	});

	it("renders nothing when the state cannot be read", async () => {
		const { tree } = await mount(new Error("boom"));
		expect(shown(tree)).toBe(false);
	});
});
