/** TasksScreen.emptyLinks.test.tsx: an empty Tasks list points a voter-registration officer at Registration Requests. */
import React from "react";
import { Text } from "react-native";
import renderer from "react-test-renderer";

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");
jest.mock("react-i18next", () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

const THEME = {
	colors: {
		primary: "p", background: "b", card: "c", text: "t", border: "bo", notification: "n", error: "e",
		textSecondary: "ts", important: "i", success: "s", accent: "a", warning: "w",
	},
};
const mockNavigate = jest.fn();
const mockSetOptions = jest.fn();
jest.mock("@react-navigation/native", () => ({
	useTheme: () => THEME,
	useNavigation: () => ({ navigate: mockNavigate, setOptions: mockSetOptions, goBack: jest.fn() }),
	useFocusEffect: (cb: () => void | (() => void)) => {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const ReactLib = require("react");
		ReactLib.useEffect(() => {
			cb();
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, []);
	},
}));

async function flush() {
	for (let i = 0; i < 8; i++) {
		// eslint-disable-next-line no-await-in-loop
		await renderer.act(async () => {
			await Promise.resolve();
		});
	}
}
function textContent(node: renderer.ReactTestInstance): string {
	return node.children.map((c) => (typeof c === "string" ? c : textContent(c))).join("");
}
function allText(tr: renderer.ReactTestRenderer): string {
	return tr.root.findAllByType(Text).map(textContent).join(" | ");
}
beforeEach(() => {
	jest.clearAllMocks();
	jest.spyOn(console, "warn").mockImplementation(() => {});
	jest.spyOn(console, "error").mockImplementation(() => {});
	jest.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

jest.mock("../../../engines/engine-factory", () => {
	class NoNetworkEstablishedError extends Error {}
	return { NoNetworkEstablishedError, isNoNetworkEstablishedError: (e: unknown) => e instanceof NoNetworkEstablishedError };
});
const mockGetKeys = jest.fn();
const mockGetSigs = jest.fn();
const mockGetEngine = jest.fn(async (name: string): Promise<any> => {
	if (name === "keysTasksEngine") return { getKeysToRelease: mockGetKeys };
	if (name === "signatureTasksEngine") return { getRequestedSignatures: mockGetSigs, getTaskSigningStatus: async () => null };
	return undefined;
});
const mockAuthorities = jest.fn();
jest.mock("../../../engines/authority-presence", () => ({
	officerAuthoritiesWithScope: (...args: unknown[]) => mockAuthorities(...args),
}));
jest.mock("../../../components/AuthorityPresenceNotice", () => ({ AuthorityPresenceNotice: () => null }));
jest.mock("../../../providers/AppProvider", () => ({
	useApp: () => ({ getEngine: mockGetEngine }),
}));

async function renderScreen() {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const Screen = require("../TasksScreen").default;
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<Screen />);
	});
	await flush();
	return tr;
}

describe("TasksScreen empty state", () => {
	it("E-1: an officer who handles voters gets a button to each authority's Registration Requests", async () => {
		mockGetKeys.mockResolvedValue([]);
		mockGetSigs.mockResolvedValue([]);
		mockAuthorities.mockResolvedValue([{ id: "auth-1", name: "County" }, { id: "auth-2", name: "City" }]);
		const tr = await renderScreen();
		expect(allText(tr)).toContain("noTasks");
		expect(allText(tr)).toContain("noTasksRegistrationRequestsHint");
		const buttons = tr.root.findAll((n) => n.props?.label === "noTasksOpenRegistrationRequests" && typeof n.props?.onPress === "function");
		expect(buttons).toHaveLength(2);
		buttons[1].props.onPress();
		expect(mockNavigate).toHaveBeenCalledWith("RegistrationInbox", { authorityId: "auth-2" });
	});

	it("E-2: an officer with no voter authority sees the plain empty state", async () => {
		mockGetKeys.mockResolvedValue([]);
		mockGetSigs.mockResolvedValue([]);
		mockAuthorities.mockResolvedValue([]);
		const tr = await renderScreen();
		expect(allText(tr)).toContain("noTasks");
		expect(allText(tr)).not.toContain("noTasksRegistrationRequestsHint");
		expect(tr.root.findAll((n) => n.props?.testID === "tasks-empty-registration-requests")).toHaveLength(0);
	});
});
