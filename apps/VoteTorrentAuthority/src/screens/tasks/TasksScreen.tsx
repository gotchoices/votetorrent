import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { View, StyleSheet, ScrollView } from "react-native";
import { ExtendedTheme, useTheme } from "@react-navigation/native";
import { globalStyles } from "../../theme/styles";
import { ThemedText } from "../../components/ThemedText";
import { useTranslation } from "react-i18next";
import { useApp } from "../../providers/AppProvider";
import {
	IKeysTasksEngine,
	ISignatureTasksEngine,
	ReleaseKeyTask,
	SignatureTask,
	AdminSignatureTask,
	AuthoritySignatureTask,
	RegistrantSignatureTask,
} from "@votetorrent/vote-core";
import TaskCard from "./components/TaskCard";
import type { NavigationProp } from "../../navigation/types";
import { useNavigation, useFocusEffect } from "@react-navigation/native";
import FontAwesome6 from "react-native-vector-icons/FontAwesome6";
import { InlineError } from "../../components/InlineError";
import { ChipButton } from "../../components/ChipButton";
import { NoNetwork } from "../../components/NoNetwork";
import { PeerReadUnavailableNotice } from "../../components/PeerReadUnavailableNotice";
import { classifyPeerReadFailure } from "../../engines/peer-read-unavailable";
import { isNoNetworkEstablishedError } from "../../engines/engine-factory";
import { loadRenderableSignatureTasks, type RenderableSignatureTask } from "./renderable-signature-tasks";
import { loadDeviceRequestTasks, type DeviceRequestTask } from "./device-request-tasks";
import { AuthorityPresenceNotice } from "../../components/AuthorityPresenceNotice";
import { officerAuthoritiesWithScope, type OfficerAuthority } from "../../engines/authority-presence";
import { useStrandChanges } from "../../hooks/useStrandChanges";
import { keyholderDkgRunner } from "../../engines/keyholder-dkg-runner";
import { beginTaskLoad, publishTaskCount, registerTaskListRefresher } from "./task-count-channel";

// Resolve the authority grouping key for a task. Falls back to the network
// name when an authority-specific name is not accessible on the task type
// (e.g. release-key tasks expose only authorityId via ElectionCore).
function getAuthorityGroupKey(task: ReleaseKeyTask | SignatureTask | DeviceRequestTask): string {
	if (task.type === "device-request") {
		return task.authorityName;
	}
	if (task.type === "release-key") {
		return task.network.name;
	}
	if (task.type === "signature") {
		switch (task.signatureType) {
			case "admin":
				// Defensive: authority may be absent if materialisation failed; fall back to network name.
				return (task as AdminSignatureTask).authority?.name ?? task.network.name;
			case "authority":
				return (task as AuthoritySignatureTask).authority?.proposed?.name ?? task.network.name;
			case "network":
			case "election":
			case "election-revision":
			case "ballot":
			default:
				return task.network.name;
		}
	}
	return "";
}

export default function TasksScreen() {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const { getEngine, createPeerStagingTransports } = useApp();
	const [releaseKeyTasks, setReleaseKeyTasks] = useState<ReleaseKeyTask[]>();
	// Device-change requests awaiting this officer (device-request-tasks.ts); never fails the screen.
	const [deviceTasks, setDeviceTasks] = useState<DeviceRequestTask[]>([]);
	// Authorities this officer handles voters for ('vrg'): each warns when no phone serving it is reachable.
	const [voterAuthorities, setVoterAuthorities] = useState<OfficerAuthority[]>([]);
	const [signatureTasks, setSignatureTasks] = useState<RenderableSignatureTask[]>();
	const [loadError, setLoadError] = useState("");
	const [peerUnavailable, setPeerUnavailable] = useState(false);
	// Distinct from loadError: "no network selected yet" is the expected first-run
	// state, so it renders the friendly <NoNetwork /> empty state rather than an
	// error banner carrying an internal EngineFactory message.
	const [hasNetwork, setHasNetwork] = useState(true);
	const navigation = useNavigation<NavigationProp>();

	useLayoutEffect(() => {
		navigation.setOptions({ title: t("allNetworks") });
	}, [navigation, t]);

	// Finding 16 (run 2026-12-08): only the latest-started load may set the list, and each applied load publishes
	// the count it renders to the tab badge (task-count-channel.ts), so the badge and the list show one load.
	const loadSeq = useRef(0);
	const loadTasksEngines = useCallback(async () => {
		const seq = ++loadSeq.current;
		const ticket = beginTaskLoad();
		const isLatest = () => seq === loadSeq.current;
		setLoadError("");
		setPeerUnavailable(false);
		setHasNetwork(true);
		try {
			const [keyTasksEngine, signatureTasksEngine] = await Promise.all([
				getEngine<IKeysTasksEngine>("keysTasksEngine"),
				getEngine<ISignatureTasksEngine>("signatureTasksEngine"),
			]);

			const [keysToRelease, requestedSignatures] = await Promise.all([
				keyTasksEngine.getKeysToRelease(true),
				signatureTasksEngine.getRequestedSignatures(true),
			]);
			// 62-12 (Surface 5): loadRenderableSignatureTasks is the ONE shared filter —
			// see renderable-signature-tasks.ts for the full rationale (registrant exclusion,
			// D-11 unreachable exclusion). useTaskCount.ts calls the SAME function.
			const renderable = await loadRenderableSignatureTasks(signatureTasksEngine, requestedSignatures);
			const devices = await loadDeviceRequestTasks({ getEngine, createPeerStagingTransports });
			// A load that started later is running: it sets the list and the badge.
			if (!isLatest()) return;
			setReleaseKeyTasks(keysToRelease);
			setSignatureTasks(renderable);
			setDeviceTasks(devices);
			publishTaskCount(ticket, keysToRelease.length + renderable.length + devices.length);
			const authorities = await officerAuthoritiesWithScope(getEngine, "vrg");
			if (isLatest()) setVoterAuthorities(authorities);
		} catch (error) {
			if (!isLatest()) return;
			if (isNoNetworkEstablishedError(error)) {
				// Expected on first run / after leaving a network — not an error. Nothing to count either.
				setHasNetwork(false);
				publishTaskCount(ticket, 0);
				return;
			}
			const peer = classifyPeerReadFailure(error);
			if (peer) {
				console.warn("Tasks load: peer unavailable:", peer.reason);
				setPeerUnavailable(true);
				return;
			}
			console.error("Error in loadTasksEngines:", error);
			setLoadError(t("tasksLoadFailed"));
		}
	}, [getEngine, createPeerStagingTransports, t]);

	// While this list is mounted the tab badge refreshes through it (task-count-channel.ts).
	const loadRef = useRef(loadTasksEngines);
	loadRef.current = loadTasksEngines;
	useEffect(
		() =>
			registerTaskListRefresher(() => {
				void loadRef.current();
			}),
		[],
	);

	useFocusEffect(
		useCallback(() => {
			loadTasksEngines();
			// Opening Tasks wakes key generation stopped by a declined fingerprint prompt
			// (engines/keyholder-dkg-runner.ts); a seat with nothing due never prompts.
			const runner = keyholderDkgRunner();
			runner.setGetEngine(getEngine);
			void runner.resume();
		}, [loadTasksEngines, getEngine])
	);

	// A task another officer created or completed shows up while this list is on screen.
	useStrandChanges(["App.Task"], () => {
		loadTasksEngines();
	}, "authority-tasks");

	// Matches ElectionsScreen/AuthoritiesScreen: no network selected is an empty
	// state, not a failure. Checked before isEmpty so the friendly prompt wins
	// over "no tasks" (which would wrongly imply the network had been consulted).
	if (!hasNetwork) {
		return <NoNetwork />;
	}

	// 48-11 handoff / 62-12 (Surface 5, D-11): the pull-and-seed call above stays UNCHANGED —
	// it is idempotent and the registration approval ceremony needs it, so it must keep firing
	// from this consumer verbatim. The RENDERED population is filtered by
	// `loadRenderableSignatureTasks` in renderable-signature-tasks.ts — see that module for the
	// full rationale ('registrant' tasks never reach this screen; an `unreachable` session takes
	// the existing closed-task path, same as 'registrant'). `useTaskCount.ts` calls the SAME
	// function, so the list and the badge can never diverge.
	const renderableSignatureTasks = signatureTasks ?? [];

	const peerNotice = peerUnavailable ? (
		<PeerReadUnavailableNotice
			variant={releaseKeyTasks !== undefined || signatureTasks !== undefined ? "stale" : "unavailable"}
			onRetry={loadTasksEngines}
		/>
	) : null;

	// Nothing loaded and the other devices cannot be reached: say so, never "no tasks".
	if (peerUnavailable && releaseKeyTasks === undefined && signatureTasks === undefined) {
		return <ScrollView style={styles.container}>{peerNotice}</ScrollView>;
	}

	// "Try again" in the error text needs something to tap.
	const loadRetry = loadError ? (
		<View testID="tasks-load-retry" style={styles.retryRow}>
			<ChipButton label={t("loadRetryButton")} icon="rotate-right" onPress={() => void loadTasksEngines()} />
		</View>
	) : null;
	// Before the first read answers, say so: a blank list reads as "nothing to do".
	const firstLoad = releaseKeyTasks === undefined && signatureTasks === undefined && !loadError && !peerUnavailable;

	const isEmpty =
		releaseKeyTasks !== undefined &&
		signatureTasks !== undefined &&
		releaseKeyTasks.length === 0 &&
		renderableSignatureTasks.length === 0 &&
		deviceTasks.length === 0;

	if (isEmpty) {
		return (
			<View style={styles.emptyState}>
				<InlineError message={loadError} />
				{loadRetry}
				{peerNotice}
				{voterAuthorities.map((a) => (
					<AuthorityPresenceNotice key={a.id} authorityId={a.id} authorityName={a.name} />
				))}
				<FontAwesome6 name="clipboard-list" size={48} color={colors.textSecondary} />
				<ThemedText type="title">{t("noTasks")}</ThemedText>
				<ThemedText type="default">{t("noTasksHelper")}</ThemedText>
				{/* Some voter requests (a first phone, a decision not yet sent) are only listed in the inbox. */}
				{voterAuthorities.length > 0 ? (
					<View testID="tasks-empty-registration-requests" style={styles.emptyLinks}>
						<ThemedText type="small" style={[styles.emptyLinksText, { color: colors.textSecondary }]}>
							{t("noTasksRegistrationRequestsHint")}
						</ThemedText>
						{voterAuthorities.map((a) => (
							<ChipButton
								key={a.id}
								label={t("noTasksOpenRegistrationRequests", { authorityName: a.name })}
								onPress={() => navigation.navigate("RegistrationInbox", { authorityId: a.id })}
							/>
						))}
					</View>
				) : null}
			</View>
		);
	}

	// Build an authority-keyed map preserving engine order. We walk
	// releaseKeyTasks first, then renderableSignatureTasks; within each
	// authority bucket we preserve the order tasks arrived from the engine
	// (D-04 — no sort). Each entry carries the task's co-signing status (null
	// for release-key tasks — TaskCard/ThresholdProgressNote render nothing for null).
	type GroupedEntry = { task: ReleaseKeyTask | SignatureTask | DeviceRequestTask; status: RenderableSignatureTask["status"] };
	const grouped = new Map<string, GroupedEntry[]>();
	const pushEntry = (entry: GroupedEntry) => {
		const key = getAuthorityGroupKey(entry.task);
		const bucket = grouped.get(key);
		if (bucket) {
			bucket.push(entry);
		} else {
			grouped.set(key, [entry]);
		}
	};
	(releaseKeyTasks ?? []).forEach((task) => pushEntry({ task, status: null }));
	renderableSignatureTasks.forEach((entry) => pushEntry({ task: entry.task, status: entry.status }));
	deviceTasks.forEach((task) => pushEntry({ task, status: null }));

	const renderChipForTask = (task: ReleaseKeyTask | SignatureTask | DeviceRequestTask) => {
		if (task.type === "release-key") {
			return { label: t("chipRelease"), color: colors.important };
		}
		if (task.type === "device-request") {
			return { label: t("chipDevice"), color: colors.accent };
		}
		if (task.signatureType === "registrant") {
			return { label: t("chipRegistration"), color: colors.accent };
		}
		if (task.signatureType === "certification") {
			return { label: t("chipCertify"), color: colors.accent };
		}
		// signature tasks
		return { label: t("chipSignature"), color: colors.accent };
	};

	return (
		<ScrollView style={styles.container}>
			<InlineError message={loadError} />
			{loadRetry}
			{firstLoad ? (
				<ThemedText testID="tasks-loading" type="default" style={{ color: colors.textSecondary }}>
					{t("loading")}
				</ThemedText>
			) : null}
			{peerNotice}
			{voterAuthorities.map((a) => (
				<AuthorityPresenceNotice key={a.id} authorityId={a.id} authorityName={a.name} />
			))}
			{Array.from(grouped.entries()).map(([authorityName, entries]) => (
				<View key={authorityName} style={styles.section}>
					<ThemedText type="title">{authorityName}</ThemedText>
					<View>
						{entries.map((entry, index) => {
							const { task } = entry;
							const chip = renderChipForTask(task);
							// Registration and device approvals open their own approval screens (the D-07
							// checklist, the attestation evidence), never the generic SignatureTask screen.
							const onPress =
								task.type === "release-key"
									? () => navigation.navigate("KeyRelease", { task: task as ReleaseKeyTask })
									: task.type === "device-request"
										? () => navigation.navigate("AssociationRequestApproval", { requestId: task.requestId, authorityId: task.authorityId })
										: task.signatureType === "registrant"
											? () => {
													const reg = task as RegistrantSignatureTask;
													if (reg.authorityId) {
														navigation.navigate("RegistrationRequestApproval", { requestId: reg.requestId, authorityId: reg.authorityId });
													}
												}
											: () => navigation.navigate("SignatureTask", { task: task as SignatureTask });
							return (
								<TaskCard
									key={`${authorityName}-${index}`}
									task={task}
									onPress={onPress}
									chipLabel={chip.label}
									chipColor={chip.color}
									thresholdStatus={entry.status}
								/>
							);
						})}
					</View>
				</View>
			))}
		</ScrollView>
	);
}

const localStyles = StyleSheet.create({
	emptyState: {
		flex: 1,
		alignItems: "center",
		justifyContent: "center",
		paddingTop: 48,
	},
	retryRow: {
		alignItems: "flex-start",
		marginBottom: 8,
	},
	emptyLinks: {
		alignItems: "center",
		gap: 12,
		marginTop: 24,
		paddingHorizontal: 24,
	},
	emptyLinksText: {
		textAlign: "center",
	},
});

const styles = { ...globalStyles, ...localStyles };

export { TasksScreen };
