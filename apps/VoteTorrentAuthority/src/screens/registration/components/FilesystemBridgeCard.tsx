/**
 * FilesystemBridgeCard — the filesystem bridge on a phone. A phone has no shared drop folder, so
 * instead of a "Sync Now" binding the officer:
 *   1. "Import request files": picks the staged files the registration office handed over
 *      (`engines/pick-bridge-files.ts`), which `importPickedBridgeFiles` imports with the
 *      'filesystem' route and runs the association driver for (signing association decisions);
 *   2. "Export decisions": builds one decision file (`buildFilesystemDecisionExport`) holding every
 *      current decision on a filesystem-route request, then shares it or saves it, with the same
 *      file share / save pattern `FoundingBundleExportCard` uses. The office unpacks it into its
 *      folder (`vt officer bridge-fs-unpack`); unpacking skips decisions it already has, so a
 *      repeated export is harmless.
 *
 * An export with no decisions produces NO file: an empty decision file is a no-op on unpack and
 * would only suggest to the officer that something was sent. The card says so instead.
 *
 * Both actions are gated by the caller (`disabled`: the screen's `'vrg'` check, a legibility
 * control only; the signed ceremony downstream is the real one). Signer failures route through
 * `useDeviceSigningErrorHandler`, as the screen's other signing actions do. No uri, file name,
 * file content or error text is ever logged or rendered; failing items surface by request id only,
 * through `onImported`'s report in the screen's errors section.
 *
 * Bundling: this file imports only `@votetorrent/workflows/authority` (whose bridge code is free of
 * Node built-ins) and the native file seam — never vote-engine's Node-only folder bridge entry.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Share, StyleSheet, View } from "react-native";
import { useTranslation } from "react-i18next";
import { ExtendedTheme, useTheme } from "@react-navigation/native";
import { FileShareError, shareFileAndroid, writeShareFile } from "@votetorrent/attestation-native";
import {
	buildFilesystemDecisionExport,
	importPickedBridgeFiles,
	type TransportSyncReport,
} from "@votetorrent/workflows/authority";
import type { Signature } from "@votetorrent/vote-core";
import { ThemedText } from "../../../components/ThemedText";
import { CustomButton } from "../../../components/CustomButton";
import { globalStyles } from "../../../theme/styles";
import { useApp } from "../../../providers/AppProvider";
import { useDeviceSigningErrorHandler } from "../../../hooks/useDeviceSigningErrorHandler";
import { MAX_BRIDGE_FILES_PER_PICK, pickBridgeFiles } from "../../../engines/pick-bridge-files";
import { runSigningAction, type SigningAction } from "../../../engines/signing-action";
import { countKey } from "../../../i18n/count-key";

const DECISION_FILE_MIME_TYPE = "application/json";

type SignCallback = (digest: Uint8Array) => Promise<Signature>;

export interface FilesystemBridgeCardProps {
	authorityId: string;
	/** The screen's `'vrg'` gate. Controls render disabled, never hidden. */
	disabled: boolean;
	/** An import finished: the screen shows its failing request ids in the errors section. */
	onImported: (report: TransportSyncReport) => void;
	/** Mapped copy for a device-signing failure, for the screen's own error slot. */
	onSigningError: (message: string) => void;
	/** An action started: the screen clears its error slot. */
	onActionStart?: () => void;
	/**
	 * The officer's Encrypted Intake is known to be off. A registration request cannot be stored
	 * without it, so the card says so up front instead of leaving a bare error count.
	 */
	intakeOff?: boolean;
}

interface ImportSummary {
	imported: number;
	pending: number;
	errors: number;
	unreadable: number;
	tooLarge: number;
	otherAuthority: number;
}

type ImportNotice = "too-many" | "pick-failed" | "import-failed";

type ExportState =
	| { kind: "idle" }
	| { kind: "nothing" }
	| { kind: "failed" }
	| { kind: "text-shared" }
	| { kind: "ready"; uri: string; fileName: string; registrationCount: number; associationCount: number };

function isUserCancelSafe(err: unknown): boolean {
	try {
		// Lazy require: the picker package's module scope touches a TurboModule absent under jest.
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const picker = require("@react-native-documents/picker") as typeof import("@react-native-documents/picker");
		return picker.isErrorWithCode(err) && err.code === picker.errorCodes.OPERATION_CANCELED;
	} catch {
		return false;
	}
}

/** A fixed word only — never the error, a uri or a file name. */
function logFailure(reason: string): void {
	console.info(`[bridge-files] ${reason}`);
}

export function FilesystemBridgeCard({
	authorityId,
	disabled,
	onImported,
	onSigningError,
	onActionStart,
	intakeOff = false,
}: FilesystemBridgeCardProps) {
	const { colors } = useTheme() as ExtendedTheme;
	const { t } = useTranslation();
	const { getEngine, resolveDeviceSigner, resolveActionDeviceSigner } = useApp();
	const handleDeviceSigningError = useDeviceSigningErrorHandler();

	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const importingRef = useRef(false);
	const exportingRef = useRef(false);
	const [importing, setImporting] = useState(false);
	const [exporting, setExporting] = useState(false);
	const [summary, setSummary] = useState<ImportSummary | undefined>(undefined);
	const [importNotice, setImportNotice] = useState<ImportNotice | undefined>(undefined);
	const [exportState, setExportState] = useState<ExportState>({ kind: "idle" });
	const [fileActionError, setFileActionError] = useState<"share" | "save" | undefined>(undefined);
	const [savedNotice, setSavedNotice] = useState(false);

	/** Routes a signer failure through the shared handler; true when it was a signer failure. */
	const reportSigningError = useCallback(
		(err: unknown): boolean => {
			const outcome = handleDeviceSigningError(err);
			if (outcome.handled) return true;
			if (outcome.message) {
				if (mountedRef.current) onSigningError(outcome.message);
				return true;
			}
			return false;
		},
		[handleDeviceSigningError, onSigningError],
	);

	const handleImport = useCallback(() => {
		// Same-tick guard: a second press before the first settles starts nothing.
		if (importingRef.current) return;
		importingRef.current = true;
		setImporting(true);
		setImportNotice(undefined);
		onActionStart?.();

		(async () => {
			const picked = await pickBridgeFiles();
			if (!mountedRef.current) return;
			if (picked.kind === "cancelled") return;
			if (picked.kind === "too-many") {
				setImportNotice("too-many");
				return;
			}
			if (picked.kind === "unreadable") {
				setImportNotice("pick-failed");
				return;
			}

			// The signer resolves lazily, once, only when a decision is actually signed: an import
			// that signs nothing never prompts. Its failure is kept so it reaches the handler even
			// if the import itself absorbs it into a per-request error. The whole import is one
			// signing action, so its signatures share one biometric authorization where the
			// platform allows it (as a peer sync's do).
			let signerError: unknown;
			const signerFor = (action: SigningAction): SignCallback => {
				let signer: Promise<SignCallback> | undefined;
				return async (digest) => {
					try {
						signer ??= resolveActionDeviceSigner ? resolveActionDeviceSigner(action) : resolveDeviceSigner();
						return await (await signer)(digest);
					} catch (err) {
						signerError ??= err;
						throw err;
					}
				};
			};

			try {
				const report =
					picked.files.length === 0
						? undefined
						: await runSigningAction((action) =>
								importPickedBridgeFiles({ deps: { getEngine }, authorityId, files: picked.files, sign: signerFor(action) }),
							);
				if (signerError !== undefined) reportSigningError(signerError);
				if (!mountedRef.current) return;
				const unreadableByReason = report
					? Object.values(report.unreadable).reduce<number>((sum, n) => sum + (n ?? 0), 0)
					: 0;
				setSummary({
					imported: report?.imported ?? 0,
					pending: report?.pending ?? 0,
					errors: report?.errorItemIds.length ?? 0,
					unreadable: unreadableByReason + picked.unreadable,
					tooLarge: picked.tooLarge,
					otherAuthority: report?.otherAuthority ?? 0,
				});
				if (report) {
					onImported({
						syncedAt: report.syncedAt,
						imported: report.imported,
						pending: report.pending,
						errorItemIds: report.errorItemIds,
					});
				}
				// New decisions may exist now: a previously built file is out of date.
				setExportState({ kind: "idle" });
			} catch (err) {
				if (reportSigningError(signerError ?? err)) return;
				logFailure("import failed");
				if (mountedRef.current) setImportNotice("import-failed");
			}
		})().finally(() => {
			importingRef.current = false;
			if (mountedRef.current) setImporting(false);
		});
	}, [authorityId, getEngine, onActionStart, onImported, reportSigningError, resolveDeviceSigner, resolveActionDeviceSigner]);

	const handleExport = useCallback(() => {
		if (exportingRef.current) return;
		exportingRef.current = true;
		setExporting(true);
		setFileActionError(undefined);
		setSavedNotice(false);
		onActionStart?.();

		(async () => {
			try {
				const exported = await buildFilesystemDecisionExport({ getEngine }, authorityId);
				if (!mountedRef.current) return;
				if (exported.registrationCount + exported.associationCount === 0) {
					setExportState({ kind: "nothing" });
					return;
				}
				let uri: string;
				try {
					uri = await writeShareFile(exported.fileName, exported.text);
				} catch (writeErr) {
					if (writeErr instanceof FileShareError && writeErr.code === "unavailable") {
						// An older binary without the native file seam: share the text instead.
						if (!mountedRef.current) return;
						await Share.share(
							{ message: exported.text, title: exported.fileName },
							{ subject: exported.fileName, dialogTitle: t("bulkImportSyncFilesystemShareButton") },
						);
						if (mountedRef.current) setExportState({ kind: "text-shared" });
						return;
					}
					throw writeErr;
				}
				if (mountedRef.current) {
					setExportState({
						kind: "ready",
						uri,
						fileName: exported.fileName,
						registrationCount: exported.registrationCount,
						associationCount: exported.associationCount,
					});
				}
			} catch {
				logFailure("export failed");
				if (mountedRef.current) setExportState({ kind: "failed" });
			}
		})().finally(() => {
			exportingRef.current = false;
			if (mountedRef.current) setExporting(false);
		});
	}, [authorityId, getEngine, onActionStart, t]);

	const shareFile = useCallback(async () => {
		if (exportState.kind !== "ready") return;
		setSavedNotice(false);
		setFileActionError(undefined);
		try {
			if (Platform.OS === "android") {
				await shareFileAndroid(exportState.uri, {
					mimeType: DECISION_FILE_MIME_TYPE,
					subject: exportState.fileName,
					dialogTitle: t("bulkImportSyncFilesystemShareButton"),
				});
			} else {
				await Share.share({ url: exportState.uri, title: exportState.fileName });
			}
		} catch {
			// Share.share resolves on dismissal and the Android share resolves once the chooser opens,
			// so a rejection is a real failure. The written file is kept for a retry.
			logFailure("share failed");
			if (mountedRef.current) setFileActionError("share");
		}
	}, [exportState, t]);

	const saveFile = useCallback(async () => {
		if (exportState.kind !== "ready") return;
		setFileActionError(undefined);
		try {
			// eslint-disable-next-line @typescript-eslint/no-var-requires
			const picker = require("@react-native-documents/picker") as typeof import("@react-native-documents/picker");
			const results = await picker.saveDocuments({
				sourceUris: [exportState.uri],
				fileName: exportState.fileName,
				mimeType: DECISION_FILE_MIME_TYPE,
			});
			if (!mountedRef.current) return;
			if (results[0]?.error) {
				logFailure("save failed");
				setSavedNotice(false);
				setFileActionError("save");
				return;
			}
			setSavedNotice(true);
		} catch (err) {
			if (isUserCancelSafe(err)) return;
			logFailure("save failed");
			if (mountedRef.current) setFileActionError("save");
		}
	}, [exportState]);

	const muted = { color: colors.textSecondary };

	return (
		<View testID="filesystem-bridge-card" style={[styles.cardSurface, { backgroundColor: colors.card }]}>
			<ThemedText type="defaultSemiBold">{t("bulkImportSyncFilesystemHeading")}</ThemedText>
			<ThemedText type="small" style={muted}>
				{t("bulkImportSyncFilesystemBody")}
			</ThemedText>

			<CustomButton
				testID="filesystem-bridge-import"
				title={t("bulkImportSyncFilesystemImportButton")}
				disabled={disabled}
				busy={importing}
				onPress={handleImport}
			/>
			{intakeOff && (
				<ThemedText
					type="small"
					testID="filesystem-bridge-intake-off"
					style={summary !== undefined && summary.errors > 0 ? { color: colors.error } : muted}
				>
					{t("bulkImportSyncFilesystemIntakeOffHint")}
				</ThemedText>
			)}
			{importNotice !== undefined && (
				<ThemedText type="small" testID="filesystem-bridge-import-notice" style={{ color: colors.error }}>
					{importNotice === "too-many"
						? t("bulkImportSyncFilesystemTooMany", { max: MAX_BRIDGE_FILES_PER_PICK })
						: importNotice === "pick-failed"
							? t("bulkImportSyncFilesystemPickFailed")
							: t("bulkImportSyncFilesystemImportFailed")}
				</ThemedText>
			)}
			{summary !== undefined && (
				<View testID="filesystem-bridge-import-summary" style={localStyles.lines}>
					<ThemedText type="small" testID="filesystem-bridge-imported">
						{t(countKey("bulkImportSyncImportedCountLabel", summary.imported), { count: summary.imported })}
					</ThemedText>
					{/* Requests the import could not store, not requests waiting for a decision: after a
					    clean import there are none, so the line only appears when it says something. */}
					{summary.pending > 0 && (
						<ThemedText type="small" testID="filesystem-bridge-pending">
							{t(countKey("bulkImportSyncPendingCountLabel", summary.pending), { count: summary.pending })}
						</ThemedText>
					)}
					{summary.errors > 0 && (
						<ThemedText type="small" testID="filesystem-bridge-errors" style={{ color: colors.error }}>
							{t(countKey("bulkImportSyncErrorCountLabel", summary.errors), { count: summary.errors })}
						</ThemedText>
					)}
					{summary.unreadable > 0 && (
						<ThemedText type="small" testID="filesystem-bridge-unreadable" style={muted}>
							{t(countKey("bulkImportSyncFilesystemUnreadableLabel", summary.unreadable), {
								count: summary.unreadable,
							})}
						</ThemedText>
					)}
					{summary.tooLarge > 0 && (
						<ThemedText type="small" testID="filesystem-bridge-too-large" style={muted}>
							{t(countKey("bulkImportSyncFilesystemTooLargeLabel", summary.tooLarge), { count: summary.tooLarge })}
						</ThemedText>
					)}
					{summary.otherAuthority > 0 && (
						<ThemedText type="small" testID="filesystem-bridge-other-authority" style={muted}>
							{t(countKey("bulkImportSyncFilesystemOtherAuthorityLabel", summary.otherAuthority), {
								count: summary.otherAuthority,
							})}
						</ThemedText>
					)}
				</View>
			)}

			<CustomButton
				testID="filesystem-bridge-export"
				title={t("bulkImportSyncFilesystemExportButton")}
				disabled={disabled}
				busy={exporting}
				onPress={handleExport}
			/>
			{exportState.kind === "nothing" && (
				<ThemedText type="small" testID="filesystem-bridge-export-nothing" style={muted}>
					{t("bulkImportSyncFilesystemNothingToExport")}
				</ThemedText>
			)}
			{exportState.kind === "failed" && (
				<ThemedText type="small" testID="filesystem-bridge-export-failed" style={{ color: colors.error }}>
					{t("bulkImportSyncFilesystemExportFailed")}
				</ThemedText>
			)}
			{exportState.kind === "text-shared" && (
				<ThemedText type="small" testID="filesystem-bridge-export-text-fallback" style={muted}>
					{t("bulkImportSyncFilesystemTextFallback")}
				</ThemedText>
			)}
			{exportState.kind === "ready" && (
				<View testID="filesystem-bridge-export-ready" style={localStyles.lines}>
					<ThemedText type="small" testID="filesystem-bridge-export-counts">
						{t("bulkImportSyncFilesystemExportReady", {
							registration: exportState.registrationCount,
							association: exportState.associationCount,
						})}
					</ThemedText>
					<ThemedText type="small" style={muted}>
						{exportState.fileName}
					</ThemedText>
					<CustomButton
						testID="filesystem-bridge-share"
						title={t("bulkImportSyncFilesystemShareButton")}
						disabled={disabled}
						onPress={shareFile}
					/>
					{Platform.OS === "android" && (
						<CustomButton
							testID="filesystem-bridge-save"
							title={t("bulkImportSyncFilesystemSaveButton")}
							disabled={disabled}
							onPress={saveFile}
						/>
					)}
					{fileActionError !== undefined && (
						<ThemedText type="small" testID="filesystem-bridge-file-error" style={{ color: colors.error }}>
							{fileActionError === "share"
								? t("bulkImportSyncFilesystemShareFailed")
								: t("bulkImportSyncFilesystemSaveFailed")}
						</ThemedText>
					)}
					{savedNotice && (
						<ThemedText type="small" testID="filesystem-bridge-saved" style={muted}>
							{t("bulkImportSyncFilesystemSaved")}
						</ThemedText>
					)}
				</View>
			)}
		</View>
	);
}

const localStyles = StyleSheet.create({
	lines: {
		gap: 4,
	},
});

const styles = { ...globalStyles, ...localStyles };
