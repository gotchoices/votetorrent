/**
 * useSecureSigningOffer.test.tsx — the launch check that opens the first-launch secure signing
 * offer, over the jest AsyncStorage mock and the real storage and device-user modules.
 */

const mockNavigate = jest.fn();

jest.mock("@react-navigation/native", () => ({
	useNavigation: () => ({ navigate: mockNavigate, goBack: jest.fn() }),
}));

import React from "react";
import renderer from "react-test-renderer";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSecureSigningOfferActions, useSecureSigningOfferOnLaunch } from "../useSecureSigningOffer";
import { recordSecureSigningOfferDismissed } from "../../engines/secure-signing-offer";
import { DEVICE_USER_KEY } from "../../engines/device-user";

function Launch() {
	useSecureSigningOfferOnLaunch();
	return null;
}

async function mountLaunch(): Promise<renderer.ReactTestRenderer> {
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<Launch />);
	});
	for (let i = 0; i < 6; i++) {
		await renderer.act(async () => {
			await Promise.resolve();
		});
	}
	return tr;
}

beforeEach(async () => {
	jest.clearAllMocks();
	await AsyncStorage.clear();
});

describe("useSecureSigningOfferOnLaunch", () => {
	it("opens the offer on a fresh install", async () => {
		await mountLaunch();
		expect(mockNavigate).toHaveBeenCalledTimes(1);
		expect(mockNavigate).toHaveBeenCalledWith("SecureSigningOffer");
	});

	it("does not open it when a signing key is already set up on this device", async () => {
		await AsyncStorage.setItem(
			DEVICE_USER_KEY,
			JSON.stringify({ user: { id: "user-1", name: "Officer", activeKeys: [{ key: "02ab", type: "p256", expiration: 1 }] } }),
		);
		await mountLaunch();
		expect(mockNavigate).not.toHaveBeenCalled();
	});

	it("does not open it again after Not now", async () => {
		await recordSecureSigningOfferDismissed("not-now");
		await mountLaunch();
		expect(mockNavigate).not.toHaveBeenCalled();
	});

	it("does not open it when local storage cannot be read", async () => {
		// The jest AsyncStorage mock's methods are already jest.fn()s: a one-shot override, never a
		// spyOn (which would hand back, and permanently change, the same mock).
		(AsyncStorage.getItem as jest.Mock).mockRejectedValueOnce(new Error("storage down"));
		await mountLaunch();
		expect(mockNavigate).not.toHaveBeenCalled();
	});

	it("does not open it after the launching screen has gone", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// The offer-answer read stalls until after unmount; the device-user read that follows is the
		// mock's own (empty storage), so the check WOULD answer "offer" if the hook ignored unmount.
		(AsyncStorage.getItem as jest.Mock).mockImplementationOnce(async () => {
			await gate;
			return null;
		});
		const tr = await mountLaunch();
		await renderer.act(async () => tr.unmount());
		release();
		// A macrotask turn drains every pending microtask, so the whole check has settled.
		await new Promise((resolve) => setImmediate(resolve));
		expect(AsyncStorage.getItem).toHaveBeenCalledTimes(2);
		expect(mockNavigate).not.toHaveBeenCalled();
	});
});

describe("useSecureSigningOfferActions", () => {
	it("falls back to navigate when the navigator has no replace", async () => {
		let actions!: ReturnType<typeof useSecureSigningOfferActions>;
		function Probe() {
			actions = useSecureSigningOfferActions();
			return null;
		}
		await renderer.act(async () => {
			renderer.create(<Probe />);
		});
		actions.setUp();
		expect(mockNavigate).toHaveBeenCalledWith("ProvisionSigningKey", { reason: "first-run", autoStart: true });
	});
});
