/**
 * SecureSigningOfferScreen.test.tsx — the first-launch secure signing offer.
 *
 * The real screen, the real actions hook and the real storage module (over the jest AsyncStorage
 * mock); only navigation, translation and the icon font are stood in. The offer opening on launch
 * through the real navigator is proven in navigation/__tests__/secureSigningOfferRoutes.test.tsx.
 */

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");

jest.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
	// The copy tests import the app's i18n module, which registers this plugin at module scope.
	initReactI18next: { type: "3rdParty", init: () => {} },
}));

jest.mock("react-native-safe-area-context", () => ({
	useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const mockNavigate = jest.fn();
const mockReplace = jest.fn();
const mockGoBack = jest.fn();
let mockBeforeRemove: (() => void) | undefined;
const mockAddListener = jest.fn((event: string, cb: () => void) => {
	if (event === "beforeRemove") mockBeforeRemove = cb;
	return () => {
		if (event === "beforeRemove") mockBeforeRemove = undefined;
	};
});

jest.mock("@react-navigation/native", () => ({
	useTheme: () => ({
		colors: {
			background: "sentinel-background",
			card: "sentinel-card",
			text: "sentinel-text",
			textSecondary: "sentinel-textSecondary",
			border: "sentinel-border",
			accent: "sentinel-accent",
			success: "sentinel-success",
			error: "sentinel-error",
			primary: "sentinel-primary",
			dark: "sentinel-dark",
			light: "sentinel-light",
		},
	}),
	useNavigation: () => ({
		navigate: mockNavigate,
		replace: mockReplace,
		goBack: mockGoBack,
		addListener: mockAddListener,
	}),
}));

import React from "react";
import renderer from "react-test-renderer";
import AsyncStorage from "@react-native-async-storage/async-storage";
import SecureSigningOfferScreen from "../SecureSigningOfferScreen";
import { SECURE_SIGNING_OFFER_KEY, shouldOfferSecureSigning } from "../../../engines/secure-signing-offer";
import { resources } from "../../../i18n";

async function flush(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await renderer.act(async () => {
			await Promise.resolve();
		});
	}
}

async function renderScreen(): Promise<renderer.ReactTestRenderer> {
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<SecureSigningOfferScreen />);
	});
	await flush();
	return tr;
}

function pressable(tr: renderer.ReactTestRenderer, testID: string) {
	const nodes = tr.root.findAll((n) => n.props.testID === testID && typeof n.props.onPress === "function");
	expect(nodes.length).toBeGreaterThan(0);
	return nodes[0]!;
}

async function press(tr: renderer.ReactTestRenderer, testID: string): Promise<void> {
	await renderer.act(async () => {
		pressable(tr, testID).props.onPress();
	});
	await flush();
}

async function storedAnswer(): Promise<unknown> {
	const raw = await AsyncStorage.getItem(SECURE_SIGNING_OFFER_KEY);
	return raw === null ? null : JSON.parse(raw);
}

const OFFER_KEYS = [
	"secureSigningOfferHeading",
	"secureSigningOfferWhy",
	"secureSigningOfferBenefit",
	"secureSigningOfferNeedsBiometrics",
	"secureSigningOfferSetUpButton",
	"secureSigningOfferNotNowButton",
	"secureSigningOfferLaterHint",
] as const;

beforeEach(async () => {
	jest.clearAllMocks();
	mockBeforeRemove = undefined;
	await AsyncStorage.clear();
});

describe("SecureSigningOfferScreen", () => {
	it("explains why, says how to add a fingerprint or face, and offers Set up and Not now", async () => {
		const tr = await renderScreen();
		const json = JSON.stringify(tr.toJSON());
		for (const key of OFFER_KEYS) {
			// CustomButton upper-cases its title.
			expect(json.includes(key) || json.includes(key.toUpperCase())).toBe(true);
		}
		expect(tr.root.findAllByProps({ testID: "secure-signing-offer-biometrics-note" })).not.toHaveLength(0);
	});

	it("Set up starts the existing first-run setup in place of the offer, and records no dismissal", async () => {
		const tr = await renderScreen();
		await press(tr, "secure-signing-offer-set-up-button");

		expect(mockReplace).toHaveBeenCalledTimes(1);
		expect(mockReplace).toHaveBeenCalledWith("ProvisionSigningKey", { reason: "first-run", autoStart: true });
		expect(mockGoBack).not.toHaveBeenCalled();

		// The replace removes the offer: that removal is not a dismissal.
		await renderer.act(async () => mockBeforeRemove?.());
		await flush();
		expect(await storedAnswer()).toBeNull();
		// Finishing setup is what keeps the offer away (the stored device user), not this screen.
		expect(await shouldOfferSecureSigning()).toBe(true);
	});

	it("Not now dismisses it for good and returns to the app", async () => {
		const tr = await renderScreen();
		await press(tr, "secure-signing-offer-not-now-button");

		expect(mockGoBack).toHaveBeenCalledTimes(1);
		expect(mockReplace).not.toHaveBeenCalled();
		expect(mockNavigate).not.toHaveBeenCalled();
		expect(await storedAnswer()).toMatchObject({ dismissed: "not-now" });
		expect(await shouldOfferSecureSigning()).toBe(false);

		// The goBack's own removal never records over the choice.
		await renderer.act(async () => mockBeforeRemove?.());
		await flush();
		expect(await storedAnswer()).toMatchObject({ dismissed: "not-now" });
	});

	it("a second tap does nothing", async () => {
		const tr = await renderScreen();
		await press(tr, "secure-signing-offer-not-now-button");
		await press(tr, "secure-signing-offer-not-now-button");
		await press(tr, "secure-signing-offer-set-up-button");
		expect(mockGoBack).toHaveBeenCalledTimes(1);
		expect(mockReplace).not.toHaveBeenCalled();
	});

	it("leaving with Back counts as Not now", async () => {
		await renderScreen();
		expect(mockBeforeRemove).toBeDefined();
		await renderer.act(async () => mockBeforeRemove?.());
		await flush();
		expect(await storedAnswer()).toMatchObject({ dismissed: "closed" });
		expect(await shouldOfferSecureSigning()).toBe(false);
	});
});

describe("SecureSigningOfferScreen copy", () => {
	const locales = { en: resources.en.translation, es: resources.es.translation } as Record<string, Record<string, string>>;

	it.each(Object.keys(locales))("%s: every offer string exists and is plain language", (locale) => {
		for (const key of OFFER_KEYS) {
			const value = locales[locale]![key];
			expect(typeof value).toBe("string");
			expect(value!.length).toBeGreaterThan(0);
			// No phase or plan numbers, no internal ids: the offer copy has no digits at all.
			expect(value).not.toMatch(/\d/);
			// No raw error text or internal jargon.
			expect(value).not.toMatch(/error|exception|undefined|null|keystore|attest|biometricprompt|D-\d/i);
		}
	});

	it("the English copy names the reasons and the fix the request asked for", () => {
		const en = locales.en!;
		expect(en.secureSigningOfferWhy).toMatch(/creating or joining a network/);
		expect(en.secureSigningOfferWhy).toMatch(/approving voters/);
		expect(en.secureSigningOfferWhy).toMatch(/keyholder seat/);
		expect(en.secureSigningOfferWhy).toMatch(/fingerprint or face/);
		expect(en.secureSigningOfferBenefit).toMatch(/won't stop partway/);
		expect(en.secureSigningOfferNeedsBiometrics).toMatch(/phone's settings/);
	});
});
