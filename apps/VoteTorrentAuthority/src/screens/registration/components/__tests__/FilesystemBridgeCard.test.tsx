/**
 * FilesystemBridgeCard.test.tsx — the phone's filesystem bridge card: "Import request files"
 * (pick -> importPickedBridgeFiles -> summary + onImported) and "Export decisions"
 * (buildFilesystemDecisionExport -> writeShareFile -> share/save).
 *
 * The picker seam, the two workflow functions, the native file seam, the document picker, useApp
 * and the device-signing error handler are all mocked; the card itself is real. Presses go
 * through the HOST node's `onClick` (as PendingAdminChangeCard.test.tsx does), so a disabled
 * control really refuses the press rather than the test calling the handler around it.
 */

import React from "react";
import renderer, { act } from "react-test-renderer";
import { Platform } from "react-native";

jest.mock("react-native-vector-icons/FontAwesome6", () => "FontAwesome6");

// t() echoes its key, plus `|k=v,...` when options are given.
jest.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) =>
			options && Object.keys(options).length > 0
				? key +
				  "|" +
				  Object.entries(options)
						.map(([k, v]) => k + "=" + String(v))
						.join(",")
				: key,
	}),
}));

jest.mock("@react-navigation/native", () => ({
	useTheme: () => ({
		colors: {
			primary: "p",
			background: "b",
			card: "c",
			text: "t",
			border: "bo",
			notification: "n",
			error: "e",
			textSecondary: "ts",
			important: "i",
			success: "s",
			accent: "a",
			warning: "w",
			dark: "d",
			light: "l",
		},
	}),
}));

const mockGetEngine = jest.fn(async () => ({}));
const mockSignFn = jest.fn(async (_digest: Uint8Array) => ({ signerUserId: "u1", signerKey: "k1", signature: "sig1" }));
const mockResolveDeviceSigner = jest.fn(async () => mockSignFn);
// Absent by default (an older context), set per test to the action-bound signer.
const mockActionSigner: { current: jest.Mock | undefined } = { current: undefined };
jest.mock("../../../../providers/AppProvider", () => ({
	useApp: () => ({
		getEngine: mockGetEngine,
		resolveDeviceSigner: mockResolveDeviceSigner,
		resolveActionDeviceSigner: mockActionSigner.current,
	}),
}));

const mockHandleDeviceSigningError = jest.fn((_err: unknown): { handled: boolean; message?: string } => ({
	handled: false,
	message: undefined,
}));
jest.mock("../../../../hooks/useDeviceSigningErrorHandler", () => ({
	useDeviceSigningErrorHandler: () => mockHandleDeviceSigningError,
}));

const mockPickBridgeFiles = jest.fn();
jest.mock("../../../../engines/pick-bridge-files", () => ({
	MAX_BRIDGE_FILES_PER_PICK: 200,
	pickBridgeFiles: (...a: unknown[]) => mockPickBridgeFiles(...a),
}));

const mockImportPickedBridgeFiles = jest.fn();
const mockBuildFilesystemDecisionExport = jest.fn();
jest.mock("@votetorrent/workflows/authority", () => ({
	importPickedBridgeFiles: (...a: unknown[]) => mockImportPickedBridgeFiles(...a),
	buildFilesystemDecisionExport: (...a: unknown[]) => mockBuildFilesystemDecisionExport(...a),
}));

const mockWriteShareFile = jest.fn();
const mockShareFileAndroid = jest.fn();
jest.mock("@votetorrent/attestation-native", () => {
	class FileShareError extends Error {
		code: string;
		constructor(code: string) {
			super(code);
			this.code = code;
		}
	}
	return {
		FileShareError,
		writeShareFile: (...a: unknown[]) => mockWriteShareFile(...a),
		shareFileAndroid: (...a: unknown[]) => mockShareFileAndroid(...a),
	};
});

const mockSaveDocuments = jest.fn();
jest.mock(
	"@react-native-documents/picker",
	() => ({
		saveDocuments: (...a: unknown[]) => mockSaveDocuments(...a),
		errorCodes: { OPERATION_CANCELED: "OPERATION_CANCELED" },
		isErrorWithCode: (e: any) => typeof e?.code === "string",
	}),
	{ virtual: true },
);

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { FilesystemBridgeCard } = require("../FilesystemBridgeCard");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { Share } = require("react-native");

const AUTHORITY_ID = "auth-1";
const URI = "file:///cache/decisions-0001.json";
const FILE_NAME = "decisions-0001.json";
const ORIGINAL_OS = Platform.OS;

function setOS(os: "android" | "ios") {
	Object.defineProperty(Platform, "OS", { configurable: true, get: () => os });
}

async function flush(): Promise<void> {
	for (let i = 0; i < 6; i++) {
		await act(async () => {
			await Promise.resolve();
		});
	}
}

interface Props {
	disabled?: boolean;
	onImported?: jest.Mock;
	onSigningError?: jest.Mock;
	onActionStart?: jest.Mock;
	intakeOff?: boolean;
}

async function mount(props: Props = {}) {
	const p = {
		authorityId: AUTHORITY_ID,
		disabled: props.disabled ?? false,
		onImported: props.onImported ?? jest.fn(),
		onSigningError: props.onSigningError ?? jest.fn(),
		onActionStart: props.onActionStart ?? jest.fn(),
		intakeOff: props.intakeOff,
	};
	let tr!: renderer.ReactTestRenderer;
	await act(async () => {
		tr = renderer.create(<FilesystemBridgeCard {...p} />);
	});
	return { tr, props: p };
}

function hostNode(tr: renderer.ReactTestRenderer, id: string) {
	const nodes = tr.root.findAll((n) => typeof n.type === "string" && n.props.testID === id);
	expect(nodes.length).toBeGreaterThan(0);
	return nodes[0]!;
}

function exists(tr: renderer.ReactTestRenderer, id: string): boolean {
	return tr.root.findAll((n) => n.props.testID === id).length > 0;
}

/** Text of the subtree under the host node carrying `id`. */
function textOf(tr: renderer.ReactTestRenderer, id: string): string {
	const parts: string[] = [];
	const visit = (n: renderer.ReactTestInstance | string): void => {
		if (typeof n === "string") parts.push(n);
		else n.children.forEach(visit);
	};
	visit(hostNode(tr, id));
	return parts.join("");
}

/** A real press: the host node's onClick goes through Pressability, which honours `disabled`. */
async function press(tr: renderer.ReactTestRenderer, id: string): Promise<void> {
	const node = hostNode(tr, id);
	await act(async () => {
		node.props.onClick({ nativeEvent: {}, persist: () => {} });
	});
	await flush();
}

function importReport(overrides: Record<string, unknown> = {}) {
	return {
		syncedAt: "2026-12-09T00:00:00Z",
		imported: 3,
		pending: 1,
		errorItemIds: ["req-0007"],
		unreadable: { "not-json": 1 },
		otherAuthority: 2,
		...overrides,
	};
}

let infoSpy: jest.SpyInstance | undefined;
let shareSpy: jest.SpyInstance | undefined;

beforeEach(() => {
	jest.clearAllMocks();
	setOS("android");
	mockResolveDeviceSigner.mockImplementation(async () => mockSignFn);
	mockActionSigner.current = undefined;
	mockHandleDeviceSigningError.mockImplementation(() => ({ handled: false, message: undefined }));
	infoSpy = jest.spyOn(console, "info").mockImplementation(() => undefined);
});

afterEach(() => {
	setOS(ORIGINAL_OS as "android" | "ios");
	infoSpy?.mockRestore();
	shareSpy?.mockRestore();
	shareSpy = undefined;
});

describe("FilesystemBridgeCard — import", () => {
	it("passes the picked texts and the authority id to importPickedBridgeFiles, shows the counts, and calls onImported", async () => {
		const files = [
			{ name: "001-a.json", text: '{"a":1}' },
			{ name: "002-b.json", text: '{"b":2}' },
		];
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files, tooLarge: 1, unreadable: 2 });
		mockImportPickedBridgeFiles.mockResolvedValue(importReport());
		const { tr, props } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(props.onActionStart).toHaveBeenCalledTimes(1);
		expect(mockPickBridgeFiles).toHaveBeenCalledTimes(1);
		expect(mockImportPickedBridgeFiles).toHaveBeenCalledTimes(1);
		const arg = mockImportPickedBridgeFiles.mock.calls[0]![0];
		expect(arg.authorityId).toBe(AUTHORITY_ID);
		expect(arg.files).toEqual(files);
		expect(arg.deps.getEngine).toBe(mockGetEngine);
		expect(typeof arg.sign).toBe("function");

		expect(textOf(tr, "filesystem-bridge-imported")).toBe("bulkImportSyncImportedCountLabel|count=3");
		// A count of exactly 1 takes the singular key ("1 error", not "1 errors").
		expect(textOf(tr, "filesystem-bridge-pending")).toBe("bulkImportSyncPendingCountLabelOne|count=1");
		expect(textOf(tr, "filesystem-bridge-errors")).toBe("bulkImportSyncErrorCountLabelOne|count=1");
		// 1 refused by the import + 2 the picker could not read
		expect(textOf(tr, "filesystem-bridge-unreadable")).toBe("bulkImportSyncFilesystemUnreadableLabel|count=3");
		expect(textOf(tr, "filesystem-bridge-too-large")).toBe("bulkImportSyncFilesystemTooLargeLabelOne|count=1");
		expect(textOf(tr, "filesystem-bridge-other-authority")).toBe(
			"bulkImportSyncFilesystemOtherAuthorityLabel|count=2",
		);

		expect(props.onImported).toHaveBeenCalledTimes(1);
		expect(props.onImported).toHaveBeenCalledWith({
			syncedAt: "2026-12-09T00:00:00Z",
			imported: 3,
			pending: 1,
			errorItemIds: ["req-0007"],
		});
		// an import that signed nothing never resolved the signer
		expect(mockResolveDeviceSigner).not.toHaveBeenCalled();
	});

	it("a clean import hides the pending / error / unreadable / too-large / other-authority lines", async () => {
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }], tooLarge: 0, unreadable: 0 });
		mockImportPickedBridgeFiles.mockResolvedValue(
			importReport({ pending: 0, errorItemIds: [], unreadable: {}, otherAuthority: 0 }),
		);
		const { tr } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(exists(tr, "filesystem-bridge-imported")).toBe(true);
		for (const id of [
			"filesystem-bridge-pending",
			"filesystem-bridge-errors",
			"filesystem-bridge-unreadable",
			"filesystem-bridge-too-large",
			"filesystem-bridge-other-authority",
		]) {
			expect(exists(tr, id)).toBe(false);
		}
	});

	it("counts of 1 take the singular key for every line; other counts keep the plural key", async () => {
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }], tooLarge: 2, unreadable: 0 });
		mockImportPickedBridgeFiles.mockResolvedValue(
			importReport({ imported: 1, pending: 2, errorItemIds: ["a", "b"], unreadable: { "not-json": 1 }, otherAuthority: 1 }),
		);
		const { tr } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(textOf(tr, "filesystem-bridge-imported")).toBe("bulkImportSyncImportedCountLabelOne|count=1");
		expect(textOf(tr, "filesystem-bridge-pending")).toBe("bulkImportSyncPendingCountLabel|count=2");
		expect(textOf(tr, "filesystem-bridge-errors")).toBe("bulkImportSyncErrorCountLabel|count=2");
		expect(textOf(tr, "filesystem-bridge-unreadable")).toBe("bulkImportSyncFilesystemUnreadableLabelOne|count=1");
		expect(textOf(tr, "filesystem-bridge-too-large")).toBe("bulkImportSyncFilesystemTooLargeLabel|count=2");
		expect(textOf(tr, "filesystem-bridge-other-authority")).toBe(
			"bulkImportSyncFilesystemOtherAuthorityLabelOne|count=1",
		);
	});

	it("with Encrypted Intake off the card says so before any import, and keeps saying it after a failed one", async () => {
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }], tooLarge: 0, unreadable: 0 });
		mockImportPickedBridgeFiles.mockResolvedValue(
			importReport({ imported: 0, pending: 2, errorItemIds: ["a", "b"], unreadable: {}, otherAuthority: 0 }),
		);
		const { tr } = await mount({ intakeOff: true });

		expect(textOf(tr, "filesystem-bridge-intake-off")).toBe("bulkImportSyncFilesystemIntakeOffHint");
		await press(tr, "filesystem-bridge-import");
		expect(textOf(tr, "filesystem-bridge-intake-off")).toBe("bulkImportSyncFilesystemIntakeOffHint");
		expect(textOf(tr, "filesystem-bridge-errors")).toBe("bulkImportSyncErrorCountLabel|count=2");
	});

	it("with Encrypted Intake on (or unknown) there is no intake hint", async () => {
		const { tr } = await mount();
		expect(exists(tr, "filesystem-bridge-intake-off")).toBe(false);
	});

	it("a cancelled pick calls nothing else and shows no summary", async () => {
		mockPickBridgeFiles.mockResolvedValue({ kind: "cancelled" });
		const { tr, props } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(mockPickBridgeFiles).toHaveBeenCalledTimes(1);
		expect(mockImportPickedBridgeFiles).not.toHaveBeenCalled();
		expect(props.onImported).not.toHaveBeenCalled();
		expect(props.onSigningError).not.toHaveBeenCalled();
		expect(mockResolveDeviceSigner).not.toHaveBeenCalled();
		expect(exists(tr, "filesystem-bridge-import-summary")).toBe(false);
		expect(exists(tr, "filesystem-bridge-import-notice")).toBe(false);
	});

	it("too-many and picker-error picks show the notice and import nothing", async () => {
		mockPickBridgeFiles.mockResolvedValueOnce({ kind: "too-many" });
		const { tr } = await mount();
		await press(tr, "filesystem-bridge-import");
		expect(textOf(tr, "filesystem-bridge-import-notice")).toBe("bulkImportSyncFilesystemTooMany|max=200");

		mockPickBridgeFiles.mockResolvedValueOnce({ kind: "unreadable", reason: "picker-error" });
		await press(tr, "filesystem-bridge-import");
		expect(textOf(tr, "filesystem-bridge-import-notice")).toBe("bulkImportSyncFilesystemPickFailed");

		expect(mockImportPickedBridgeFiles).not.toHaveBeenCalled();
	});

	it("sign() resolves the device signer lazily, once, and signs with it", async () => {
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }], tooLarge: 0, unreadable: 0 });
		mockImportPickedBridgeFiles.mockImplementation(async ({ sign }: { sign: (d: Uint8Array) => Promise<unknown> }) => {
			await sign(new Uint8Array([1]));
			await sign(new Uint8Array([2]));
			return importReport();
		});
		const { tr, props } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(mockResolveDeviceSigner).toHaveBeenCalledTimes(1);
		expect(mockSignFn).toHaveBeenCalledTimes(2);
		expect(props.onSigningError).not.toHaveBeenCalled();
		expect(props.onImported).toHaveBeenCalledTimes(1);
	});

	it("with the action-bound signer, one import is ONE signing action: resolved once with an action that has ended by the time the import settles", async () => {
		const seen: Array<{ id: string; ended: boolean }> = [];
		mockActionSigner.current = jest.fn(async (action: { id: string; ended: boolean }) => {
			seen.push(action);
			return mockSignFn;
		});
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }, { text: "{}" }], tooLarge: 0, unreadable: 0 });
		let endedDuringImport: boolean | undefined;
		mockImportPickedBridgeFiles.mockImplementation(async ({ sign }: { sign: (d: Uint8Array) => Promise<unknown> }) => {
			await sign(new Uint8Array([1]));
			await sign(new Uint8Array([2]));
			endedDuringImport = seen[0]?.ended;
			return importReport();
		});
		const { tr } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(mockActionSigner.current).toHaveBeenCalledTimes(1);
		expect(mockResolveDeviceSigner).not.toHaveBeenCalled();
		expect(mockSignFn).toHaveBeenCalledTimes(2);
		expect(seen[0]?.id).toMatch(/^vt-act-/);
		expect(endedDuringImport).toBe(false);
		expect(seen[0]?.ended).toBe(true);
	});

	it("a signer failure absorbed by the import still routes through the handler and onSigningError gets the mapped copy", async () => {
		const signerError = Object.assign(new Error("RAW-SIGNER-TEXT"), { code: "E_BIOMETRIC_LOCKOUT" });
		mockResolveDeviceSigner.mockImplementation(async () => {
			throw signerError;
		});
		mockHandleDeviceSigningError.mockImplementation(() => ({ handled: false, message: "mapped-copy" }));
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }], tooLarge: 0, unreadable: 0 });
		mockImportPickedBridgeFiles.mockImplementation(async ({ sign }: { sign: (d: Uint8Array) => Promise<unknown> }) => {
			// the import absorbs the failure into a per-request error
			try {
				await sign(new Uint8Array([1]));
			} catch {
				return importReport({ errorItemIds: ["assoc-1"] });
			}
			return importReport();
		});
		const { tr, props } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(mockHandleDeviceSigningError).toHaveBeenCalledWith(signerError);
		expect(props.onSigningError).toHaveBeenCalledTimes(1);
		expect(props.onSigningError).toHaveBeenCalledWith("mapped-copy");
		// the import's own report is still shown and forwarded
		expect(props.onImported).toHaveBeenCalledWith(expect.objectContaining({ errorItemIds: ["assoc-1"] }));
		expect(JSON.stringify(tr.toJSON())).not.toContain("RAW-SIGNER-TEXT");
	});

	it("a signer failure that rejects the import routes the SIGNER error to the handler, shows no import-failed notice", async () => {
		const signerError = Object.assign(new Error("RAW-SIGNER-TEXT"), { code: "E_KEY_INVALIDATED" });
		mockResolveDeviceSigner.mockImplementation(async () => {
			throw signerError;
		});
		mockHandleDeviceSigningError.mockImplementation(() => ({ handled: false, message: "mapped-copy" }));
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }], tooLarge: 0, unreadable: 0 });
		mockImportPickedBridgeFiles.mockImplementation(async ({ sign }: { sign: (d: Uint8Array) => Promise<unknown> }) => {
			try {
				await sign(new Uint8Array([1]));
			} catch {
				throw new Error("wrapped by the workflow");
			}
			return importReport();
		});
		const { tr, props } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(mockHandleDeviceSigningError).toHaveBeenCalledWith(signerError);
		expect(props.onSigningError).toHaveBeenCalledWith("mapped-copy");
		expect(props.onImported).not.toHaveBeenCalled();
		expect(exists(tr, "filesystem-bridge-import-notice")).toBe(false);
	});

	it("a handled signer outcome (cancellation) shows nothing", async () => {
		mockResolveDeviceSigner.mockImplementation(async () => {
			throw Object.assign(new Error("cancel"), { code: "E_USER_CANCEL" });
		});
		mockHandleDeviceSigningError.mockImplementation(() => ({ handled: true }));
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }], tooLarge: 0, unreadable: 0 });
		mockImportPickedBridgeFiles.mockImplementation(async ({ sign }: { sign: (d: Uint8Array) => Promise<unknown> }) => {
			await sign(new Uint8Array([1]));
			return importReport();
		});
		const { tr, props } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(mockHandleDeviceSigningError).toHaveBeenCalledTimes(1);
		expect(props.onSigningError).not.toHaveBeenCalled();
		expect(exists(tr, "filesystem-bridge-import-notice")).toBe(false);
	});

	it("a non-signing import failure shows the import-failed notice and never the error's text", async () => {
		mockPickBridgeFiles.mockResolvedValue({ kind: "picked", files: [{ text: "{}" }], tooLarge: 0, unreadable: 0 });
		mockImportPickedBridgeFiles.mockRejectedValue(new Error("ENGINE-SECRET-TEXT"));
		const { tr, props } = await mount();

		await press(tr, "filesystem-bridge-import");

		expect(textOf(tr, "filesystem-bridge-import-notice")).toBe("bulkImportSyncFilesystemImportFailed");
		expect(props.onSigningError).not.toHaveBeenCalled();
		expect(JSON.stringify(tr.toJSON())).not.toContain("ENGINE-SECRET-TEXT");
	});
});

describe("FilesystemBridgeCard — export", () => {
	it("zero decisions shows the nothing-to-export notice and writes no file", async () => {
		mockBuildFilesystemDecisionExport.mockResolvedValue({
			fileName: FILE_NAME,
			text: "{}",
			registrationCount: 0,
			associationCount: 0,
		});
		const { tr, props } = await mount();

		await press(tr, "filesystem-bridge-export");

		expect(mockBuildFilesystemDecisionExport).toHaveBeenCalledWith({ getEngine: mockGetEngine }, AUTHORITY_ID);
		expect(props.onActionStart).toHaveBeenCalledTimes(1);
		expect(exists(tr, "filesystem-bridge-export-nothing")).toBe(true);
		expect(mockWriteShareFile).not.toHaveBeenCalled();
		expect(exists(tr, "filesystem-bridge-export-ready")).toBe(false);
		expect(exists(tr, "filesystem-bridge-share")).toBe(false);
	});

	it("(Android) decisions are written to a share file, and Share passes that uri to shareFileAndroid; Save is offered", async () => {
		setOS("android");
		mockBuildFilesystemDecisionExport.mockResolvedValue({
			fileName: FILE_NAME,
			text: "DECISION-TEXT",
			registrationCount: 2,
			associationCount: 1,
		});
		mockWriteShareFile.mockResolvedValue(URI);
		mockShareFileAndroid.mockResolvedValue(undefined);
		const { tr } = await mount();

		await press(tr, "filesystem-bridge-export");

		expect(mockWriteShareFile).toHaveBeenCalledWith(FILE_NAME, "DECISION-TEXT");
		expect(exists(tr, "filesystem-bridge-export-ready")).toBe(true);
		expect(textOf(tr, "filesystem-bridge-export-counts")).toBe(
			"bulkImportSyncFilesystemExportReady|registration=2,association=1",
		);
		expect(exists(tr, "filesystem-bridge-save")).toBe(true);

		await press(tr, "filesystem-bridge-share");

		expect(mockShareFileAndroid).toHaveBeenCalledTimes(1);
		expect(mockShareFileAndroid).toHaveBeenCalledWith(URI, {
			mimeType: "application/json",
			subject: FILE_NAME,
			dialogTitle: "bulkImportSyncFilesystemShareButton",
		});
		expect(exists(tr, "filesystem-bridge-file-error")).toBe(false);
	});

	it("(Android) Save hands the written uri to saveDocuments", async () => {
		setOS("android");
		mockBuildFilesystemDecisionExport.mockResolvedValue({
			fileName: FILE_NAME,
			text: "DECISION-TEXT",
			registrationCount: 1,
			associationCount: 0,
		});
		mockWriteShareFile.mockResolvedValue(URI);
		mockSaveDocuments.mockResolvedValue([{ uri: "content://saved", error: null }]);
		const { tr } = await mount();

		await press(tr, "filesystem-bridge-export");
		await press(tr, "filesystem-bridge-save");

		expect(mockSaveDocuments).toHaveBeenCalledWith({
			sourceUris: [URI],
			fileName: FILE_NAME,
			mimeType: "application/json",
		});
		expect(exists(tr, "filesystem-bridge-saved")).toBe(true);
	});

	it("(iOS) Share uses Share.share({url}) and there is no Save button", async () => {
		setOS("ios");
		shareSpy = jest.spyOn(Share, "share").mockResolvedValue({ action: "sharedAction" } as never);
		mockBuildFilesystemDecisionExport.mockResolvedValue({
			fileName: FILE_NAME,
			text: "DECISION-TEXT",
			registrationCount: 0,
			associationCount: 4,
		});
		mockWriteShareFile.mockResolvedValue(URI);
		const { tr } = await mount();

		await press(tr, "filesystem-bridge-export");
		expect(exists(tr, "filesystem-bridge-save")).toBe(false);

		await press(tr, "filesystem-bridge-share");

		expect(shareSpy).toHaveBeenCalledWith({ url: URI, title: FILE_NAME });
		expect(mockShareFileAndroid).not.toHaveBeenCalled();
	});

	it("an export failure shows the failed notice and never the error's text", async () => {
		mockBuildFilesystemDecisionExport.mockRejectedValue(new Error("EXPORT-SECRET-TEXT"));
		const { tr } = await mount();

		await press(tr, "filesystem-bridge-export");

		expect(exists(tr, "filesystem-bridge-export-failed")).toBe(true);
		expect(mockWriteShareFile).not.toHaveBeenCalled();
		expect(JSON.stringify(tr.toJSON())).not.toContain("EXPORT-SECRET-TEXT");
	});
});

describe("FilesystemBridgeCard — disabled", () => {
	it("disabled renders both buttons present and disabled, and a press on either calls nothing", async () => {
		const { tr, props } = await mount({ disabled: true });

		for (const id of ["filesystem-bridge-import", "filesystem-bridge-export"]) {
			expect(hostNode(tr, id).props.accessibilityState?.disabled).toBe(true);
			await press(tr, id);
		}

		expect(mockPickBridgeFiles).not.toHaveBeenCalled();
		expect(mockImportPickedBridgeFiles).not.toHaveBeenCalled();
		expect(mockBuildFilesystemDecisionExport).not.toHaveBeenCalled();
		expect(mockWriteShareFile).not.toHaveBeenCalled();
		expect(props.onActionStart).not.toHaveBeenCalled();
	});

	it("negative control: enabled buttons are not disabled", async () => {
		const { tr } = await mount({ disabled: false });
		for (const id of ["filesystem-bridge-import", "filesystem-bridge-export"]) {
			expect(hostNode(tr, id).props.accessibilityState?.disabled).toBe(false);
		}
	});
});
