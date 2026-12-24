/**
 * NetworkOwnersScreen.test.tsx — Settings > Network owners over the REAL workflows functions
 * (cadre-owners.ts) and a fake node that enforces cadre-core's owner rules.
 */
import React from "react";
import renderer from "react-test-renderer";

const SELF = "A".repeat(43);
const OTHER = "B".repeat(43);
const NEW = "C".repeat(43);

let mockNode: any;

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");
jest.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock("@react-navigation/native", () => ({
	useTheme: () => ({ colors: new Proxy({}, { get: (_t, p) => `c-${String(p)}` }) }),
}));
jest.mock("../../../providers/CadreNodeProvider", () => ({ useCadreNode: () => ({ node: mockNode }) }));
jest.mock("../../../utils/copyToClipboard", () => ({ copyToClipboard: jest.fn(async () => true) }));
jest.mock("../../../components/CustomTextInput", () => {
	const R = require("react");
	return {
		CustomTextInput: (props: any) => R.createElement("TextInput", { testID: `input-${props.title}`, ...props }),
	};
});

import NetworkOwnersScreen from "../NetworkOwnersScreen";

function fakeNode(self: string, ownerKeys: string[]) {
	const owners = new Map<string, string | null>(ownerKeys.map((k) => [k, null]));
	return {
		owners,
		getIdentityOwnerKey: () => ({ publicKeyB64: self, privateKeyB64: "priv" }),
		getSeedBootstrapService: () => ({ canAuthorize: () => true }),
		initializeSeedBootstrap: jest.fn(async () => undefined),
		listOwnerKeys: async () => [...owners].map(([key, label]) => ({ key, label, heldHere: key === self })),
		addOwner: jest.fn(async (key: string, o?: { label?: string }) => {
			if (owners.has(key)) return false;
			owners.set(key, o?.label ?? null);
			return true;
		}),
		planOwnerKeyRemoval: async (key: string) => ({
			refusal: owners.size === 1 ? "last-owner" : key === self ? "self" : null,
			dependents: { owners: [], peers: [] },
		}),
		removeOwner: jest.fn(async (key: string) => ({ removed: owners.delete(key) })),
	};
}

async function render(): Promise<renderer.ReactTestRenderer> {
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<NetworkOwnersScreen />);
	});
	await renderer.act(async () => {
		await Promise.resolve();
	});
	return tr;
}

function pressByTitle(tr: renderer.ReactTestRenderer, title: string) {
	const button = tr.root.findAll((n) => n.props.title === title && typeof n.props.onPress === "function")[0];
	if (!button) throw new Error(`no button titled ${title}`);
	return renderer.act(async () => {
		await button.props.onPress();
	});
}

const text = (tr: renderer.ReactTestRenderer) => JSON.stringify(tr.toJSON());

describe("NetworkOwnersScreen", () => {
	it("a single owner sees itself as the last owner, with no Remove, and its own key to share", async () => {
		mockNode = fakeNode(SELF, [SELF]);
		const tr = await render();
		expect(text(tr)).toContain("networkOwnersLastOwner");
		expect(tr.root.findAll((n) => n.props.title === "networkOwnersRemove")).toHaveLength(0);
		expect(text(tr)).toContain(SELF);
	});

	it("an owner adds another owner only after the explicit confirmation", async () => {
		mockNode = fakeNode(SELF, [SELF]);
		const tr = await render();
		const keyInput = tr.root.findByProps({ testID: "input-networkOwnersAddKey" });
		await renderer.act(async () => keyInput.props.onChangeText(NEW));
		await pressByTitle(tr, "networkOwnersAdd");
		expect(mockNode.addOwner).not.toHaveBeenCalled();
		expect(text(tr)).toContain("networkOwnersAddConfirmBody");
		await pressByTitle(tr, "networkOwnersAddConfirm");
		expect(mockNode.addOwner).toHaveBeenCalledTimes(1);
		expect(mockNode.owners.has(NEW)).toBe(true);
		expect(text(tr)).toContain("networkOwnersAdded");
	});

	it("an owner removes another owner after confirming, never itself", async () => {
		mockNode = fakeNode(SELF, [SELF, OTHER]);
		const tr = await render();
		const removes = tr.root.findAll((n) => n.props.title === "networkOwnersRemove" && typeof n.props.onPress === "function");
		expect(removes).toHaveLength(1);
		await pressByTitle(tr, "networkOwnersRemove");
		await pressByTitle(tr, "networkOwnersRemoveConfirm");
		expect(mockNode.removeOwner).toHaveBeenCalledWith(OTHER, { revouch: { owners: [], peers: [] } });
		expect(mockNode.owners.has(SELF)).toBe(true);
		expect(text(tr)).toContain("networkOwnersLastOwner");
	});

	it("a member that is not an owner sees the list and its key, but no add or remove", async () => {
		mockNode = fakeNode(NEW, [SELF]);
		const tr = await render();
		expect(text(tr)).toContain("networkOwnersThisPhoneKeyMember");
		expect(tr.root.findAll((n) => n.props.testID === "network-owners-add")).toHaveLength(0);
		expect(tr.root.findAll((n) => n.props.title === "networkOwnersRemove")).toHaveLength(0);
	});

	it("shows a connecting message before the node is up", async () => {
		mockNode = null;
		const tr = await render();
		expect(text(tr)).toContain("networkOwnersNotConnected");
	});
});
