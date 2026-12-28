/**
 * IntakeOffNotice — tells an officer who can approve registrations that Encrypted Intake is still
 * off for them, and links to the screen that turns it on. Voters' registration details are
 * encrypted to an officer's intake key, so with no key no voter can register, and nothing else on
 * the Registration Requests screen says why the list stays empty.
 *
 * Reads the state on focus (a passive read: no fingerprint prompt). Renders nothing while loading,
 * when intake is on, when the state cannot be read, or for someone who cannot act on requests.
 */
import React, { useCallback, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useFocusEffect, useTheme } from "@react-navigation/native";
import type { ExtendedTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import FontAwesome6 from "react-native-vector-icons/FontAwesome6";
import { ThemedText } from "../../../components/ThemedText";
import { ChipButton } from "../../../components/ChipButton";
import { globalStyles } from "../../../theme/styles";
import { useApp } from "../../../providers/AppProvider";

export function IntakeOffNotice({ authorityId, canWrite, onOpen }: { authorityId: string; canWrite: boolean; onOpen: () => void }) {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const app = useApp();
	// Through a ref: a provider may hand out new functions on every render.
	const appRef = useRef(app);
	appRef.current = app;
	const [off, setOff] = useState(false);

	useFocusEffect(
		useCallback(() => {
			let live = true;
			(async () => {
				try {
					// Loaded when first needed: the module initialises the native key vault.
					// eslint-disable-next-line @typescript-eslint/no-var-requires
					const { readOfficerIntakeKeyState } = require("../officer-intake-key") as typeof import("../officer-intake-key");
					const { getEngine, resolveDeviceSigner } = appRef.current;
					const state = await readOfficerIntakeKeyState({ getEngine, createSigner: resolveDeviceSigner }, authorityId);
					if (live) setOff(state === "not-enabled");
				} catch {
					if (live) setOff(false);
				}
			})();
			return () => {
				live = false;
			};
		}, [authorityId])
	);

	if (!off || !canWrite) return null;
	return (
		<View style={globalStyles.section}>
			<View testID="registration-intake-off-notice" style={[styles.notice, { borderColor: colors.border }]} accessibilityLiveRegion="polite">
				<View style={styles.row}>
					<FontAwesome6 name="triangle-exclamation" size={14} color={colors.text} />
					<ThemedText type="small" style={styles.text}>
						{t("intakeOffNotice")}
					</ThemedText>
				</View>
				<View testID="registration-intake-off-open" style={styles.action}>
					<ChipButton label={t("intakeOffNoticeOpen")} onPress={onOpen} />
				</View>
			</View>
		</View>
	);
}

const styles = StyleSheet.create({
	notice: { borderWidth: 1, borderRadius: 8, padding: 12 },
	row: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
	text: { flex: 1 },
	action: { marginTop: 8, alignItems: "flex-start" },
});
