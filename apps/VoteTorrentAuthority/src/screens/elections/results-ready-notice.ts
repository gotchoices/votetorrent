/**
 * results-ready-notice.ts — the background reminder that an election's results are ready to publish (user decision
 * 2026-12-08: publishing stays MANUAL; the app reminds the officer, and nothing publishes by itself).
 *
 * The Results screen calls it when its Publish gate opens for an officer (results-publish.ts). That screen is the
 * one place the Authority keeps checking an election: it counts again on every key release, vote block or tally
 * change (useStrandChanges, with its 60 s backstop) and once more at the Validation start. Those checks keep running
 * while the app is in the background only as long as Android keeps the app's JavaScript running (the 'Keep syncing
 * when locked' setting holds it); nothing else in the app watches an election's results, so no notice is posted
 * for an election whose Results screen is not open.
 *
 * Android only: a one-off, tap-to-open notice (postAppNotice, the native postNotice), posted only when the app is
 * NOT on screen (on screen, the screen's own reminder shows it), and at most once per election per launch. iOS: a
 * no-op, since iOS gives an app only seconds in the background.
 */
import { Platform } from "react-native";
import { isAppInForeground, postAppNotice } from "@votetorrent/attestation-native";

/** Elections a notice was posted for in this launch. */
const noticed = new Set<string>();

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Post the reminder for `electionId` if it is due (module doc). Resolves whether a notice was posted. Never throws. */
export async function noticeResultsReady(input: { electionId: string; electionTitle?: string; t: Translate }): Promise<boolean> {
	const { electionId, electionTitle, t } = input;
	if (Platform.OS !== "android") return false;
	if (noticed.has(electionId)) return false;
	try {
		if (isAppInForeground()) return false;
		// Counted before the post, so two checks settling together never post twice.
		noticed.add(electionId);
		return await postAppNotice({
			channelName: t("resultsReadyNoticeChannel"),
			title: electionTitle ? t("resultsReadyNoticeTitle", { election: electionTitle }) : t("resultsReadyNoticeTitleNoName"),
			text: t("resultsReadyNoticeText"),
		});
	} catch {
		return false;
	}
}

export function __resetResultsReadyNoticesForTests(): void {
	noticed.clear();
}
