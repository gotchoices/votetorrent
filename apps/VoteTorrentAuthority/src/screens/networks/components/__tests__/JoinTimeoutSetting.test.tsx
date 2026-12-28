/**
 * Network details' join timeout choice: shows the stored pick (default 5 min), saves a new one per
 * network, and marks exactly one choice selected.
 */
import React from "react";
import renderer, { act } from "react-test-renderer";
import AsyncStorage from "@react-native-async-storage/async-storage";

jest.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, vars?: Record<string, string | number>) => {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const { resources: res } = require("../../../../i18n");
			const value = (res.en.translation as Record<string, string>)[key];
			if (typeof value !== "string") return key;
			return value.replace(/\{\{(\w+)\}\}/g, (_: string, k: string) => String(vars?.[k] ?? ""));
		},
	}),
	initReactI18next: { type: "3rdParty", init: jest.fn() },
}));

jest.mock("@react-navigation/native", () => ({
	useTheme: () => {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const { lightTheme } = require("../../../../theme/themes");
		return lightTheme;
	},
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { JoinTimeoutSetting } = require("../JoinTimeoutSetting");

async function render(hash = "net-a") {
	let tr!: renderer.ReactTestRenderer;
	await act(async () => {
		tr = renderer.create(<JoinTimeoutSetting networkHash={hash} />);
	});
	return tr;
}

/** The composite Pressable for `minutes` (carries onPress and accessibilityState). */
function choice(tr: renderer.ReactTestRenderer, minutes: number) {
	return tr.root.findAll((n) => n.props.testID === `join-timeout-${minutes}` && typeof n.props.onPress === "function")[0]!;
}
const selectedMinutes = (tr: renderer.ReactTestRenderer) =>
	[5, 10, 15, 20, 30, 60].filter((m) => choice(tr, m).props.accessibilityState?.selected === true);

beforeEach(async () => {
	await AsyncStorage.clear();
});

describe("JoinTimeoutSetting", () => {
	it("shows the title, the help, the six choices, and the 15 min default selected", async () => {
		const tr = await render();
		const text = JSON.stringify(tr.toJSON());
		expect(text).toContain("Join timeout");
		expect(text).toContain("How long a phone keeps trying to join this network");
		for (const m of [5, 10, 15, 20, 30, 60]) expect(choice(tr, m)).toBeDefined();
		expect(selectedMinutes(tr)).toEqual([15]);
	});

	it("a press saves the pick for this network only and moves the selection", async () => {
		const tr = await render("net-a");
		await act(async () => {
			choice(tr, 20).props.onPress();
		});
		expect(selectedMinutes(tr)).toEqual([20]);
		expect(await AsyncStorage.getItem("@votetorrent/joinTimeoutMs/net-a")).toBe(String(20 * 60_000));
		expect(await AsyncStorage.getItem("@votetorrent/joinTimeoutMs/net-b")).toBeNull();
	});

	it("reopening shows the saved pick", async () => {
		await AsyncStorage.setItem("@votetorrent/joinTimeoutMs/net-a", String(10 * 60_000));
		const tr = await render("net-a");
		expect(selectedMinutes(tr)).toEqual([10]);
	});
});
