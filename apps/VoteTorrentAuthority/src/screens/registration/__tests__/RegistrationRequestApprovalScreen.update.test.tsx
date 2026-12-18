/**
 * "Update registration" on the officer's request review: the request is named an update ("Update:" and the
 * name), the fields it changes are listed old -> new, a stale update (made from details that have since
 * changed) cannot be approved, and the engine's update refusals map to catalog copy, never engine text.
 * Every engine is a jest.fn() stub: this proves the screen's contract, not the engine (vote-engine
 * registration-update.spec.ts proves the engine).
 */
import React from "react";
import renderer from "react-test-renderer";
import { buildUpdateChangeRows } from "../RegistrationRequestApprovalScreen";

const EXP = "2099-01-01T00:00:00.000Z";
const BASE = { privateCid: "cid-private", publicCid: "cid-public" };

const mockRead: any = {
	requestId: "req-u",
	authorityId: "auth-1",
	requesterKey: "requester-key-1",
	issuerType: "registrant",
	payload: {
		registrant: { id: "r-1", authorityId: "auth-1", expiration: EXP },
		public: { lastName: "Doe", firstName: "Janet" },
		private: { expiration: EXP, details: [{ name: "phone", value: "222" }] },
		update: { registrantId: "r-1", deviceKey: "device-1", base: BASE, deviceSignature: "sig" },
	},
	payloadCid: "cid-1",
	status: "p",
	submittedAt: "2026-12-08T09:00:00Z",
	receivedAt: "2026-12-08T09:00:01Z",
};
const mockTask: any = {
	type: "signature",
	network: {},
	userId: "u1",
	signatureType: "registrant",
	requestId: "req-u",
	payload: mockRead.payload,
	submittedAt: mockRead.submittedAt,
	issuerType: "registrant",
};

let mockRegistrantCids: any = { ...BASE };
const mockCompleteSignature = jest.fn(async (_t: any, _r: any): Promise<any> => undefined);
const mockRegistrationEngine = {
	getRegistrationRequest: jest.fn(async () => mockRead),
	getPriorRejections: jest.fn(async () => []),
	getLikelyDuplicateRequests: jest.fn(async () => []),
	getDuplicateClosure: jest.fn(async () => undefined),
	getStaleCloseAvailability: jest.fn(async () => undefined),
	getRegistrant: jest.fn(async () => ({ id: "r-1", authorityId: "auth-1", status: "a", expiration: EXP, signorKey: "s", signature: "s", ...mockRegistrantCids })),
	getRegistrantPublic: jest.fn(async () => ({ cid: "cid-public", registrantId: "r-1", lastName: "Doe", firstName: "Jane" })),
	getRegistrantPrivate: jest.fn(async () => ({
		cid: "cid-private",
		registrantId: "r-1",
		expiration: EXP,
		privateDetails: [
			{ name: "phone", value: "111" },
			{ name: "email", value: "jane@example.org" },
		],
		detailsAccess: "opened",
	})),
	getRegistrantSelective: jest.fn(async () => undefined),
};
const mockSignatureTasksEngine = {
	getRequestedSignatures: jest.fn(async () => [mockTask]),
	getSignatureDigest: jest.fn(async () => new Uint8Array([1])),
	completeSignature: mockCompleteSignature,
	getRegistrantSigningStatus: jest.fn(async () => ({ threshold: 1, signed: 0, reached: false, unreachable: false })),
};
const mockGetEngine = jest.fn(async (name: string): Promise<any> =>
	name === "registration" ? mockRegistrationEngine : name === "signatureTasksEngine" ? mockSignatureTasksEngine : null
);
const mockSigner = jest.fn(async () => ({ signature: "s", signerKey: "k", signerUserId: "u" }));

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");
jest.mock("react-native-safe-area-context", () => ({
	useSafeAreaInsets: () => ({ top: 0, bottom: 34, left: 0, right: 0 }),
}));
jest.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock("@react-navigation/native", () => ({
	useFocusEffect: (cb: () => void | (() => void)) => {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		require("react").useEffect(() => cb(), [cb]);
	},
	dark: false,
	useTheme: () => ({ dark: false, colors: new Proxy({}, { get: () => "c" }) }),
	useNavigation: () => ({ navigate: jest.fn(), goBack: jest.fn(), setOptions: jest.fn(), push: jest.fn() }),
	useRoute: () => ({ params: { requestId: "req-u", authorityId: "auth-1" } }),
}));
jest.mock("../../../providers/AppProvider", () => ({ useApp: () => ({ getEngine: mockGetEngine }) }));
jest.mock("../../../engines/device-signer", () => ({ createDeviceSigner: async () => mockSigner }));
jest.mock("../../../hooks/useCurrentOfficerScopes", () => ({
	useCurrentOfficerScopes: () => ({ scopes: ["vrg"], loading: false, refresh: () => undefined }),
}));
jest.mock("../../../providers/SettingsProvider", () => ({ useSettings: () => ({ showHelpIcons: false }) }));

async function flush(n = 12) {
	await renderer.act(async () => {
		for (let i = 0; i < n; i++) await Promise.resolve();
	});
}
async function renderScreen(): Promise<renderer.ReactTestRenderer> {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const Screen = require("../RegistrationRequestApprovalScreen").default;
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<Screen />);
	});
	await flush();
	return tr;
}
function findJson(node: any, testID: string): any {
	if (node === null || node === undefined) return undefined;
	if (Array.isArray(node)) {
		for (const c of node) {
			const f = findJson(c, testID);
			if (f !== undefined) return f;
		}
		return undefined;
	}
	if (node.props?.testID === testID) return node;
	return node.children ? findJson(node.children, testID) : undefined;
}
function text(tr: renderer.ReactTestRenderer, testID: string): string {
	const n = findJson(tr.toJSON(), testID);
	return n === undefined ? "" : JSON.stringify(n);
}
function exists(tr: renderer.ReactTestRenderer, testID: string) {
	return tr.root.findAllByProps({ testID }).length > 0;
}
function pressable(tr: renderer.ReactTestRenderer, testID: string) {
	const w = tr.root.findAllByProps({ testID })[0];
	return [w, ...w.findAll(() => true)].find((n) => typeof n.props.onPress === "function");
}
function isDisabled(tr: renderer.ReactTestRenderer, testID: string) {
	const w = tr.root.findAllByProps({ testID })[0];
	return [w, ...w.findAll(() => true)].find((n) => "disabled" in n.props)?.props.disabled === true;
}

beforeEach(() => {
	jest.clearAllMocks();
	mockRegistrantCids = { ...BASE };
});

describe("registration update review", () => {
	it("UP-1 names the request an update and lists only the changed fields, old -> new, with removals", async () => {
		const tr = await renderScreen();
		expect(text(tr, "registration-request-approval-update-title")).toContain("registrationRequestUpdatePrefix");
		expect(text(tr, "registration-request-approval-update-title")).toContain("Doe, Janet");
		expect(text(tr, "registration-request-approval-update-old-public-firstname")).toContain("Jane");
		expect(text(tr, "registration-request-approval-update-new-public-firstname")).toContain("Janet");
		expect(text(tr, "registration-request-approval-update-old-private-phone")).toContain("111");
		expect(text(tr, "registration-request-approval-update-new-private-phone")).toContain("222");
		expect(text(tr, "registration-request-approval-update-new-private-email")).toContain("registrationRequestUpdateRemovedValue");
		// An unchanged field is not listed.
		expect(exists(tr, "registration-request-approval-update-change-public-lastname")).toBe(false);
		expect(exists(tr, "registration-request-approval-update-stale")).toBe(false);
	});

	it("UP-2 a stale update (the details changed since) is flagged and cannot be approved", async () => {
		mockRegistrantCids = { privateCid: "cid-private-newer", publicCid: "cid-public" };
		const tr = await renderScreen();
		await renderer.act(async () => {
			pressable(tr, "verification-checklist-toggle-id")!.props.onPress();
		});
		expect(text(tr, "registration-request-approval-update-stale")).toContain("registrationRequestUpdateRefusedStale");
		expect(isDisabled(tr, "registration-request-approval-approve")).toBe(true);
	});

	it("UP-3 an engine refusal of the update reads as its catalog copy, never the engine text", async () => {
		const tr = await renderScreen();
		await renderer.act(async () => {
			pressable(tr, "verification-checklist-toggle-id")!.props.onPress();
		});
		expect(isDisabled(tr, "registration-request-approval-approve")).toBe(false);
		mockCompleteSignature.mockImplementationOnce(async () => {
			throw Object.assign(new Error("RegistrationRequest req-u: the registration update cannot be applied (device-proof-invalid)"), {
				name: "RegistrationUpdateRefusedError",
				code: "device-proof-invalid",
			});
		});
		await renderer.act(async () => {
			pressable(tr, "registration-request-approval-approve")!.props.onPress();
		});
		await flush(30);
		const error = text(tr, "registration-request-approval-error");
		expect(error).toContain("registrationRequestUpdateRefusedProof");
		expect(error).not.toContain("req-u");
	});

	it("UP-4 buildUpdateChangeRows compares only public fields when the sealed tiers were not read here", () => {
		const rows = buildUpdateChangeRows(mockRead, {
			registrantId: "r-1",
			public: { lastName: "Doe", firstName: "Jane" },
			access: "unread",
			stale: false,
		});
		expect(rows.map((r) => r.key)).toEqual(["public-firstname"]);
		expect(rows[0]).toMatchObject({ oldValue: "Jane", newValue: "Janet", labelKey: "registrationRequestFieldFirstName" });
	});

	it("UP-5 a new registration (no update claim) shows no update block and reads no registrant", async () => {
		const { update: _u, ...payload } = mockRead.payload;
		mockRegistrationEngine.getRegistrationRequest.mockImplementationOnce(async () => ({ ...mockRead, payload }));
		const tr = await renderScreen();
		expect(exists(tr, "registration-request-approval-update")).toBe(false);
		expect(mockRegistrationEngine.getRegistrant).not.toHaveBeenCalled();
	});
});
