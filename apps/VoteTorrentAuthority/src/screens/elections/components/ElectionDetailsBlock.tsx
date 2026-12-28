import { ElectionDetails, ElectionType } from "@votetorrent/vote-core";
import { StyleSheet, View } from "react-native";
import { ThemedText } from "../../../components/ThemedText";
import { globalStyles } from "../../../theme/styles";
import { formatDate } from "../../../utils/displayUtils";
import { useTranslation } from "react-i18next";

interface ElectionDetailsBlockProps {
	electionDetails: ElectionDetails;
	/** The authority's display name when the caller knows it (the election list row does); the
	 *  header falls back to the raw authority id only when it is absent. */
	authorityName?: string;
}

/**
 * Immutable-core-only election header block.
 *
 * Phase 9 plan 09-14 (Checker fix B3): pared down to the immutable core:
 *   title + Authority + Type + Date-time + Core Signature.
 * The revision/tags/keyholder-policy/revision-signature rows have been
 * removed from here — they live in ElectionDetailsScreen's current-revision
 * section to avoid duplication.
 */
export function ElectionDetailsBlock({ electionDetails, authorityName }: ElectionDetailsBlockProps) {
	const { t } = useTranslation();
	const { election } = electionDetails;

	const typeLabel =
		election.type === ElectionType.official
			? t("official")
			: election.type === ElectionType.adhoc
			? t("adhoc")
			: String(election.type);

	const coreSignature = (election as any).signature?.signature as string | undefined;

	return (
		<View>
			<View style={styles.titleRow}>
				<ThemedText type="pageTitle">{election.title}</ThemedText>
			</View>

			<View style={styles.detailContainer}>
				<View style={styles.detail}>
					<ThemedText>{t("authority")}: </ThemedText>
					<ThemedText type="value" testID="election-details-authority" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1 }}>
						{authorityName || election.authorityId}
					</ThemedText>
				</View>
				<View style={styles.detail}>
					<ThemedText>{t("type")}: </ThemedText>
					<ThemedText type="value">{typeLabel}</ThemedText>
				</View>
				<View style={styles.detail}>
					<ThemedText>{t("dateTime")}: </ThemedText>
					<ThemedText type="value">{formatDate(election.date)}</ThemedText>
				</View>
				{coreSignature ? (
					<View style={styles.detail}>
						<ThemedText>{t("coreSignature")}: </ThemedText>
						<ThemedText type="value" numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1 }}>{coreSignature}</ThemedText>
					</View>
				) : null}
			</View>
		</View>
	);
}

const localStyles = StyleSheet.create({
	// The name and its details are one group: 8 between them, the section's 24 after.
	titleRow: {
		marginBottom: 8,
	},
	detailContainer: {
		width: "100%",
	},
	detail: {
		flexDirection: "row",
	},
});

const styles = { ...globalStyles, ...localStyles };
