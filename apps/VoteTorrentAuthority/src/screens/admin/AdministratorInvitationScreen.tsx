import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollView, StyleSheet, View } from "react-native";
import { ExtendedTheme, useNavigation, useRoute, useTheme } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import type {
	Authority,
	IAuthorityEngine,
	IInvitationEngine,
	INetworkEngine,
	InviteStatus,
	Scope,
	SentOfficerInvite,
} from "@votetorrent/vote-core";
import { scopeLabel } from "../../utils/scopeLabel";
import { ThemedText } from "../../components/ThemedText";
import { CustomButton } from "../../components/CustomButton";
import { CustomTextInput } from "../../components/CustomTextInput";
import { InviteShareBlock } from "../invitations/InviteShareBlock";
import { Footer } from "../../components/Footer";
import { InlineError } from "../../components/InlineError";
import { SignatureTaskFooter } from "../../components/SignatureTaskFooter";
import type { RootStackParamList } from "../../navigation/types";
import { useApp } from "../../providers/AppProvider";
import { createDeviceSigner } from "../../engines/device-signer";
import { getOrCreateDeviceUser } from "../../engines/device-user";
import { getOfficerAcceptProvisioning } from "../../engines/officer-accept-provisioning";
import { adminChangeErrorKey } from "../../utils/adminChangeErrors";
import { globalStyles } from "../../theme/styles";
import { FOUNDING_OFFICER_SCOPES } from "../../utils/foundingOfficerScopes";
import { useDeviceSigningErrorHandler } from "../../hooks/useDeviceSigningErrorHandler";
import { useUnsharedInviteGuard } from "../../hooks/useUnsharedInviteGuard";
import { KeyboardAvoidingScreen } from "../../components/KeyboardAvoidingScreen";
import {
	inviteAcceptErrorKey,
	inviteLoadErrorKey,
	isShareExpired,
	parseInviteExpirationMs,
	parseInviteShare,
	resolveInviteFromShare,
} from "../invitations/invite-share";
import { answerOfficerInvite, redeemOfficerInviteGrant, sendOfficerInvite, type SendOfficerInviteParams } from "@votetorrent/workflows/authority";
import { ownerGrantRedeemer, ownerGrantSender } from "../../engines/officer-owner-grant";
import { useCadreNodeIfAny } from "../../providers/cadre-node-context";
import { ToggleRow } from "../../components/ToggleRow";
import { useToast } from "../../components/Toast";
import { errorLogSummary } from "../../utils/errorLogSummary";
import { takeInviteShare } from "../invitations/invite-share-handoff";
import { InviteSharePasteField } from "../invitations/InviteSharePasteField";

type AdministratorInvitationParams = {
	mode: "send" | "accept";
	shareToken?: string;
	authority?: Authority;
	officerInit?: { name: string; title: string };
};

export default function AdministratorInvitationScreen() {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
	const { mode, shareToken, authority, officerInit } = useRoute().params as AdministratorInvitationParams;
	const { getEngine } = useApp();

	// Send-mode form state
	const [name, setName] = useState(mode === "send" ? (officerInit?.name ?? "") : "");
	const [title, setTitle] = useState(mode === "send" ? (officerInit?.title ?? "") : "");
	// Share text shown after a successful send (D-05)
	const [shareText, setShareText] = useState<string>("");
	// Protects the only copy of the minted invite until it is shared or copied; confirms before discarding it.
	const markInviteShared = useUnsharedInviteGuard(shareText);
	const [errorMessage, setErrorMessage] = useState<string>("");
	const [isSending, setIsSending] = useState(false);
	const handleDeviceSigningError = useDeviceSigningErrorHandler();

	// Officer cohorts: an owner phone may let the invited officer make voter codes. Off by default, because it
	// makes that officer's phone a network owner. Absent on a phone that is not an owner.
	const node = useCadreNodeIfAny();
	const [grantNode, setGrantNode] = useState<SendOfficerInviteParams["ownerGrantNode"]>(undefined);
	const [letInviteVoters, setLetInviteVoters] = useState(false);
	useEffect(() => {
		if (mode !== "send" || !node) return;
		let cancelled = false;
		void ownerGrantSender(node).then((sender) => {
			if (!cancelled) setGrantNode(sender);
		});
		return () => {
			cancelled = true;
		};
	}, [mode, node]);

	// Accept-mode paste field (D-06 — invitee pastes the share text here)
	const [pastedInvite, setPastedInvite] = useState<string>(() => takeInviteShare(shareToken) ?? "");
	const parsed = useMemo(() => parseInviteShare(pastedInvite), [pastedInvite]);
	// An expired share is shown as expired before any prompt or engine write; the engine refusal stays the authority.
	const expiredAt = useMemo(() => {
		if (!parsed || !isShareExpired(parsed, Date.now())) return undefined;
		const ms = parseInviteExpirationMs(parsed.expiration as string);
		return ms === undefined ? undefined : new Date(ms).toLocaleString();
	}, [parsed]);
	const expired = expiredAt !== undefined;
	// The slot resolved from the paste (by InviteKey + type); accept and decline sign against it.
	const [resolved, setResolved] = useState<{ slotCid: string; invitePrivate: string } | undefined>(undefined);

	// Accept-mode fetched invite
	const [invite, setInvite] = useState<InviteStatus<SentOfficerInvite> | undefined>(undefined);
	// Set when the invite fetch fails, so the screen stops showing "Loading…" forever.
	const [inviteLoadFailed, setInviteLoadFailed] = useState(false);
	const [networkName, setNetworkName] = useState("");

	useEffect(() => {
		// Network context for the invitation header (best-effort; real engine later).
		async function loadNetwork() {
			try {
				const engine = await getEngine<INetworkEngine>("network");
				const details = await engine?.getDetails();
				if (details?.network?.name) setNetworkName(details.network.name);
			} catch (error) {
				console.warn("Error loading network for invitation:", error instanceof Error ? error.name : "unknown");
			}
		}
		loadNetwork();
	}, [getEngine]);

	useLayoutEffect(() => {
		navigation.setOptions({
			title: mode === "send" ? t("sendInvitation") : t("invitation"),
		});
	}, [navigation, t, mode]);

	// Map a failed resolve/accept/decline to user copy. Never render engine text or any Cid.
	const mapAcceptError = (error: unknown): string => {
		const key = inviteAcceptErrorKey(error);
		return t(key ?? "invitationAcceptFailed");
	};

	// Resolve the slot from the pasted share, then load the invite details from the resolved Cid.
	useEffect(() => {
		if (mode !== "accept") return;
		setResolved(undefined);
		setInvite(undefined);
		setInviteLoadFailed(false);
		// gap9/IN-08: a stale error never outlives the paste that caused it.
		setErrorMessage("");
		if (!pastedInvite.trim()) return;
		if (!parsed) return; // still typing; the paste hint stays up
		if (expired) return; // expired share: no engine lookup; the notice explains
		let cancelled = false;
		(async () => {
			try {
				const engine = await getEngine<IInvitationEngine>("invitations");
				const r = await resolveInviteFromShare(engine, pastedInvite, "of");
				const status = r.status as InviteStatus<any> | undefined;
				if (cancelled) return;
				setErrorMessage("");
				setResolved({ slotCid: r.slotCid, invitePrivate: r.invitePrivate });
				setInvite(status);
			} catch (error) {
				if (cancelled) return;
				console.warn("Error loading officer invite:", errorLogSummary(error));
				setInviteLoadFailed(true);
				setErrorMessage(t(inviteLoadErrorKey(error)));
			}
		})();
		return () => {
			cancelled = true;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [mode, pastedInvite, getEngine, expired]);

	// INV-01: real officer invite send with device signature (D-01/D-03/D-04)
	// WR-R3-08: `isSending` disables Send only after a re-render, so two taps in one frame would each
	// mint an invitation slot. This ref latches synchronously, before any await.
	const sendingRef = useRef(false);
	const sendInvitation = async () => {
		// Pattern B: clear any prior error so a retry starts clean.
		setErrorMessage("");
		setIsSending(true);
		try {
			if (!authority?.id) {
				setErrorMessage(t("invitationNeedsAuthority"));
				return;
			}

			// Resolve device user for the signing identity (D-01).
			const deviceUser = await getOrCreateDeviceUser("Device User");

			// Open the authority engine for this authority.
			const authorityEngine = await getEngine<IAuthorityEngine>("authority", authority.id);

			// D-01/D-03/D-04: device signer callback; the engine computes Digest(InviteSlot.Cid) and passes
			// the bytes to it. The key never crosses into vote-engine (D-01). The shared sendOfficerInvite
			// mints the one-time invite, saves it signed under 'rad' and returns the share text (D-05/D-27).
			const signer = await createDeviceSigner(deviceUser.name);
			const { shareText: sharePayload, ownerGrant } = await sendOfficerInvite({
				authorityEngine,
				init: { name, title, scopes: [...FOUNDING_OFFICER_SCOPES] },
				sign: signer,
				ownerGrantNode: letInviteVoters ? grantNode : undefined,
			});
			setShareText(sharePayload);
			if (ownerGrant?.ok === false) {
				console.warn("officer owner grant failed:", errorLogSummary(ownerGrant.error));
				setErrorMessage(t("officerInviteVotersNotIncluded"));
			}
			// D-08: do NOT navigate away immediately — keep screen so Copy affordance shows.
		} catch (error) {
			console.warn("onSend error:", error instanceof Error ? error.name : "unknown");
			const outcome = handleDeviceSigningError(error);
			if (outcome.handled) return;
			setErrorMessage(outcome.message ?? t("invitationSendFailed"));
		} finally {
			setIsSending(false);
		}
	};
	const onSend = async () => {
		if (sendingRef.current) return;
		sendingRef.current = true;
		try {
			await sendInvitation();
		} finally {
			sendingRef.current = false;
		}
	};

	// D-06: accept - the slot is resolved from the pasted share, never from a route id.
	const respondingRef = useRef(false);
	// Which answer is in flight: the footer shows its spinner and keeps both buttons off.
	const [answering, setAnswering] = useState<"accept" | "reject" | undefined>(undefined);
	const showToast = useToast();
	// The accept is written but the owner access it carried is not redeemed yet: only that is tried again.
	const [grantPending, setGrantPending] = useState(false);
	const finishAccept = () => {
		showToast(t("administratorAcceptSuccess"), { testID: "administrator-accept-success" });
		navigation.goBack();
	};
	const retryGrant = async () => {
		const redeemer = ownerGrantRedeemer(node);
		if (respondingRef.current || !redeemer) return;
		respondingRef.current = true;
		setAnswering("accept");
		try {
			const result = await redeemOfficerInviteGrant(pastedInvite, redeemer);
			if (result?.ok === false) console.warn("officer owner grant retry failed:", errorLogSummary(result.error));
			else finishAccept();
		} finally {
			respondingRef.current = false;
			setAnswering(undefined);
		}
	};
	const respond = async (accept: boolean) => {
		// gap6/IN-04: one in-flight answer at a time (the ref closes the window before state re-renders).
		if (respondingRef.current) return;
		respondingRef.current = true;
		setAnswering(accept ? "accept" : "reject");
		setErrorMessage("");
		try {
			// 66.1-07 (D-12): an accept carries the phone's own user id, name and current signing key, read
			// BEFORE any engine call so a phone with no key goes straight to secure signing setup. Decline
			// never reads it. gap7/WR-01: the shared answerOfficerInvite re-resolves the slot at press time
			// (bounded lookup) and calls the SIGNED respondToInvite path for both answers (T-21-11-03, D-09).
			const engine = await getEngine<IInvitationEngine>("invitations");
			const { ownerGrant } = await answerOfficerInvite({
				invitations: engine,
				shareText: pastedInvite,
				accept,
				provisioning: getOfficerAcceptProvisioning,
				ownerGrant: ownerGrantRedeemer(node),
			});
			if (ownerGrant?.ok === false) {
				console.warn("officer owner grant redeem failed:", errorLogSummary(ownerGrant.error));
				setGrantPending(true);
				return;
			}
			// GAP-2: navigate ONLY on success - the InviteResult is now written.
			if (accept) {
				finishAccept();
				return;
			}
			showToast(t("invitationRejectedToast"), { testID: "administrator-reject-success" });
			navigation.goBack();
		} catch (error) {
			console.warn("Error responding to invite:", errorLogSummary(error));
			const outcome = handleDeviceSigningError(error);
			if (outcome.handled) return;
			const key = adminChangeErrorKey(error);
			setErrorMessage(key ? t(key) : mapAcceptError(error));
		} finally {
			respondingRef.current = false;
			setAnswering(undefined);
		}
	};
	const onAccept = () => (expired ? undefined : respond(true));
	const onDecline = () => respond(false);

	if (mode === "send") {
		return (
			<View style={styles.content}>
				<ScrollView keyboardShouldPersistTaps="handled" style={styles.container}>
					<View style={styles.section}>
						<ThemedText type="title" style={styles.sectionTitle}>
							{t("administratorInvitation")}
						</ThemedText>
						<CustomTextInput title={t("name")} value={name} onChangeText={setName} />
						<CustomTextInput title={t("title")} value={title} onChangeText={setTitle} />
						{grantNode && !shareText ? (
							<>
								<ToggleRow
									testID="officer-invite-voters-toggle"
									label={t("officerInviteVotersLabel")}
									accessibilityLabel={t("officerInviteVotersLabel")}
									value={letInviteVoters}
									onValueChange={setLetInviteVoters}
								/>
								<ThemedText type="small">{t("officerInviteVotersHelp")}</ThemedText>
							</>
						) : null}

						{/* D-05: render share text + Copy button after a successful send */}
						{shareText ? (
							<InviteShareBlock label={t("invitationKey")} shareText={shareText} testIDPrefix="administrator-invitation-share" onShared={markInviteShared} />
						) : null}

						{/* Pattern B error display */}
						<InlineError message={errorMessage} />
					</View>
				</ScrollView>
				{!shareText ? (
					<Footer>
						<CustomButton
							title={isSending ? `${t("send")}…` : t("send")}
							icon="paper-plane"
							disabled={isSending}
							backgroundColor={colors.success}
							forceDarkText={true}
							onPress={onSend}
						/>
					</Footer>
				) : null}
			</View>
		);
	}

	// Accept mode (Figma frame 32)
	const seedInvite = invite?.invite;
	const permissions = (seedInvite?.scopes ?? [])
		.map((scope: Scope) => scopeLabel(scope, t))
		.join(", ");
	return (
		<KeyboardAvoidingScreen>
			<ScrollView keyboardShouldPersistTaps="handled" style={styles.container} contentContainerStyle={{ paddingBottom: 24 }}>
				<View style={styles.section}>
					{expired ? (
						<ThemedText testID="invitation-expired-notice">{t("invitationAcceptExpired", { when: expiredAt })}</ThemedText>
					) : null}
					{seedInvite ? (
						<>
							{networkName ? (
								<View style={styles.detailRow}>
									<ThemedText type="defaultSemiBold">{t("network")}: </ThemedText>
									<ThemedText>{networkName}</ThemedText>
								</View>
							) : null}
							<View style={styles.detailRow}>
								<ThemedText type="defaultSemiBold">{t("name")}: </ThemedText>
								<ThemedText>{seedInvite.name}</ThemedText>
							</View>
							<View style={styles.detailRow}>
								<ThemedText type="defaultSemiBold">{t("title")}: </ThemedText>
								<ThemedText>{seedInvite.title}</ThemedText>
							</View>
							<View style={styles.detailRow}>
								<ThemedText type="defaultSemiBold">{t("permissions")}: </ThemedText>
								<ThemedText style={styles.permissionsText}>{permissions}</ThemedText>
							</View>

							{/* Figma frame 32 also drew Create User / user card / SIGN here. None of them did anything:
							    Accept below signs with this phone's own user and key (getOfficerAcceptProvisioning). */}
							{parsed?.ownerGrant && !grantPending ? (
								<ThemedText testID="officer-invite-voters-notice">{t("officerInviteVotersNotice")}</ThemedText>
							) : null}
						</>
					) : !parsed ? (
						<ThemedText>{t("invitationAcceptPasteHint")}</ThemedText>
					) : inviteLoadFailed || expired ? null : (
						<ThemedText>{t("loading")}</ThemedText>
					)}

					{/* D-06: paste field for the share text the sender copied. CustomTextInput's `title` is
					    the field's only label (a separate heading here rendered it twice). */}
					<InviteSharePasteField
						testIDPrefix="administrator-invitation-paste"
						title={t("invitationKey")}
						value={pastedInvite}
						onChangeText={setPastedInvite}
						placeholder={t("invitationAcceptPastePlaceholder")}
					/>
				</View>
			</ScrollView>
			{/* GAP-2: surface respondToInvite failures inline in accept mode */}
			<View testID="administrator-invitation-error" style={{ paddingHorizontal: globalStyles.container.padding }}>
				<InlineError message={grantPending ? t("officerInviteVotersPending") : errorMessage} />
			</View>
			{grantPending ? (
				<Footer row>
					<CustomButton
						testID="officer-invite-voters-retry"
						title={t("officerInviteVotersRetry")}
						size="thin"
						flex={true}
						disabled={answering !== undefined}
						onPress={retryGrant}
					/>
					<CustomButton
						testID="officer-invite-voters-later"
						title={t("officerInviteVotersLater")}
						size="thin"
						flex={true}
						disabled={answering !== undefined}
						onPress={finishAccept}
					/>
				</Footer>
			) : (
				<SignatureTaskFooter
					onAccept={onAccept}
					onReject={onDecline}
					acceptLabel={t("accept")}
					rejectLabel={t("reject")}
					busy={answering}
					disabled={!resolved || expired}
				/>
			)}
		</KeyboardAvoidingScreen>
	);
}

const localStyles = StyleSheet.create({
	detailRow: {
		flexDirection: "row",
		marginBottom: 8,
	},
	permissionsText: {
		flex: 1,
		flexWrap: "wrap",
	},
	scopesSection: {
		marginTop: 16,
	},
	scopesTitle: {
		marginBottom: 8,
	},
	scopeItem: {
		flexDirection: "row",
		marginBottom: 4,
	},
	bullet: {
		marginRight: 8,
	},
	scopeDescription: {
		flex: 1,
	},
});

const styles = { ...globalStyles, ...localStyles };
