/**
 * background-hold-setup.ts — the Authority's startup wiring of the shared background hold
 * (@votetorrent/attestation-native background-hold.ts): the translated notification copy per reason,
 * the workflows port (so shared workflow code can hold), and the Android headless keep-alive task.
 * Called once from index.js. See docs/background-sync-scope.md.
 */
import {
	configureBackgroundHold,
	holdBackground,
	registerBackgroundKeepAliveTask,
	type BackgroundNotice,
} from "@votetorrent/attestation-native";
import { setBackgroundWorkPort } from "@votetorrent/workflows";
import i18n from "../i18n";

const TITLE_KEYS: Record<string, string> = {
	"stay-connected": "backgroundTitleStayConnected",
	"serve-authority": "backgroundTitleServeAuthority",
	"peer-sync": "backgroundTitlePeerSync",
	"registration-intake": "backgroundTitleRegistrationIntake",
	"key-generation": "backgroundTitleKeyGeneration",
	"key-release": "backgroundTitleKeyRelease",
	results: "backgroundTitleResults",
	"share-changes": "backgroundTitleShareChanges",
};

/** The notification for `reason`; an unknown reason gets the generic title. */
export function authorityBackgroundNotice(reason: string): BackgroundNotice {
	return {
		channelName: i18n.t("backgroundChannel"),
		title: i18n.t(TITLE_KEYS[reason] ?? "backgroundTitleGeneric"),
		text: i18n.t("backgroundText"),
	};
}

/** The notification while a fingerprint or Face ID step waits for the officer to open the app. */
export function authorityApprovalNotice(): BackgroundNotice {
	return {
		channelName: i18n.t("backgroundChannel"),
		title: i18n.t("backgroundApprovalTitle"),
		text: i18n.t("backgroundApprovalText"),
	};
}

/** Call once from index.js. */
export function setUpBackgroundHold(): void {
	configureBackgroundHold({ noticeFor: authorityBackgroundNotice, approvalNotice: authorityApprovalNotice });
	setBackgroundWorkPort({ hold: (reason) => holdBackground(reason) });
	registerBackgroundKeepAliveTask();
}

