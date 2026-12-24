/**
 * The Authority's binding of the shared background hold: workflow code holds through the workflows port
 * (installed by setUpBackgroundHold), screen duties through useBackgroundHold, "Keep syncing when locked"
 * holds only while both it and Keep screen on are on, and each reason has its own notification title.
 * The shared holder's own behaviour is covered by the Voter's background-hold.test.ts.
 */
import React from "react";
import renderer from "react-test-renderer";
import AsyncStorage from "@react-native-async-storage/async-storage";
import {
	__resetBackgroundHoldForTests,
	backgroundHoldState,
	flushBackgroundHold,
	type BackgroundNotice,
} from "@votetorrent/attestation-native";
import { setBackgroundWorkPort, withBackgroundWork } from "@votetorrent/workflows";
import { useBackgroundHold } from "../background-sync";
import { authorityApprovalNotice, authorityBackgroundNotice, setUpBackgroundHold } from "../background-hold-setup";
import { SettingsProvider, KEEP_SCREEN_ON_KEY, SYNC_WHEN_LOCKED_KEY } from "../../providers/SettingsProvider";
import i18n from "../../i18n";

function fakeAndroid() {
	return {
		start: jest.fn(async (_notice: BackgroundNotice) => true),
		stop: jest.fn(async () => true),
		isRunning: jest.fn(async () => true),
	};
}

function Duty({ active }: { active: boolean }) {
	useBackgroundHold(active, "serve-authority");
	return null;
}

beforeEach(async () => {
	await i18n.changeLanguage("en");
	await AsyncStorage.clear();
});

afterEach(() => {
	__resetBackgroundHoldForTests(undefined);
	setBackgroundWorkPort(undefined);
});

describe("Authority background hold", () => {
	it("workflow code holds through the port setUpBackgroundHold installs, with that reason's notification", async () => {
		const android = fakeAndroid();
		__resetBackgroundHoldForTests({ android });
		setUpBackgroundHold();
		let during: string[] = [];
		await withBackgroundWork("key-generation", async () => {
			during = backgroundHoldState().reasons;
			await flushBackgroundHold();
		});
		await flushBackgroundHold();
		expect(during).toEqual(["key-generation"]);
		expect(android.start).toHaveBeenCalledWith(expect.objectContaining({ title: "Generating the election key…" }));
		expect(android.stop).toHaveBeenCalledTimes(1);
	});

	it("a screen duty holds while mounted and active", async () => {
		const android = fakeAndroid();
		__resetBackgroundHoldForTests({ android });
		let tr!: renderer.ReactTestRenderer;
		renderer.act(() => {
			tr = renderer.create(<Duty active={false} />);
		});
		expect(backgroundHoldState().reasons).toEqual([]);
		renderer.act(() => tr.update(<Duty active />));
		expect(backgroundHoldState().reasons).toEqual(["serve-authority"]);
		await flushBackgroundHold();
		expect(android.start).toHaveBeenCalledTimes(1);
		renderer.act(() => tr.unmount());
		expect(backgroundHoldState().reasons).toEqual([]);
		await flushBackgroundHold();
		expect(android.stop).toHaveBeenCalledTimes(1);
	});

	it.each([
		[false, false, []],
		[true, false, []],
		[false, true, []],
		[true, true, ["stay-connected"]],
	])("Keep syncing when locked = %s, Keep screen on = %s holds %j", async (sync, screenOn, expected) => {
		__resetBackgroundHoldForTests({ android: fakeAndroid() });
		await AsyncStorage.setItem(SYNC_WHEN_LOCKED_KEY, String(sync));
		await AsyncStorage.setItem(KEEP_SCREEN_ON_KEY, String(screenOn));
		let tr!: renderer.ReactTestRenderer;
		await renderer.act(async () => {
			tr = renderer.create(<SettingsProvider>{null}</SettingsProvider>);
		});
		await renderer.act(async () => {
			await Promise.resolve();
		});
		expect(backgroundHoldState().reasons).toEqual(expected);
		renderer.act(() => tr.unmount());
		expect(backgroundHoldState().reasons).toEqual([]);
	});

	it("every reason has its own title in English and Spanish; an unknown reason gets the generic one", async () => {
		const reasons = ["stay-connected", "serve-authority", "peer-sync", "registration-intake", "key-generation", "key-release", "results"];
		for (const lang of ["en", "es"]) {
			await i18n.changeLanguage(lang);
			const titles = reasons.map((r) => authorityBackgroundNotice(r).title);
			expect(new Set(titles).size).toBe(reasons.length);
			for (const title of titles) expect(title).not.toMatch(/^background/);
			expect(authorityBackgroundNotice("something-new").title).toBe(i18n.t("backgroundTitleGeneric"));
			expect(authorityApprovalNotice().title).toBe(i18n.t("backgroundApprovalTitle"));
		}
	});
});
