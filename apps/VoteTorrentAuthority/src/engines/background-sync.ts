/**
 * background-sync.ts — the Authority's screen-side binding of the shared background hold
 * (@votetorrent/attestation-native background-hold.ts): a hook for screen-level duties and the Settings
 * availability check. The startup wiring (copy, workflows port, keep-alive task) is in
 * background-hold-setup.ts, kept apart so importing this file never loads the i18n module.
 *
 * Long operations hold it from shared workflow code through the workflows port
 * (`withBackgroundWork(reason, run)`), so leaving a screen does not end them. While anything holds it
 * the app keeps running when it leaves the screen: on Android for as long as the work runs (a dataSync
 * foreground service with an ongoing notification), on iPhone for the few seconds iOS allows.
 * See docs/background-sync-scope.md.
 */
import { useEffect } from "react";
import { Platform } from "react-native";
import { backgroundHoldSupported, holdBackground } from "@votetorrent/attestation-native";
import type { BackgroundWorkReason } from "@votetorrent/workflows";

/** Holds background work for `reason` while the calling component is mounted and `active` is true. */
export function useBackgroundHold(active: boolean, reason: BackgroundWorkReason): void {
	useEffect(() => (active ? holdBackground(reason) : undefined), [active, reason]);
}

/**
 * Whether Settings offers "Keep syncing when locked": Android with the native module. iOS has no way
 * to keep an idle phone connected, so the choice is not offered there.
 */
export function syncWhenLockedAvailable(): boolean {
	// Defensive like CadreNodeProvider's tracker: a test that mocks the package without it gets false.
	return Platform.OS === "android" && typeof backgroundHoldSupported === "function" && backgroundHoldSupported();
}

export { requestBackgroundNotificationPermission } from "@votetorrent/attestation-native";
