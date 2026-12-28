import React from "react";
import { View, StyleSheet } from "react-native";
import { ThemedText } from "../../../components/ThemedText";
import { useTranslation } from "react-i18next";
import { ElectionEvent } from "@votetorrent/vote-core";
import { formatLocalDateTime } from "../../../utils/displayUtils";

interface ElectionTimelineListProps {
	timeline: Record<ElectionEvent, number>;
}

const EVENT_ORDER: ElectionEvent[] = [
	ElectionEvent.registrationEnds,
	ElectionEvent.ballotsFinal,
	ElectionEvent.votingStarts,
	ElectionEvent.accruingVotes,
	ElectionEvent.hashingVotes,
	ElectionEvent.releasingKeys,
	ElectionEvent.tallyingStarts,
	ElectionEvent.validation,
	ElectionEvent.certificationStarts,
	ElectionEvent.closed,
];

/**
 * Bold-label text list timeline — Phase 9 Decision 2 (Binding).
 *
 * Replaces the vertical-dot Timeline component on the Election Detail screen
 * per 09-PARITY-GAPS-R3 Decision 2. Renders one row per event in a fixed
 * display order: registrationEnds → ballotsFinal → votingStarts →
 * accruingVotes → hashingVotes → releasingKeys → tallyingStarts →
 * validation → certificationStarts → closed. Rows whose timestamp is
 * falsy/zero are skipped. No dots, no lines between rows — plain
 * bold-label + local date and time (stages can be minutes apart on one day).
 */
export function ElectionTimelineList({ timeline }: ElectionTimelineListProps) {
	const { t } = useTranslation();

	return (
		<View style={styles.listContainer}>
			{EVENT_ORDER.map((event) => {
				const ts = timeline[event];
				if (!ts) return null;
				return (
					<View key={event} style={styles.row}>
						<ThemedText style={styles.label}>{t(event)}</ThemedText>
						<ThemedText type="value" style={styles.when}>{formatLocalDateTime(ts)}</ThemedText>
					</View>
				);
			})}
		</View>
	);
}

const styles = StyleSheet.create({
	listContainer: {
		paddingVertical: 4,
	},
	// Two columns, so every date starts at the same place and the list scans down.
	row: {
		flexDirection: "row",
		marginVertical: 2,
		gap: 8,
	},
	label: {
		width: "42%",
	},
	when: {
		flex: 1,
	},
});
