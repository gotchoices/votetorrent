import React, { useCallback, useEffect, useRef, useState } from "react";
import { View, ScrollView, StyleSheet } from "react-native";
import { NoNetwork } from "../../components/NoNetwork";
import { useApp } from "../../providers/AppProvider";
import { ChipButton } from "../../components/ChipButton";
import { CollapsibleSection } from "../../components/CollapsibleSection";
import { useTranslation } from "react-i18next";
import { globalStyles } from "../../theme/styles";
import {
	ElectionInit,
	ElectionSummary,
	IElectionsEngine,
	INetworkEngine,
	Proposal,
} from "@votetorrent/vote-core";
import { ElectionCard } from "./components/ElectionCard";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import type { NavigationProp } from "../../navigation/types";
import { ThemedText } from "../../components/ThemedText";
import { InlineError } from "../../components/InlineError";
import { PeerReadUnavailableNotice } from "../../components/PeerReadUnavailableNotice";
import { classifyPeerReadFailure } from "../../engines/peer-read-unavailable";
import { useStrandChanges } from "../../hooks/useStrandChanges";
import { diagnosticTrace } from "../../utils/diagnosticTrace";
import { CustomButton } from "../../components/CustomButton";

/**
 * ElectionsScreen — three stacked sections per Phase 9 D-13:
 *   1. Active/Future elections (no header) + right-aligned CREATE ELECTION chip
 *   2. "Proposed Elections" section (header)
 *   3. "Election History" CollapsibleSection (collapsed by default — mirrors
 *      AuthoritiesScreen's default-collapsed convention)
 *
 * The hand-rolled chevron + state previously used for the history section has
 * been replaced with the shared CollapsibleSection primitive.
 */
/** What started a load, for the `[elections-load]` diagnostic line. */
type ElectionsLoadTrigger = "mount" | "focus" | "change" | "retry";

/**
 * How long a tap on an election waits for `openElection` before it gives up and offers Try Again.
 * On the 2026-12-10 device run one dead Voter phone in the cohort stalled `openElection` for
 * minutes and the tap did nothing at all; a healthy open took 7.6 s on the same network.
 */
export const OPEN_ELECTION_TIMEOUT_MS = 45_000;

class OpenElectionTimeoutError extends Error {
	constructor() {
		super(`openElection did not settle within ${OPEN_ELECTION_TIMEOUT_MS} ms`);
		this.name = "OpenElectionTimeoutError";
	}
}

interface OpenTarget {
	id: string;
	authorityName?: string;
}

export const ElectionsScreen = () => {
	const { getEngine, hasNetwork } = useApp();
	const navigation = useNavigation<NavigationProp>();
	const [, setNetworkEngine] = useState<INetworkEngine>();
	const [electionsEngine, setElectionsEngine] = useState<IElectionsEngine>();
	const [elections, setElections] = useState<ElectionSummary[]>([]);
	const [proposedElections, setProposedElections] = useState<Proposal<ElectionInit>[]>([]);
	const [electionHistory, setElectionHistory] = useState<ElectionSummary[]>([]);
	const [loadError, setLoadError] = useState("");
	const [peerUnavailable, setPeerUnavailable] = useState(false);
	const [hasLoaded, setHasLoaded] = useState(false);
	// The election a tap is opening (spinner on its row, other rows ignore taps), and the last open
	// that failed or timed out (message + Try Again). A newer tap or a retry supersedes an older
	// open: the older one's late result is dropped rather than navigating out from under the user.
	const [opening, setOpening] = useState<OpenTarget | null>(null);
	const [openFailure, setOpenFailure] = useState<(OpenTarget & { peer: boolean }) | null>(null);
	const openSeqRef = useRef(0);
	const { t } = useTranslation();

	// Latest `t` via a ref so the load effects do not re-run when the translator's identity changes.
	const tRef = useRef(t);
	tRef.current = t;

	// A read that could not reach the other devices shows the notice (never engine text); every
	// other failure shows the translated generic copy and keeps the raw error in the console.
	const reportLoadFailure = useCallback(
		(error: unknown) => {
			const peer = classifyPeerReadFailure(error);
			if (peer) {
				console.warn("Elections load: peer unavailable:", peer.reason);
				setPeerUnavailable(true);
				setLoadError("");
				return;
			}
			setPeerUnavailable(false);
			setLoadError(tRef.current("electionsLoadFailed"));
		},
		[]
	);

	// Mount, focus and strand-change loads overlap. A load's outcome (rows, or the failure its caller
	// reports) applies only when no load started after it has already applied, so an older read that
	// settles late never overwrites a newer one: a late empty success used to clear the
	// can't-reach notice and leave "No current elections" on a network nothing could be read from.
	// A superseded failure resolves silently instead of rejecting.
	const startedLoadRef = useRef(0);
	const appliedLoadRef = useRef(0);
	// Diagnostic trace (every build, tester APKs are release builds): one `[elections-load]` line per load
	// with what started it, its sequence number, row counts and whether it applied. Counts only, never rows.
	const loadElections = useCallback(async (trigger: ElectionsLoadTrigger) => {
		const seq = ++startedLoadRef.current;
		const started = Date.now();
		const claim = (): boolean => {
			if (seq < appliedLoadRef.current) return false;
			appliedLoadRef.current = seq;
			return true;
		};
		let rows: [ElectionSummary[], Proposal<ElectionInit>[], ElectionSummary[]];
		let engine: IElectionsEngine;
		try {
			engine = await getEngine<IElectionsEngine>("elections");
			rows = await Promise.all([engine.getElections(), engine.getProposedElections(), engine.getElectionHistory()]);
		} catch (error) {
			const applied = claim();
			diagnosticTrace(
				`[elections-load] ${trigger} seq=${seq} failed=${error instanceof Error ? error.name : typeof error} ms=${Date.now() - started} applied=${applied}`
			);
			if (!applied) return;
			throw error;
		}
		const applied = claim();
		diagnosticTrace(
			`[elections-load] ${trigger} seq=${seq} current=${rows[0].length} proposed=${rows[1].length} history=${rows[2].length} ms=${Date.now() - started} applied=${applied}`
		);
		if (!applied) return;
		setElectionsEngine(engine);
		setElections(rows[0]);
		setProposedElections(rows[1]);
		setElectionHistory(rows[2]);
		setHasLoaded(true);
		setPeerUnavailable(false);
		setLoadError("");
	}, [getEngine]);

	const retryLoad = useCallback(() => {
		loadElections("retry").catch(reportLoadFailure);
	}, [loadElections, reportLoadFailure]);

	useEffect(() => {
		if (hasNetwork) {
			getEngine("network").then((engine) => {
				setNetworkEngine(engine as INetworkEngine);
			});
		}
	}, [hasNetwork]);

	useEffect(() => {
		async function initializeElectionsEngine() {
			if (!hasNetwork) return;
			try {
				await loadElections("mount");
			} catch (error) {
				console.warn("Error loading elections:", error);
				reportLoadFailure(error);
			}
		}
		initializeElectionsEngine();
	}, [hasNetwork, loadElections, reportLoadFailure]);

	// Re-load when the open strand reports a change to an election table: another officer's new election,
	// revision or ballot appears while this list is on screen, not only on the next focus.
	useStrandChanges(
		["App.Election", "App.ProposedElection", "App.ElectionRevision", "App.ProposedElectionRevision", "App.Ballot"],
		() => {
			if (hasNetwork) loadElections("change").catch(reportLoadFailure);
		},
		"authority-elections",
	);

	// Phase 9 plan 09-15 — re-load on screen focus so a newly created election/revision
	// appears on return (mirrors the useFocusEffect pattern from the ballot round in 09-09).
	useFocusEffect(
		useCallback(() => {
			async function reloadElections() {
				if (!hasNetwork) return;
				try {
					await loadElections("focus");
				} catch (error) {
					console.warn("Error reloading elections on focus:", error);
					reportLoadFailure(error);
				}
			}
			reloadElections();
		}, [hasNetwork, loadElections, reportLoadFailure])
	);

	if (!hasNetwork) {
		return <NoNetwork />;
	}

	const navigateToElectionDetails = async (electionId: string, authorityName?: string) => {
		if (!electionsEngine || opening) return;
		const seq = ++openSeqRef.current;
		const target: OpenTarget = { id: electionId, authorityName };
		setOpening(target);
		setOpenFailure(null);
		const started = Date.now();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const engine = await Promise.race([
				electionsEngine.openElection(electionId),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new OpenElectionTimeoutError()), OPEN_ELECTION_TIMEOUT_MS);
				}),
			]);
			if (seq !== openSeqRef.current) return;
			diagnosticTrace(`[elections-open] seq=${seq} ok ms=${Date.now() - started}`);
			setOpening(null);
			navigation.navigate("ElectionDetails", {
				electionEngine: engine,
				// The list row already knows the authority's display name; the details header used to
				// fall back to the raw authority id.
				authorityName,
			});
		} catch (error) {
			if (seq !== openSeqRef.current) return;
			const timedOut = error instanceof OpenElectionTimeoutError;
			const peer = timedOut || classifyPeerReadFailure(error) !== null;
			diagnosticTrace(
				`[elections-open] seq=${seq} failed=${error instanceof Error ? error.name : typeof error} ms=${Date.now() - started}`
			);
			if (!timedOut) console.warn("Error opening election:", error);
			setOpening(null);
			setOpenFailure({ ...target, peer });
		} finally {
			if (timer) clearTimeout(timer);
		}
	};

	const isOpening = (id: string) => opening?.id === id;

	return (
		<ScrollView keyboardShouldPersistTaps="handled" style={styles.container}>
			<InlineError message={loadError} />
			{loadError ? (
				<View testID="elections-load-retry" style={styles.retryRow}>
					<ChipButton label={t("loadRetryButton")} icon="rotate-right" onPress={retryLoad} />
				</View>
			) : null}
			{opening ? (
				<ThemedText type="small" testID="election-opening" style={styles.openingText}>
					{t("electionOpening")}
				</ThemedText>
			) : null}
			{openFailure ? (
				<View testID="election-open-failure" accessibilityRole="alert" style={styles.openFailure}>
					<InlineError message={t(openFailure.peer ? "electionOpenPeerUnavailable" : "electionOpenFailed")} />
					<CustomButton
						title={t("electionOpenRetry")}
						icon="rotate-right"
						size="tall"
						testID="election-open-retry"
						onPress={() => navigateToElectionDetails(openFailure.id, openFailure.authorityName)}
					/>
				</View>
			) : null}
			{peerUnavailable ? (
				<PeerReadUnavailableNotice variant={hasLoaded ? "stale" : "unavailable"} onRetry={retryLoad} />
			) : null}
			{/* Section 1: Active / Future elections — no header per D-13 */}
			<View style={styles.section}>
				{elections.length > 0 ? (
					elections.map((election) => (
						<ElectionCard
							key={election.id}
							election={election}
							busy={isOpening(election.id)}
							disabled={opening !== null}
							onPress={() => {
								navigateToElectionDetails(election.id, election.authorityName);
							}}
						/>
					))
				) : hasLoaded ? (
					<ThemedText style={styles.emptyText}>{t("noCurrentElections")}</ThemedText>
				) : !loadError && !peerUnavailable ? (
					<ThemedText testID="elections-loading" style={styles.emptyText}>{t("loading")}</ThemedText>
				) : null}
				<View style={styles.buttonContainer}>
					<ChipButton
						label={t("createElection")}
						icon="plus"
						onPress={() => navigation.navigate("CreateElection")}
					/>
				</View>
			</View>

			{/* Section 2: Proposed Elections — titled section */}
			<View style={styles.section}>
				<ThemedText type="title">{t("proposedElections")}</ThemedText>
				{proposedElections.length > 0 ? (
					proposedElections.map((election) => (
						<ElectionCard
							key={election.proposed.election.id}
							election={election.proposed.election}
							busy={isOpening(election.proposed.election.id)}
							disabled={opening !== null}
							onPress={() => {
								navigateToElectionDetails(election.proposed.election.id);
							}}
						/>
					))
				) : hasLoaded ? (
					<ThemedText style={styles.emptyHint}>{t("noProposedElectionsCurrently")}</ThemedText>
				) : null}
			</View>

			{/* Section 3: Election History — CollapsibleSection per D-13 */}
			<CollapsibleSection title={t("electionHistory")} defaultExpanded={false}>
				{electionHistory.length > 0 ? (
					electionHistory.map((historyItem) => (
						<ElectionCard
							key={historyItem.id}
							election={historyItem}
							busy={isOpening(historyItem.id)}
							disabled={opening !== null}
							onPress={() => {
								navigateToElectionDetails(historyItem.id, historyItem.authorityName);
							}}
						/>
					))
				) : hasLoaded ? (
					<ThemedText style={styles.emptyText}>{t("noHistoryFound")}</ThemedText>
				) : null}
			</CollapsibleSection>
		</ScrollView>
	);
};

const localStyles = StyleSheet.create({
	buttonContainer: {
		flexDirection: "row",
		justifyContent: "flex-end",
		padding: 16,
	},
	retryRow: {
		alignItems: "flex-start",
		marginBottom: 8,
	},
	emptyText: {
		padding: 16,
	},
	openingText: {
		marginTop: 4,
		marginBottom: 4,
	},
	openFailure: {
		marginTop: 4,
		marginBottom: 8,
		gap: 4,
	},
	emptyHint: {
		marginTop: 8,
		marginBottom: 4,
		fontStyle: "italic",
		opacity: 0.6,
	},
});

const styles = { ...globalStyles, ...localStyles };

export default ElectionsScreen;
