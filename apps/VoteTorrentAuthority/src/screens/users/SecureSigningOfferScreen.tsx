import React, { useEffect, useRef } from "react";
import { ScrollView, StyleSheet, View } from "react-native";
import { ExtendedTheme, useNavigation, useTheme } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTranslation } from "react-i18next";
import FontAwesome6 from "react-native-vector-icons/FontAwesome6";
import type { RootStackParamList } from "../../navigation/types";
import { ThemedText } from "../../components/ThemedText";
import { CustomButton } from "../../components/CustomButton";
import { globalStyles } from "../../theme/styles";
import { useSecureSigningOfferActions } from "../../hooks/useSecureSigningOffer";
import { recordSecureSigningOfferDismissed } from "../../engines/secure-signing-offer";

/**
 * SecureSigningOfferScreen — offered once, on the first launch of a fresh install
 * (hooks/useSecureSigningOffer.ts opens it; engines/secure-signing-offer.ts decides when).
 *
 * Says why secure signing matters before the officer meets it mid-flow, then either starts the
 * EXISTING first-run setup (ProvisionSigningKeyScreen, which also explains a phone with no
 * fingerprint or face enrolled) or steps aside. Rendering it resolves no signer and touches no
 * native module.
 */
export default function SecureSigningOfferScreen() {
	const insets = useSafeAreaInsets();
	const { colors } = useTheme() as ExtendedTheme;
	const { t } = useTranslation();
	const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
	const { setUp, notNow } = useSecureSigningOfferActions();
	// Set once a button is pressed: a second tap does nothing, and the leave listener below never
	// records over the choice.
	const answeredRef = useRef(false);

	// Leaving with the system Back button counts as Not now: the officer saw it and moved on.
	useEffect(
		() =>
			navigation.addListener("beforeRemove", () => {
				if (answeredRef.current) return;
				answeredRef.current = true;
				recordSecureSigningOfferDismissed("closed");
			}),
		[navigation],
	);

	return (
		<ScrollView
			testID="secure-signing-offer-screen"
			style={[styles.container, { backgroundColor: colors.background }]}
			contentContainerStyle={{ paddingTop: insets.top + 24, paddingBottom: insets.bottom + 24 }}
		>
			<View style={localStyles.iconRow}>
				<FontAwesome6 name="fingerprint" size={40} color={colors.text} />
			</View>
			<ThemedText type="defaultSemiBold" style={[localStyles.heading, { color: colors.text }]}>
				{t("secureSigningOfferHeading")}
			</ThemedText>
			<ThemedText type="small" style={[localStyles.body, { color: colors.text }]}>
				{t("secureSigningOfferWhy")}
			</ThemedText>
			<ThemedText type="small" style={[localStyles.body, { color: colors.text }]}>
				{t("secureSigningOfferBenefit")}
			</ThemedText>
			<View
				testID="secure-signing-offer-biometrics-note"
				style={[localStyles.note, { borderColor: colors.border, backgroundColor: colors.card }]}
			>
				<FontAwesome6 name="circle-info" size={16} color={colors.textSecondary} />
				<ThemedText type="small" style={[localStyles.noteText, { color: colors.textSecondary }]}>
					{t("secureSigningOfferNeedsBiometrics")}
				</ThemedText>
			</View>
			<CustomButton
				testID="secure-signing-offer-set-up-button"
				title={t("secureSigningOfferSetUpButton")}
				backgroundColor={colors.accent}
				onPress={() => {
					if (answeredRef.current) return;
					answeredRef.current = true;
					setUp();
				}}
			/>
			<CustomButton
				testID="secure-signing-offer-not-now-button"
				title={t("secureSigningOfferNotNowButton")}
				backgroundColor={colors.card}
				size="thin"
				onPress={() => {
					if (answeredRef.current) return;
					answeredRef.current = true;
					notNow();
				}}
			/>
			<ThemedText type="small" style={[localStyles.hint, { color: colors.textSecondary }]}>
				{t("secureSigningOfferLaterHint")}
			</ThemedText>
		</ScrollView>
	);
}

const localStyles = StyleSheet.create({
	iconRow: {
		alignItems: "center",
		marginBottom: 16,
	},
	heading: {
		fontSize: 22,
		lineHeight: 28,
		fontWeight: "700",
		textAlign: "center",
		marginBottom: 8,
	},
	body: {
		marginTop: 8,
		lineHeight: 20,
	},
	note: {
		flexDirection: "row",
		alignItems: "flex-start",
		gap: 10,
		borderWidth: 1,
		borderRadius: 8,
		padding: 12,
		marginTop: 20,
		marginBottom: 20,
	},
	noteText: {
		flex: 1,
		lineHeight: 20,
	},
	hint: {
		marginTop: 8,
		lineHeight: 20,
		textAlign: "center",
	},
});

const styles = { ...globalStyles, ...localStyles };
