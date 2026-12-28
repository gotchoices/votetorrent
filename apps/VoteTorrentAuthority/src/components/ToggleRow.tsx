import React from "react";
import { StyleSheet, Switch, View } from "react-native";
import { ExtendedTheme, useTheme } from "@react-navigation/native";
import { ThemedText } from "./ThemedText";
import { globalStyles } from "../theme/styles";

interface ToggleRowProps {
	label: string;
	value: boolean;
	onValueChange: (next: boolean) => void;
	testID?: string;
	accessibilityLabel?: string;
}

export function ToggleRow({ label, value, onValueChange, testID, accessibilityLabel }: ToggleRowProps) {
	const { colors } = useTheme() as ExtendedTheme;

	return (
		<View style={styles.row}>
			<ThemedText type="defaultSemiBold" style={styles.rowText}>{label}</ThemedText>
			<Switch
				value={value}
				testID={testID}
				accessibilityLabel={accessibilityLabel ?? label}
				onValueChange={onValueChange}
				trackColor={{ false: colors.border, true: colors.primary }}
				thumbColor={colors.card}
			/>
		</View>
	);
}

const localStyles = StyleSheet.create({
	row: {
		flexDirection: "row",
		justifyContent: "space-between",
		alignItems: "center",
		marginBottom: 12,
	},
	rowText: {
		flexShrink: 1,
	},
});

const styles = { ...globalStyles, ...localStyles };

export default ToggleRow;
