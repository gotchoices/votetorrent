/**
 * JoinTimeoutSetting: Network details' choice of how long a phone keeps trying to join this network
 * before it gives up. The pick is saved on this phone per network (engines/join-timeout-setting.ts)
 * and every join code this phone mints afterwards carries it, so each device joining from that code
 * uses the same limit. Codes already shared keep the time they were minted with.
 */
import React, { useEffect, useRef, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { ExtendedTheme, useTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import { ThemedText } from "../../../components/ThemedText";
import { InlineError } from "../../../components/InlineError";
import {
	JOIN_TIMEOUT_CHOICES_MS,
	effectiveJoinTimeoutMs,
	readJoinTimeoutMs,
	saveJoinTimeoutMs,
} from "../../../engines/join-timeout-setting";

export function JoinTimeoutSetting({ networkHash }: { networkHash: string }) {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const [selected, setSelected] = useState<number | null>(null);
	const [saveError, setSaveError] = useState("");
	const mounted = useRef(true);

	useEffect(() => {
		mounted.current = true;
		void readJoinTimeoutMs(networkHash).then((stored) => {
			if (mounted.current) setSelected(effectiveJoinTimeoutMs(stored));
		});
		return () => {
			mounted.current = false;
		};
	}, [networkHash]);

	const choose = async (ms: number) => {
		const previous = selected;
		setSelected(ms);
		setSaveError("");
		try {
			await saveJoinTimeoutMs(networkHash, ms);
		} catch {
			if (!mounted.current) return;
			setSelected(previous);
			setSaveError(t("joinTimeoutSaveFailed"));
		}
	};

	return (
		<View testID="join-timeout-setting" style={styles.wrap}>
			<ThemedText type="defaultSemiBold">{t("joinTimeoutTitle")}</ThemedText>
			<ThemedText type="small" style={{ color: colors.textSecondary }}>
				{t("joinTimeoutHelp")}
			</ThemedText>
			<View style={styles.row} accessibilityRole="radiogroup">
				{JOIN_TIMEOUT_CHOICES_MS.map((ms) => {
					const isSelected = selected === ms;
					return (
						<Pressable
							key={ms}
							testID={`join-timeout-${ms / 60_000}`}
							accessibilityRole="radio"
							accessibilityState={{ selected: isSelected, checked: isSelected, disabled: selected === null }}
							disabled={selected === null}
							onPress={() => void choose(ms)}
							android_ripple={{ color: colors.accent }}
							style={({ pressed }) => [
								styles.choice,
								{
									borderColor: colors.accent,
									backgroundColor: isSelected ? colors.accent : "transparent",
								},
								pressed && styles.pressed,
							]}
						>
							<ThemedText type="small" style={isSelected ? styles.selectedLabel : undefined}>
								{t("joinTimeoutMinutes", { count: ms / 60_000 })}
							</ThemedText>
						</Pressable>
					);
				})}
			</View>
			<InlineError message={saveError} />
		</View>
	);
}

const styles = StyleSheet.create({
	wrap: { gap: 6 },
	row: { flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 },
	choice: {
		minHeight: 44,
		minWidth: 64,
		paddingHorizontal: 14,
		borderRadius: 22,
		borderWidth: 1,
		alignItems: "center",
		justifyContent: "center",
	},
	pressed: { opacity: 0.7 },
	selectedLabel: { fontWeight: "700" },
});

export default JoinTimeoutSetting;
