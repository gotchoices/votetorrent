import { ScrollView, StyleSheet, View } from "react-native";
import { globalStyles } from "../../theme/styles";
import { useTranslation } from "react-i18next";
import { ThemedText } from "../../components/ThemedText";
import { IUserEngine } from "@votetorrent/vote-core";
import { useNavigation, useRoute } from "@react-navigation/native";
import { ExtendedTheme } from "@react-navigation/native";
import { useTheme } from "@react-navigation/native";
import { User } from "@votetorrent/vote-core";
import { CustomButton } from "../../components/CustomButton";
import { Footer } from "../../components/Footer";
import FontAwesome6 from "react-native-vector-icons/FontAwesome6";
import { useState } from "react";
import type { NavigationProp, RootStackParamList } from "../../navigation/types";
import { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useSettings } from "../../providers/SettingsProvider";
import { addUserKey, generateDiscardedMobileKey } from "@votetorrent/workflows/authority";
import { createDeviceSigner } from "../../engines/device-signer";
import { useDeviceSigningErrorHandler } from "../../hooks/useDeviceSigningErrorHandler";
import { errorCopy } from "../../utils/errorCopy";

export function AddKeyScreen() {
	const { user, userEngine } = useRoute().params as { user: User; userEngine: IUserEngine };
	const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
	const [errorMessage, setErrorMessage] = useState("");
	const [isSubmitting, setIsSubmitting] = useState(false);
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const { showHelpIcons } = useSettings();
	const handleDeviceSigningError = useDeviceSigningErrorHandler();

	// External paired-device / hardware-key flow — not available yet
	const scanDevice = () => {
		// Requires a paired device — external device flow deferred
	};

	// External paired-device / hardware-key flow — not available yet
	const generateExternalKey = () => {
		// Requires a hardware key device — Yubico/hardware-key flow deferred
	};

	const handleGenerateAndAddKey = async () => {
		setErrorMessage("");
		setIsSubmitting(true);

		// D-04: the device user always has one key from getOrCreateDeviceUser.
		// first-key path only fires for a user created WITHOUT a key (e.g. in tests).
		const isFirstKey = user.activeKeys.length === 0;

		try {
			// The shared generateDiscardedMobileKey makes a real secp256k1 keypair from the CSPRNG
			// (T-20-09) and discards the private half (T-20-08); only the public key and its ten-year
			// expiration leave it.
			const key = generateDiscardedMobileKey(Date.now());

			// First-key path: no sign callback (schema's UserKey = null short-circuit).
			// Subsequent-key path: build signer from the existing active device key
			// so the engine can bind context.UserKey = existing pubkey + real signature
			// (UKEY-03 / D-14). createDeviceSigner owns the device private key — the
			// screen never reads getDevicePrivKeyHex directly (D-01).
			const signer = isFirstKey ? undefined : await createDeviceSigner(user.name);
			await addUserKey({ userEngine, key, sign: signer });
			navigation.goBack();
		} catch (err) {
			const outcome = handleDeviceSigningError(err);
			if (outcome.handled) return;
			setErrorMessage(outcome.message ?? errorCopy(err, t, "write"));
		} finally {
			setIsSubmitting(false);
		}
	};

	return (
		<View style={styles.content}>
			<ScrollView style={[styles.container, { backgroundColor: colors.background }]}>
				<View style={[styles.section, styles.detailContainer]}>
					<View style={styles.detail}>
						<ThemedText type="defaultSemiBold">{t("id")}:</ThemedText>
						<ThemedText>{user.id}</ThemedText>
					</View>
					<View style={styles.detail}>
						<ThemedText type="defaultSemiBold">{t("name")}:</ThemedText>
						<ThemedText>{user.name}</ThemedText>
					</View>
					<View style={styles.detail}>
						<ThemedText type="defaultSemiBold">{t("imageUrl")}:</ThemedText>
						<ThemedText style={styles.imageUrl} numberOfLines={1} ellipsizeMode="tail">
							{(user as any).image?.url}
						</ThemedText>
					</View>
				</View>
				<View>
					<View style={styles.section}>
						<ThemedText type="title">{t("scanQrCode")}</ThemedText>
						<ThemedText type="default">{t("addAnotherDeviceQrCode")}</ThemedText>
						<CustomButton
							title={t("scanDevice")}
							icon="qrcode"
							disabled={true}
							onPress={() => scanDevice()}
						/>
						<ThemedText type="small" style={{ color: colors.textSecondary }}>
							{t("scanDeviceNotAvailable")}
						</ThemedText>
					</View>
					<View style={styles.section}>
						<View style={styles.titleRow}>
							<ThemedText type="title">{t("addYubicoDongleKey")}</ThemedText>
							{showHelpIcons && <FontAwesome6 name="circle-info" size={24} color={colors.text} />}
						</View>
						<ThemedText type="link">{t("detailedInstructions")}</ThemedText>
						<ThemedText type="default">{t("addYubicoInstructions")}</ThemedText>
						<CustomButton
							title={t("generateExternalKey")}
							icon="hard-drive"
							disabled={true}
							onPress={() => generateExternalKey()}
						/>
						<ThemedText type="small" style={{ color: colors.textSecondary }}>
							{t("generateExternalKeyNotAvailable")}
						</ThemedText>
					</View>
				</View>
				{errorMessage ? (
					<View style={styles.section}>
						<ThemedText type="small" style={{ color: colors.error }}>
							{errorMessage}
						</ThemedText>
					</View>
				) : null}
			</ScrollView>
			<Footer>
				<CustomButton
					title={isSubmitting ? `${t("addKey")}…` : t("addKey")}
					icon="save"
					backgroundColor={colors.success}
					disabled={isSubmitting}
					onPress={() => {
						handleGenerateAndAddKey();
					}}
				/>
			</Footer>
		</View>
	);
}

const localStyles = StyleSheet.create({
	detail: {
		flexDirection: "row",
		gap: 4,
	},
	imageUrl: {
		flex: 1,
	},
	detailContainer: {
		width: "100%",
	},
	titleRow: {
		flexDirection: "row",
		justifyContent: "space-between",
	},
});

const styles = { ...globalStyles, ...localStyles };

export default AddKeyScreen;
