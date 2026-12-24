import React from "react";
import { StyleSheet, View } from "react-native";
import { useTranslation } from "react-i18next";
import type { BallotSignatureTask, Question } from "@votetorrent/vote-core";
import { ThemedText } from "../../../components/ThemedText";
import { SignatureTaskBody, type SignatureTaskRow, type SignatureTaskSection } from "./SignatureTaskBody";

/**
 * BallotSignatureTaskDetails — what the officer confirms with one signature: the whole proposed
 * ballot. One signature covers the ballot header and every question and option row (signTask's
 * batched signer), so the page shows all of it before Sign: the description and districts, then
 * each question with its code, type, instructions, selection limits or score range, whether an
 * answer is required, and every option with its code and details. Read-only.
 */
export function BallotSignatureTaskDetails({ task }: { task: BallotSignatureTask }) {
	const { t } = useTranslation();
	const ballot = task.ballot.proposed;
	const questions = ballot.questions ?? [];
	const districts = ballot.districts ?? [];

	const sections: SignatureTaskSection[] = [
		{
			title: t("proposal"),
			rows: [
				{ label: t("network"), value: task.network.name },
				{ label: t("description"), value: ballot.description },
				{ label: t("districtsGroups"), value: districts.length > 0 ? districts.join(", ") : t("ballotTaskNoDistricts") },
			],
		},
		...questions.map((question, index) => ({
			title: t("ballotTaskQuestionHeading", { n: index + 1, title: question.title }),
			rows: questionRows(question, index, t),
		})),
	];

	return <SignatureTaskBody sections={sections} />;
}

type T = ReturnType<typeof useTranslation>["t"];

function questionRows(question: Question, index: number, t: T): SignatureTaskRow[] {
	const type = question.type ?? "select";
	const rows: SignatureTaskRow[] = [
		{ label: t("code"), value: question.code },
		{ label: t("type"), value: t(type) },
	];
	if (question.instructions && question.instructions.trim() !== "") {
		rows.push({ label: t("instructions"), value: question.instructions });
	}
	if (type === "select" || type === "rank") {
		const range = question.optionRange ?? { min: 1, max: 1 };
		rows.push({ label: t("selectionLimits"), value: t("ballotTaskSelectionRange", { min: range.min, max: range.max }) });
	}
	if (type === "score" && question.scoreRange) {
		const s = question.scoreRange;
		rows.push({ label: t("ballotTaskScoreRange"), value: t("ballotTaskScoreValues", { min: s.min, max: s.max, step: s.step }) });
	}
	rows.push({
		label: t("ballotTaskAnswer"),
		value: question.required === false ? t("ballotTaskAnswerOptional") : t("ballotTaskAnswerRequired"),
	});
	const options = question.options ?? [];
	if (options.length > 0) {
		rows.push({
			label: t("ballotTaskOptions"),
			slot: (
				<View style={localStyles.options} testID={`ballot-task-options-${index}`}>
					{options.map((option, o) => (
						<View key={`${option.code}-${o}`} testID={`ballot-task-option-${index}-${o}`}>
							<ThemedText>{`${o + 1}. ${option.title} (${option.code})`}</ThemedText>
							{option.details ? <ThemedText type="small">{option.details}</ThemedText> : null}
						</View>
					))}
				</View>
			),
		});
	}
	return rows;
}

const localStyles = StyleSheet.create({
	options: {
		width: "100%",
		gap: 6,
		marginTop: 2,
	},
});
