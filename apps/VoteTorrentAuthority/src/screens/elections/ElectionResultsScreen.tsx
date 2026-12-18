import { useCallback, useEffect, useRef, useState } from "react";
import { ExtendedTheme, useFocusEffect, useRoute, useTheme } from "@react-navigation/native";
import { Alert, ScrollView, StyleSheet, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { ElectionResults, ElectionResultsEngine, QuestionResult, TallyPublicationEngine } from "@votetorrent/vote-engine/rn";
import { ThemedText } from "../../components/ThemedText";
import { CustomButton } from "../../components/CustomButton";
import { Footer } from "../../components/Footer";
import { globalStyles } from "../../theme/styles";
import { useApp } from "../../providers/AppProvider";
import { useNetworkReach } from "../../providers/network-reach-context";
import { createDeviceSigner } from "../../engines/device-signer";
import { getDeviceUser } from "../../engines/device-user";
import { useDeviceSigningErrorHandler } from "../../hooks/useDeviceSigningErrorHandler";
import { useCurrentOfficerScopes } from "../../hooks/useCurrentOfficerScopes";
import { useStrandChanges } from "../../hooks/useStrandChanges";
import { withBackgroundWork } from "@votetorrent/workflows";
import { unavailableCopyKey } from "./results-unavailable";
import {
	checkForLateVotes,
	coversDeviceBlocks,
	readPublication,
	resultsPublishGate,
	type Publication,
	type PublishGate,
	type TalliedResults,
} from "./results-publish";
import { noticeResultsReady } from "./results-ready-notice";
import { countKey } from "../../i18n/count-key";

/**
 * ElectionResultsScreen — decrypts, validates and tallies the election after the keyholders release their key
 * shares, on this device, from the replicated election data (vote-engine ElectionResultsEngine). Read-only: the
 * rebuilt election key lives only inside the engine call and is wiped there. Recomputed on every focus and on
 * Refresh, so it picks up late blocks and late key releases.
 *
 * Publishing (user decision 2026-11-02: the officer's device writes ONE signed ElectionTally row; user decisions
 * 2026-12-08: one rule for every result, zero votes included, and only once Validation has started). An officer
 * of the election's authority can press Publish when the count is tallied (which already means the required
 * keyholders released their shares), covers every block this device holds, and the Validation phase has started
 * (route param validationStartsMs; none known keeps it locked). See results-publish.ts for the gate and why
 * 'tallied' implies the threshold. Before Validation the card says when Publish opens, and the screen counts again
 * by itself at that moment.
 *
 * Pressing Publish asks the officer to confirm the counts on screen, then runs the late-vote check BEFORE anything
 * is signed (results-publish.ts checkForLateVotes): pull the vote tables from the network (read-only, bounded,
 * no biometric prompt), count again, and publish only if the count did not change. A changed count replaces the
 * one on screen and asks the officer to check it and press Publish again; a sync that fails or times out
 * publishes nothing and offers to try again. Only then does the officer's key sign, behind its biometric prompt.
 * A published tally can never be changed (the schema refuses updates). The schema itself refuses a publisher who
 * is not a current officer and a tally before the keys are released; the officer gate here only decides what is
 * shown.
 *
 * Live: a key release, a vote block or a published tally reaching this device counts again in the background
 * (useStrandChanges), keeping the current results on screen until the new ones are ready.
 *
 * Zero votes (finding 1, run 2026-12-08): an election nobody voted in must still close, and certification needs a
 * published tally. The engine and schema accept the empty tally, so it goes through the same Publish as any
 * count. Once published it reads "No votes were cast in this election."
 *
 * Reminder (user decision 2026-12-08: publishing stays manual): once Publish is possible for an officer, the top of
 * the screen says "Results are ready to publish"; if that happens while the app is in the background, Android
 * gets one tap-to-open notice per election per launch (results-ready-notice.ts). Nothing publishes by itself.
 */

/** computedAt: when the shown count was started (epoch ms). */
type Load =
	| { kind: "loading" }
	| { kind: "done"; results: ElectionResults; publication: Publication; computedAt: number }
	| { kind: "failed" };

/** 'checking': the late-vote check (sync + recount) is running; 'signing': the count is being signed and written. */
type PublishStage = "idle" | "checking" | "signing";

/** setTimeout's ceiling (about 24.8 days); a Validation start further away gets no timer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** The tables a recount depends on (qualified, as the strand reports them). */
const RESULTS_TABLES = ["App.KeyholderShareRelease", "App.ElectionKey", "App.VoteBlock", "App.VoteBlockVoter", "App.VoteDispute", "App.ElectionTally"];

const percent = (count: number, of: number): number => (of > 0 ? Math.round((count / of) * 100) : 0);

function QuestionCard({ question, t, colors }: { question: QuestionResult; t: (k: string, o?: any) => string; colors: ExtendedTheme["colors"] }) {
	const total = question.options.reduce((n, o) => n + o.count, 0);
	return (
		<View testID={`results-question-${question.code}`} style={localStyles.question}>
			<ThemedText type="defaultSemiBold">{question.title}</ThemedText>
			{question.counted ? (
				<>
					{question.options.map((o) => (
						<View key={o.code} testID={`results-option-${question.code}-${o.code}`} style={localStyles.optionRow}>
							<View style={localStyles.optionLabel}>
								<ThemedText style={localStyles.shrink}>{o.title}</ThemedText>
								<ThemedText type="defaultSemiBold" testID={`results-count-${question.code}-${o.code}`}>
									{t("resultsOptionCount", { count: o.count, percent: percent(o.count, total) })}
								</ThemedText>
							</View>
							<View style={[localStyles.barTrack, { backgroundColor: colors.border }]}>
								<View style={[localStyles.barFill, { backgroundColor: colors.primary, width: `${percent(o.count, total)}%` }]} />
							</View>
						</View>
					))}
					{question.blank > 0 ? (
						<ThemedText type="small" style={{ color: colors.textSecondary }}>
							{t("resultsBlank", { count: question.blank })}
						</ThemedText>
					) : null}
				</>
			) : (
				<ThemedText type="small" style={{ color: colors.textSecondary }}>
					{t("resultsNotCounted", { count: question.answered })}
				</ThemedText>
			)}
		</View>
	);
}

export default function ElectionResultsScreen() {
	const { electionId, electionTitle, authorityId, validationStartsMs } = useRoute().params as {
		electionId: string;
		electionTitle?: string;
		authorityId?: string;
		validationStartsMs?: number;
	};
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const { getEngine } = useApp();
	const [load, setLoad] = useState<Load>({ kind: "loading" });
	const inFlight = useRef(false);
	// A background recount asked for while one is running runs once more after it.
	const recountPending = useRef(false);
	const active = useRef(true);
	const [publishStage, setPublishStage] = useState<PublishStage>("idle");
	const publishing = publishStage !== "idle";
	const publishingRef = useRef(false);
	const [publishError, setPublishError] = useState<string | undefined>(undefined);
	// The late-vote check found a different count and put it on screen: the officer checks it, then presses again.
	const [countChanged, setCountChanged] = useState(false);
	// The late-vote check could not sync or count again: nothing was published, and the button offers a retry.
	const [checkFailed, setCheckFailed] = useState(false);
	// Bumped when the late-vote check puts its recount on screen, so a count started before it never overwrites it.
	const loadGeneration = useRef(0);
	// The publish wrote the tally, but the recount that reads it back has not finished yet (on the iPhone a recount
	// takes about as long as the first count). Until then the card says so and Publish stays off: on the 2026-12-10
	// run the card went back to an enabled PUBLISH right after the write, which read as "nothing happened".
	const [justPublished, setJustPublished] = useState(false);
	// Re-renders the screen when the Validation start passes, so the gate (a function of the clock) opens at once
	// instead of after the recount that the same timer starts.
	const [, setClockTick] = useState(0);
	const reach = useNetworkReach();
	const handleDeviceSigningError = useDeviceSigningErrorHandler();
	const { scopes, loading: scopesLoading } = useCurrentOfficerScopes(authorityId ?? "");
	const officer: "loading" | "yes" | "no" =
		authorityId === undefined ? "no" : scopesLoading ? "loading" : scopes !== undefined ? "yes" : "no";

	const compute = useCallback(
		async (quiet = false) => {
			if (inFlight.current) {
				if (quiet) recountPending.current = true;
				return;
			}
			inFlight.current = true;
			if (!quiet) setLoad({ kind: "loading" });
			const computedAt = Date.now();
			const generation = loadGeneration.current;
			try {
				// The count keeps running if the officer leaves the app (background-work.ts).
				const { results, publication } = await withBackgroundWork("results", async () => {
					const engine = await getEngine<ElectionResultsEngine>("electionResults");
					const counted = await engine.getElectionResults(electionId);
					// The engine's reason code goes to the log only; the screen shows plain copy for it.
					if (counted.status === "unavailable") console.warn("[results] unavailable:", counted.reason);
					return { results: counted, publication: await readPublication(getEngine, counted) };
				});
				if (active.current && generation === loadGeneration.current) setLoad({ kind: "done", results, publication, computedAt });
			} catch {
				if (active.current && !quiet && generation === loadGeneration.current) setLoad({ kind: "failed" });
			} finally {
				inFlight.current = false;
			}
			if (recountPending.current && active.current) {
				recountPending.current = false;
				void compute(true);
			}
		},
		[electionId, getEngine],
	);

	useStrandChanges(
		RESULTS_TABLES,
		() => {
			if (!publishingRef.current) void compute(true);
		},
		"authority-election-results",
	);

	const publish = useCallback(
		async (shown: TalliedResults) => {
			if (publishingRef.current) return;
			publishingRef.current = true;
			setPublishStage("checking");
			setPublishError(undefined);
			setCountChanged(false);
			setCheckFailed(false);
			try {
				// Sync, then count again, BEFORE the signer exists: nothing here can raise a biometric prompt.
				const check = await withBackgroundWork("results", () => checkForLateVotes({ getEngine, shown, reach }));
				if (!active.current) return;
				if (check.kind === "unreachable" || check.kind === "recount-failed") {
					setPublishError(t(check.kind === "unreachable" ? "resultsPublishUnreachable" : "resultsPublishRecountFailed"));
					setCheckFailed(true);
					return;
				}
				if (check.kind === "changed") {
					loadGeneration.current += 1;
					setLoad({ kind: "done", results: check.results, publication: check.publication, computedAt: check.computedAt });
					setCountChanged(check.results.status === "tallied" && check.publication.kind === "unpublished");
					return;
				}
				const tally = check.results.tally;
				setPublishStage("signing");
				const sign = await createDeviceSigner("Device User");
				const user = await getDeviceUser();
				const signingPublicKey = user?.activeKeys[0]?.key;
				if (user === undefined || signingPublicKey === undefined) {
					if (active.current) setPublishError(t("resultsPublishNoKey"));
					return;
				}
				const engine = await getEngine<TallyPublicationEngine>("tallyPublication");
				// The signed publish keeps running if the officer leaves the app; its fingerprint step waits for
				// the app to be back on screen.
				const outcome = await withBackgroundWork("results", () =>
					engine.publishElectionTally(tally, { userId: user.id, signingPublicKey, sign }),
				);
				if (!active.current) return;
				if (outcome.outcome === "published" || outcome.outcome === "already-published") setJustPublished(true);
				else if (outcome.outcome === "conflict") setPublishError(t("resultsPublishConflict"));
				else if (outcome.outcome === "signer-key-mismatch") setPublishError(t("resultsPublishKeyMismatch"));
				else if (outcome.outcome === "invalid-tally") setPublishError(t("resultsPublishInvalid"));
				else if (outcome.outcome === "not-officer") setPublishError(t("resultsPublishNotOfficer"));
				else if (outcome.outcome === "keys-not-released") setPublishError(t("resultsPublishKeysNotReleased"));
			} catch (err) {
				const outcome = handleDeviceSigningError(err);
				if (outcome.handled || !active.current) return;
				setPublishError(outcome.message ?? t("resultsPublishFailed"));
			} finally {
				publishingRef.current = false;
				if (active.current) setPublishStage("idle");
			}
			void compute(true);
		},
		[compute, getEngine, handleDeviceSigningError, reach, t],
	);

	useFocusEffect(
		useCallback(() => {
			active.current = true;
			compute();
			return () => {
				active.current = false;
			};
		}, [compute]),
	);

	const results = load.kind === "done" ? load.results : null;
	const publication: Publication = load.kind === "done" ? load.publication : { kind: "unknown" };
	const tallied = results?.status === "tallied" ? results : null;
	// One gate for every result, zero blocks included (results-publish.ts). 'tallied' already means the required
	// keyholders released their shares: the engine reports it only once the released shares rebuild the key.
	const gate: PublishGate | null =
		tallied !== null && publication.kind === "unpublished"
			? resultsPublishGate({ validationStartsMs, now: Date.now(), coverageReady: coversDeviceBlocks(tallied, publication) })
			: null;
	const readyToPublish = officer === "yes" && gate?.kind === "ready" && !justPublished;
	const canPublish = readyToPublish && !publishing;

	// The background reminder fires when Publish BECOMES possible (the effect runs on that change only); the
	// notice module posts only off screen, on Android, once per election per launch.
	const noticeCopy = useRef({ electionTitle, t });
	noticeCopy.current = { electionTitle, t };
	useEffect(() => {
		if (!readyToPublish) return;
		void noticeResultsReady({ electionId, ...noticeCopy.current });
	}, [readyToPublish, electionId]);

	// A published count of zero blocks that passes its checks: the election closed with no votes.
	const publishedZero =
		tallied !== null &&
		tallied.blockCount === 0 &&
		publication.kind === "published" &&
		publication.published.blockCount === 0 &&
		publication.published.signatureValid &&
		publication.published.treeCheck.ok;

	// Opened before the Validation start: count again once it passes, so Publish opens without the officer having
	// to guess when to tap Refresh.
	const tooEarlyUntil = gate?.kind === "too-early" ? gate.validationStartsMs : undefined;
	useEffect(() => {
		if (tooEarlyUntil === undefined) return;
		const delay = tooEarlyUntil - Date.now() + 1000;
		if (delay > MAX_TIMER_MS) return;
		const timer = setTimeout(() => {
			setClockTick((n) => n + 1);
			if (active.current && !publishingRef.current) void compute(true);
		}, Math.max(0, delay));
		return () => clearTimeout(timer);
	}, [tooEarlyUntil, compute]);

	// The same confirmation for every count; for zero it says plainly that no votes were counted.
	const confirmPublish = () => {
		if (tallied === null) return;
		const shown = tallied;
		Alert.alert(
			t("resultsPublishConfirmTitle"),
			shown.blockCount === 0
				? t("resultsPublishConfirmBodyZero")
				: t("resultsPublishConfirmBody", { blocks: shown.blockCount, votes: shown.totals.valid }),
			[
				{ text: t("resultsPublishCancel"), style: "cancel" },
				{
					text: t("resultsPublishConfirm"),
					onPress: () => {
						void publish(shown);
					},
				},
			],
		);
	};

	const publishTitle =
		publishStage === "checking"
			? t("resultsPublishChecking")
			: publishStage === "signing"
				? t("resultsPublishing")
				: checkFailed
					? t("resultsPublishTryAgain")
					: t("resultsPublish");

	return (
		<View style={styles.content}>
			<ScrollView style={styles.container} contentContainerStyle={localStyles.scroll}>
				{electionTitle ? (
					<ThemedText type="cardTitle" testID="results-election-title">
						{electionTitle}
					</ThemedText>
				) : null}

				{readyToPublish ? (
					<View testID="results-ready-reminder" style={[styles.cardSurface, { backgroundColor: colors.card, borderColor: colors.primary, borderWidth: 1 }]}>
						<ThemedText type="defaultSemiBold" style={{ color: colors.primary }}>
							{t("resultsReadyToPublish")}
						</ThemedText>
						<ThemedText type="small">{t("resultsReadyToPublishHint")}</ThemedText>
					</View>
				) : null}

				{load.kind === "loading" ? (
					<ThemedText testID="results-loading" style={{ color: colors.textSecondary }}>
						{t("resultsComputing")}
					</ThemedText>
				) : null}

				{load.kind === "failed" ? (
					<ThemedText testID="results-failed" style={{ color: colors.error }}>
						{t("resultsLoadFailed")}
					</ThemedText>
				) : null}

				{results?.status === "no-election" ? (
					<ThemedText testID="results-no-election">{t("resultsNoElection")}</ThemedText>
				) : null}

				{results?.status === "awaiting-keys" ? (
					<View testID="results-awaiting-keys" style={[styles.cardSurface, { backgroundColor: colors.card }]}>
						<ThemedText type="defaultSemiBold">{t("resultsLockedTitle")}</ThemedText>
						<ThemedText>{t("resultsLockedBody")}</ThemedText>
						{results.threshold !== null ? (
							<ThemedText testID="results-released-count" type="defaultSemiBold">
								{t("resultsReleasedCount", { released: results.releasedCount, needed: results.threshold })}
							</ThemedText>
						) : (
							<ThemedText testID="results-no-key">{t("resultsNoElectionKey")}</ThemedText>
						)}
						{results.releasingKeysAt !== null ? (
							<ThemedText type="small" style={{ color: colors.textSecondary }}>
								{t("resultsReleaseFrom", { date: new Date(results.releasingKeysAt).toLocaleString() })}
							</ThemedText>
						) : null}
					</View>
				) : null}

				{results?.status === "unavailable" ? (
					<View testID="results-unavailable" style={[styles.cardSurface, { backgroundColor: colors.card }]}>
						<ThemedText type="defaultSemiBold" style={{ color: colors.error }}>
							{t("resultsUnavailableTitle")}
						</ThemedText>
						<ThemedText type="small" testID="results-unavailable-reason">
							{t(unavailableCopyKey(results.reason))}
						</ThemedText>
					</View>
				) : null}

				{results?.status === "tallied" && results.blockCount === 0 && !publishedZero ? (
					<View testID="results-no-blocks" style={[styles.cardSurface, { backgroundColor: colors.card }]}>
						<ThemedText type="defaultSemiBold" style={readyToPublish ? undefined : { color: colors.warningText }}>
							{/* Once Publish is possible a zero count is a result, not a wait. */}
							{t(readyToPublish ? "resultsZeroReadyToPublish" : "resultsNoBlocksYet")}
						</ThemedText>
					</View>
				) : null}

				{publishedZero ? (
					<View testID="results-no-votes-cast" style={[styles.cardSurface, { backgroundColor: colors.card }]}>
						<ThemedText type="defaultSemiBold">{t("resultsNoVotesCast")}</ThemedText>
					</View>
				) : null}

				{results?.status === "tallied" && results.blockCount > 0 ? (
					<>
						<View testID="results-summary" style={[styles.cardSurface, { backgroundColor: colors.card }]}>
							<ThemedText type="defaultSemiBold" testID="results-valid-total">
								{t("resultsValidVotes", { count: results.totals.valid })}
							</ThemedText>
							<ThemedText type="small">{t("resultsBlocks", { count: results.blockCount })}</ThemedText>
							{results.totals.invalid > 0 ? (
								<ThemedText type="small" testID="results-invalid-total" style={{ color: colors.warningText }}>
									{t("resultsInvalidVotes", { count: results.totals.invalid })}
								</ThemedText>
							) : null}
							{results.totals.excluded > 0 ? (
								<ThemedText type="small" testID="results-excluded-total" style={{ color: colors.warningText }}>
									{t("resultsExcludedVotes", { count: results.totals.excluded })}
								</ThemedText>
							) : null}
							<ThemedText type="small" style={{ color: colors.textSecondary }}>
								{t("resultsKeyholdersUsed", { count: results.keyholdersUsed })}
							</ThemedText>
							<ThemedText type="small" testID="results-received-so-far" style={{ color: colors.textSecondary }}>
								{t("resultsReceivedSoFar")}
							</ThemedText>
						</View>
						{results.ballots.length === 0 ? (
							<ThemedText testID="results-no-ballots">{t("resultsNoBallots")}</ThemedText>
						) : null}
						{results.ballots.map((b) => (
							<View key={b.ballotId} testID={`results-ballot-${b.ballotId}`} style={[styles.cardSurface, { backgroundColor: colors.card }]}>
								{b.description ? <ThemedText type="cardTitle">{b.description}</ThemedText> : null}
								<ThemedText type="small" style={{ color: colors.textSecondary }}>
									{t("resultsBallotVotes", { count: b.valid })}
								</ThemedText>
								{/* A disputed voter sent two different votes; only the first one recorded is in the counts. */}
								{b.disputed > 0 ? (
									<ThemedText type="small" testID={`results-disputed-${b.ballotId}`} style={{ color: colors.warningText }}>
										{t(countKey("resultsDisputed", b.disputed), { count: b.disputed })}
									</ThemedText>
								) : null}
								{/* Which registrants, for an officer of the authority only; the counts above are for everyone. */}
								{b.disputed > 0 && officer === "yes" ? (
									<ThemedText type="small" testID={`results-disputed-ids-${b.ballotId}`} style={{ color: colors.textSecondary }}>
										{t("resultsDisputedRegistrants", {
											ids: results.disputed
												.filter((d) => d.ballotId === b.ballotId)
												.map((d) => d.registrantId)
												.join(", "),
										})}
									</ThemedText>
								) : null}
								{b.questions.map((q) => (
									<QuestionCard key={q.code} question={q} t={t} colors={colors} />
								))}
							</View>
						))}
						<ThemedText type="tiny" testID="results-tally-root" style={{ color: colors.textSecondary }}>
							{t("resultsTallyRoot", { root: results.tallyRoot.slice(0, 16) })}
						</ThemedText>
					</>
				) : null}

				{tallied !== null && publication.kind === "published" ? (
					<View testID="results-published" style={[styles.cardSurface, { backgroundColor: colors.card }]}>
						<ThemedText type="defaultSemiBold">{t("resultsPublishedTitle")}</ThemedText>
						{!(publication.published.signatureValid && publication.published.treeCheck.ok) ? (
							<ThemedText testID="results-published-invalid" style={{ color: colors.error }}>
								{t("resultsPublishedInvalid")}
							</ThemedText>
						) : publication.published.matchesRecomputed === true ? (
							<ThemedText testID="results-published-matches">
								{t("resultsPublishedMatches", { date: new Date(publication.published.publishedAt).toLocaleString() })}
							</ThemedText>
						) : (
							<ThemedText testID="results-published-differs" style={{ color: colors.warningText }}>
								{t("resultsPublishedDiffers", { published: publication.published.blockCount, local: tallied.blockCount })}
							</ThemedText>
						)}
					</View>
				) : null}

				{gate !== null ? (
					<View testID="results-publish-card" style={[styles.cardSurface, { backgroundColor: colors.card }]}>
						<ThemedText type="defaultSemiBold">{t("resultsNotPublishedTitle")}</ThemedText>
						{officer === "no" ? (
							<ThemedText type="small" testID="results-publish-officer-only" style={{ color: colors.textSecondary }}>
								{t("resultsPublishOfficerOnly")}
							</ThemedText>
						) : null}
						{officer === "yes" && gate.kind === "no-timeline" ? (
							<ThemedText type="small" testID="results-publish-no-timeline" style={{ color: colors.textSecondary }}>
								{t("resultsPublishNoTimeline")}
							</ThemedText>
						) : null}
						{officer === "yes" && gate.kind === "too-early" ? (
							<ThemedText type="small" testID="results-publish-too-early" style={{ color: colors.textSecondary }}>
								{t("resultsPublishFrom", { date: new Date(gate.validationStartsMs).toLocaleString() })}
							</ThemedText>
						) : null}
						{officer === "yes" && gate.kind === "blocks-arriving" ? (
							<ThemedText type="small" testID="results-publish-waiting" style={{ color: colors.warningText }}>
								{t("resultsPublishWaitingForBlocks")}
							</ThemedText>
						) : null}
						{officer === "yes" && gate.kind === "ready" && !justPublished ? (
							<ThemedText type="small" testID="results-publish-explain" style={{ color: colors.textSecondary }}>
								{t("resultsPublishExplain")}
							</ThemedText>
						) : null}
						{countChanged ? (
							<ThemedText type="small" testID="results-publish-count-changed" style={{ color: colors.warningText }}>
								{t("resultsPublishCountChanged")}
							</ThemedText>
						) : null}
						{publishError !== undefined ? (
							<ThemedText type="small" testID="results-publish-error" style={{ color: colors.error }}>
								{publishError}
							</ThemedText>
						) : null}
						{officer === "yes" && !justPublished ? (
							<CustomButton
								testID="results-publish"
								title={publishTitle}
								disabled={!canPublish}
								busy={publishing}
								onPress={confirmPublish}
							/>
						) : null}
						{/* A status line that stays on screen while Publish runs: the button title alone was not seen on
						    the 2026-12-10 run (the check was quick and Face ID then covered the screen). */}
						{publishStage !== "idle" ? (
							<ThemedText type="small" testID="results-publish-status" accessibilityLiveRegion="polite" style={{ color: colors.textSecondary }}>
								{t(publishStage === "checking" ? "resultsPublishCheckingStatus" : "resultsPublishSigningStatus")}
							</ThemedText>
						) : null}
						{justPublished ? (
							<ThemedText type="defaultSemiBold" testID="results-publish-done" accessibilityLiveRegion="polite" style={{ color: colors.success }}>
								{t("resultsPublishDone")}
							</ThemedText>
						) : null}
					</View>
				) : null}
			</ScrollView>
			<Footer>
				<CustomButton
					testID="results-refresh"
					title={t("resultsRefresh")}
					disabled={load.kind === "loading" || publishing}
					onPress={() => {
						compute();
					}}
				/>
			</Footer>
		</View>
	);
}

const localStyles = StyleSheet.create({
	scroll: {
		gap: 12,
		paddingBottom: 24,
	},
	shrink: {
		flexShrink: 1,
	},
	question: {
		marginTop: 12,
		gap: 6,
	},
	optionRow: {
		gap: 4,
	},
	optionLabel: {
		flexDirection: "row",
		justifyContent: "space-between",
		gap: 8,
	},
	barTrack: {
		height: 8,
		borderRadius: 4,
		overflow: "hidden",
	},
	barFill: {
		height: 8,
		borderRadius: 4,
	},
});

const styles = { ...globalStyles, ...localStyles };
