/**
 * CertificationSection — election.md "Certification": each authority publishes a positive or
 * negative certification of the election's outcome, signed by its administrators.
 *
 * Lists the certifications (certified, or waiting for co-signers). An officer holding 'mel' at the
 * election's authority, with no certification of its own yet, certifies here: outcome, an optional
 * statement, one fingerprint prompt. Before the timeline's Certification Starts it says when
 * certification opens; refusals (no published tally, already certified, pending) are shown in
 * words. Above a 'mel' threshold of 1 the other officers co-sign from Tasks.
 */
import React, { useCallback, useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useTheme } from "@react-navigation/native";
import type { ExtendedTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import type { CertificationOutcome, ElectionCertificationView, IElectionEngine } from "@votetorrent/vote-core";
import { certificationOf, certificationOpen, certifyElection, CERTIFICATION_STATEMENT_MAX, type CertifyRefusalCode } from "@votetorrent/workflows/authority";
import { ThemedText } from "../../../components/ThemedText";
import { ChipButton } from "../../../components/ChipButton";
import { CustomTextInput } from "../../../components/CustomTextInput";
import { InlineError } from "../../../components/InlineError";
import { globalStyles } from "../../../theme/styles";
import type { SignCallback } from "@votetorrent/workflows";

/** The device signer, loaded when first needed (its module initialises native signing and i18n). */
function createDeviceSigner(displayName: string): Promise<SignCallback> {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	return (require("../../../engines/device-signer") as typeof import("../../../engines/device-signer")).createDeviceSigner(displayName) as Promise<SignCallback>;
}
import { useDeviceSigningErrorHandler } from "../../../hooks/useDeviceSigningErrorHandler";
import { useStrandChanges } from "../../../hooks/useStrandChanges";
import type { CurrentOfficerScopesResult } from "../../../hooks/useCurrentOfficerScopes";

/**
 * The officer-scope hook, resolved once at load. Its module pulls in the app providers; where they
 * cannot load (a screen test that renders Election details without them) the section offers no
 * form, exactly as for an officer without 'mel'.
 */
const useOfficerScopes: (authorityId: string) => Pick<CurrentOfficerScopesResult, "scopes"> = (() => {
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		return (require("../../../hooks/useCurrentOfficerScopes") as typeof import("../../../hooks/useCurrentOfficerScopes")).useCurrentOfficerScopes;
	} catch {
		return () => ({ scopes: undefined });
	}
})();

const REFUSAL_KEY: Record<CertifyRefusalCode, string> = {
	"not-supported": "certificationRefusedNotSupported",
	"before-certification": "certificationRefusedNotOpen",
	"invalid-outcome": "certificationFailed",
	"statement-too-long": "certificationRefusedStatementTooLong",
	"no-tally": "certificationRefusedNoTally",
	"already-certified": "certificationRefusedAlreadyCertified",
	"certification-pending": "certificationRefusedPending",
};

export interface CertificationSectionProps {
	electionEngine: IElectionEngine;
	authorityId: string;
	authorityName?: string;
	/** The election's Certification Starts instant, from its current timeline. */
	certificationStartsMs: number | undefined;
	/** Test seam. */
	now?: () => number;
}

export function CertificationSection({ electionEngine, authorityId, authorityName, certificationStartsMs, now = Date.now }: CertificationSectionProps) {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const handleDeviceSigningError = useDeviceSigningErrorHandler();
	const { scopes } = useOfficerScopes(authorityId);
	const [certifications, setCertifications] = useState<ElectionCertificationView[] | undefined>(undefined);
	const [outcome, setOutcome] = useState<CertificationOutcome>("positive");
	const [statement, setStatement] = useState("");
	// 'saving': signing and writing the certification; 'reading': it was written and the list is being read back.
	// On the 2026-12-10 run this took ~1 m 50 s after Face ID with only a trailing "…" on the button to show it.
	const [stage, setStage] = useState<"idle" | "saving" | "reading">("idle");
	const busy = stage !== "idle";
	const [errorMessage, setErrorMessage] = useState("");

	const load = useCallback(async () => {
		try {
			setCertifications(typeof electionEngine.getCertifications === "function" ? await electionEngine.getCertifications() : []);
		} catch {
			setCertifications([]);
		}
	}, [electionEngine]);

	// A plain effect, not a focus effect: Election details owns the screen's focus re-reads, and this
	// section re-reads after each certification it makes.
	useEffect(() => {
		void load();
	}, [load]);

	// Another authority's certification, or a co-signature on a proposal, appears while the section is shown.
	useStrandChanges(["App.ElectionCertification", "App.ElectionCertificationProposal"], () => void load(), "authority-certifications");

	if (typeof electionEngine.getCertifications !== "function" || certifications === undefined) return null;

	const own = certificationOf(certifications, authorityId);
	const canCertify = scopes?.includes("mel") === true && own === undefined;
	const open = certificationOpen(certificationStartsMs, now());

	const onCertify = async () => {
		setStage("saving");
		setErrorMessage("");
		try {
			const result = await certifyElection({
				electionEngine,
				authorityId,
				outcome,
				statement,
				certificationStartsMs,
				now: now(),
				createSigner: () => createDeviceSigner("Device User"),
			});
			if (!result.ok) setErrorMessage(t(REFUSAL_KEY[result.refusal]));
			else {
				setStatement("");
				setStage("reading");
			}
			await load();
		} catch (err) {
			const handled = handleDeviceSigningError(err);
			if (!handled.handled) setErrorMessage(handled.message ?? t("certificationFailed"));
		} finally {
			setStage("idle");
		}
	};

	const outcomeLabel = (o: CertificationOutcome) => t(o === "positive" ? "certificationPositive" : "certificationNegative");

	return (
		<View testID="election-certification" style={globalStyles.section}>
			<ThemedText type="title">{t("certificationTitle")}</ThemedText>
			{certifications.length === 0 && (
				<ThemedText type="small" style={{ color: colors.textSecondary }}>
					{t("certificationNone")}
				</ThemedText>
			)}
			{certifications.map((c) => (
				<View key={c.authorityId} testID={`election-certification-${c.authorityId}`} style={[globalStyles.cardSurface, { backgroundColor: colors.card }]}>
					<ThemedText type="defaultSemiBold">
						{c.authorityId === authorityId && authorityName ? authorityName : c.authorityId.slice(-8)}: {outcomeLabel(c.outcome)}
					</ThemedText>
					<ThemedText type="small" style={{ color: colors.textSecondary }}>
						{c.status === "certified" ? t("certificationCertifiedAt", { at: new Date(c.certifiedAt).toLocaleString() }) : t("certificationPending")}
					</ThemedText>
					{c.statement ? <ThemedText type="default">{c.statement}</ThemedText> : null}
				</View>
			))}

			{canCertify && !open && certificationStartsMs !== undefined && (
				<ThemedText testID="election-certification-not-open" type="small" style={{ color: colors.textSecondary }}>
					{t("certificationOpensAt", { at: new Date(certificationStartsMs).toLocaleString() })}
				</ThemedText>
			)}

			{canCertify && open && (
				<View testID="election-certification-form">
					<ThemedText type="small" style={{ color: colors.textSecondary }}>
						{t("certificationHelp")}
					</ThemedText>
					<View style={styles.row}>
						{(["positive", "negative"] as const).map((o) => (
							<View key={o} testID={`election-certification-outcome-${o}`} style={outcome === o ? styles.selected : undefined}>
								<ChipButton label={(outcome === o ? "✓ " : "") + outcomeLabel(o)} onPress={() => setOutcome(o)} />
							</View>
						))}
					</View>
					<CustomTextInput
						testID="election-certification-statement"
						title={t("certificationStatement")}
						placeholder={t("certificationStatementPlaceholder")}
						value={statement}
						onChangeText={(v) => setStatement(v.slice(0, CERTIFICATION_STATEMENT_MAX))}
						multiline
					/>
					<View testID="election-certification-submit">
						<ChipButton
							fullWidth
							tone="primary"
							label={busy ? t("certificationCertifying") : t("certificationCertify")}
							disabled={busy}
							onPress={busy ? undefined : () => void onCertify()}
						/>
					</View>
					{busy ? (
						<ThemedText
							testID="election-certification-status"
							type="small"
							accessibilityLiveRegion="polite"
							style={{ color: stage === "reading" ? colors.success : colors.textSecondary }}
						>
							{t(stage === "reading" ? "certificationSavedReading" : "certificationSavingStatus")}
						</ThemedText>
					) : null}
				</View>
			)}
			<InlineError message={errorMessage} />
		</View>
	);
}

const styles = StyleSheet.create({
	row: { flexDirection: "row", gap: 8, marginVertical: 8 },
	selected: { opacity: 1 },
});
