/**
 * SigningWorkCard — on the Registration Requests inbox: the requests waiting for this officer's
 * signature (association requests to challenge or decide, decisions not yet on the network), and the
 * one officer sync that signs them.
 *
 * Starting on its own: whenever something is waiting and the inbox is open, the card starts that sync
 * after the inbox has been left alone for `SIGNING_WORK_AUTO_START_MS`. Opening a request, leaving the
 * inbox or putting the app in the background stops the wait; coming back starts it again. So an
 * officer who approves several requests one after another answers ONE biometric prompt for everything
 * those approvals left waiting, instead of one per approval (on iOS one Face ID covers the whole sync;
 * on Android each signature still asks, the platform's per-use key rule). Work that arrives while the
 * inbox is open (a voter's answer to a device request) is signed the same way, after the same wait.
 * While the wait runs the card says so, and Sign now starts at once.
 *
 * Once per waiting set: if the officer cancels, or a sync leaves the same set waiting, the card does
 * not start again for that set (that would be a prompt loop); the button does. A new set starts again.
 *
 * A failed sync says why, in fixed copy: the prompt was cancelled, the network could not be reached,
 * N requests were not signed or sent, or a device-key problem (the signing-error hook's own copy or
 * screen). One `[signing-work]` diagnostic line records the outcome: counts and closed tokens only.
 *
 * Renders nothing without the 'vrg' scope, without a peer binding, or with nothing waiting. Ids are
 * compared, never shown or logged.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppState, StyleSheet, View } from "react-native";
import { ExtendedTheme, useFocusEffect, useTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import FontAwesome6 from "react-native-vector-icons/FontAwesome6";
import { ThemedText } from "../../../components/ThemedText";
import { globalStyles } from "../../../theme/styles";
import { ChipButton } from "../../../components/ChipButton";
import { useStrandChanges } from "../../../hooks/useStrandChanges";
import { useDeviceSigningErrorHandler } from "../../../hooks/useDeviceSigningErrorHandler";
import { isDeviceSigningError, mapDeviceSigningError } from "../../../utils/deviceSigningError";
import { peerUnavailableMessage } from "../../../utils/peerUnavailableMessage";
import { diagnosticTrace } from "../../../utils/diagnosticTrace";
import { diagnosticErrorToken } from "../../../utils/diagnosticErrorToken";
import { resolveSyncBinding, type PeerSigningWork } from "../bulk-import-sync-model";

/** How long the inbox must be left alone before the card signs by itself. */
export const SIGNING_WORK_AUTO_START_MS = 8_000;

/** Per authority: the waiting set the card last started a sync for by itself (app lifetime). */
const autoStartedFor = new Map<string, string>();

/** Test hygiene only. */
export function resetSigningWorkAutoStartForTests(): void {
	autoStartedFor.clear();
}

function workKey(work: PeerSigningWork): string {
	return [...work.associationRequestIds, ...work.unpublishedDecisionIds].sort().join("|");
}

function workCount(work: PeerSigningWork | undefined): number {
	return work === undefined ? 0 : work.associationRequestIds.length + work.unpublishedDecisionIds.length;
}

export function SigningWorkCard({ authorityId, canWrite }: { authorityId: string; canWrite: boolean }) {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const handleDeviceSigningError = useDeviceSigningErrorHandler();
	const [work, setWork] = useState<PeerSigningWork | undefined>(undefined);
	const [running, setRunning] = useState(false);
	const [armed, setArmed] = useState(false);
	/** Fixed, translated copy for the last failed sync; undefined after a clean one. */
	const [failure, setFailure] = useState<string | undefined>(undefined);
	const runningRef = useRef(false);
	const unmountedRef = useRef(false);
	const focusedRef = useRef(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const armedKeyRef = useRef<string | undefined>(undefined);
	const workRef = useRef<PeerSigningWork | undefined>(undefined);

	const disarm = useCallback(() => {
		if (timerRef.current !== undefined) clearTimeout(timerRef.current);
		timerRef.current = undefined;
		armedKeyRef.current = undefined;
		if (!unmountedRef.current) setArmed(false);
	}, []);

	useEffect(() => {
		unmountedRef.current = false;
		return () => {
			unmountedRef.current = true;
			if (timerRef.current !== undefined) clearTimeout(timerRef.current);
			timerRef.current = undefined;
		};
	}, []);

	const describeFailure = useCallback(
		(err: unknown): string | undefined => {
			if (isDeviceSigningError(err) && mapDeviceSigningError(err) === "cancellation") return t("signingWorkCancelled");
			const peer = peerUnavailableMessage(err, t, "write");
			if (peer !== undefined) return peer;
			const outcome = handleDeviceSigningError(err);
			// handled: the hook already moved the officer to the key screen; the card adds nothing.
			if (outcome.handled) return undefined;
			return outcome.message ?? t("signingWorkNotFinished");
		},
		[handleDeviceSigningError, t],
	);

	// `signNow` and `readWork` call each other (a sync re-reads; a read may arm a sync), so the sync
	// is reached through a ref.
	const signNowRef = useRef<() => Promise<void>>(async () => undefined);

	const arm = useCallback(
		(next: PeerSigningWork | undefined) => {
			if (!canWrite || !focusedRef.current || runningRef.current || next === undefined || workCount(next) === 0) {
				disarm();
				return;
			}
			const key = workKey(next);
			if (autoStartedFor.get(authorityId) === key) {
				disarm();
				return;
			}
			// The same set already waiting: keep the timer, so a burst of change events cannot hold it off.
			if (armedKeyRef.current === key && timerRef.current !== undefined) return;
			disarm();
			armedKeyRef.current = key;
			setArmed(true);
			timerRef.current = setTimeout(() => {
				timerRef.current = undefined;
				armedKeyRef.current = undefined;
				if (unmountedRef.current) return;
				setArmed(false);
				// Never prompt over another screen or from the background; focus or foreground arms again.
				// (`unknown`, iOS just after launch, counts as foreground: no change event would follow it.)
				const appState = AppState.currentState;
				if (!focusedRef.current || appState === "background" || appState === "inactive" || runningRef.current) return;
				void signNowRef.current();
			}, SIGNING_WORK_AUTO_START_MS);
		},
		[authorityId, canWrite, disarm],
	);

	const readWork = useCallback(async (): Promise<PeerSigningWork | undefined> => {
		const readSigningWork = resolveSyncBinding("peer")?.readSigningWork;
		if (!readSigningWork) return undefined;
		try {
			const next = await readSigningWork({ authorityId });
			workRef.current = next;
			if (!unmountedRef.current) {
				setWork(next);
				arm(next);
			}
			return next;
		} catch (err) {
			// A failed read leaves the card as it was; the next focus or change reads again.
			diagnosticTrace(`[signing-work] read failed (${diagnosticErrorToken(err)})`);
			return undefined;
		}
	}, [authorityId, arm]);

	const signNow = useCallback(async () => {
		const binding = resolveSyncBinding("peer");
		if (!binding || runningRef.current) return;
		disarm();
		// Whoever starts it, a sync uses up the automatic start for the set it was started on: a
		// cancelled Sign now must not come back by itself a few seconds later.
		if (workRef.current !== undefined && workCount(workRef.current) > 0) autoStartedFor.set(authorityId, workKey(workRef.current));
		runningRef.current = true;
		if (!unmountedRef.current) {
			setRunning(true);
			setFailure(undefined);
		}
		let nextFailure: string | undefined;
		const before = workRef.current !== undefined ? workKey(workRef.current) : undefined;
		try {
			const report = await binding.syncNow({ authorityId });
			const failed = report.errorItemIds.length;
			diagnosticTrace(`[signing-work] sync done imported=${report.imported} pending=${report.pending} failed=${failed}`);
			if (failed > 0) nextFailure = t("signingWorkItemsFailed", { count: failed });
		} catch (err) {
			// The error's own text is never shown or logged (it can carry peer text): fixed copy and a closed token.
			diagnosticTrace(`[signing-work] sync failed (${diagnosticErrorToken(err)})`);
			nextFailure = describeFailure(err);
		} finally {
			runningRef.current = false;
			if (!unmountedRef.current) {
				setRunning(false);
				setFailure(nextFailure);
			}
		}
		const after = await readWork();
		// A sync that ends cleanly can still leave a request unsigned (a device change the officer must
		// review by hand, a voter this phone has not received yet). The card cannot tell which, so it
		// says where to look and never that the tap did nothing.
		if (nextFailure === undefined && before !== undefined && after !== undefined && workCount(after) > 0 && workKey(after) === before && !unmountedRef.current) {
			setFailure(t("signingWorkStillWaiting"));
		}
	}, [authorityId, describeFailure, disarm, readWork, t]);
	signNowRef.current = signNow;

	useFocusEffect(
		useCallback(() => {
			focusedRef.current = true;
			if (canWrite) void readWork();
			return () => {
				focusedRef.current = false;
				disarm();
			};
		}, [canWrite, readWork, disarm]),
	);

	// Background stops the wait; coming back reads again, which arms it again.
	useEffect(() => {
		const sub = AppState.addEventListener("change", (state) => {
			if (state !== "active") disarm();
			else if (focusedRef.current && canWrite) void readWork();
		});
		return () => sub.remove();
	}, [canWrite, disarm, readWork]);

	// Keeps the count current while the inbox is open, and arms the wait for new work.
	useStrandChanges(
		["Registration.AssociationRequest", "Registration.RegistrationDecision"],
		() => {
			if (canWrite) void readWork();
		},
		"authority-signing-work",
	);

	const count = workCount(work);
	if (!canWrite || (count === 0 && !running)) return null;

	return (
		<View testID="registration-inbox-signing-work" style={[globalStyles.section, styles.card]} accessibilityLiveRegion="polite">
			<View style={styles.row}>
				<FontAwesome6 name="signature" size={14} color={colors.textSecondary} />
				<ThemedText type="small" style={{ flexShrink: 1 }}>
					{running ? t("signingWorkSigning") : t("signingWorkWaiting", { count })}
				</ThemedText>
			</View>
			{armed && !running ? (
				<ThemedText testID="registration-inbox-signing-work-soon" type="small" style={{ color: colors.textSecondary }}>
					{t("signingWorkStartsSoon")}
				</ThemedText>
			) : null}
			{failure !== undefined && !running ? (
				<ThemedText testID="registration-inbox-signing-work-failed" type="small" style={{ color: colors.textSecondary }}>
					{failure}
				</ThemedText>
			) : null}
			<View testID="registration-inbox-signing-work-button">
				<ChipButton label={t("signingWorkSignNow")} disabled={running} onPress={() => void signNow()} />
			</View>
		</View>
	);
}

const styles = StyleSheet.create({
	card: {
		gap: 8,
	},
	row: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
	},
});
