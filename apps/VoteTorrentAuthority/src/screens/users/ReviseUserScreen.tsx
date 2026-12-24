import React, { useState } from "react";
import { View, StyleSheet, Image, ScrollView } from "react-native";
import { useTheme, ExtendedTheme, useRoute, useNavigation } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import { CustomTextInput } from "../../components/CustomTextInput";
import { CustomButton } from "../../components/CustomButton";
import { Footer } from "../../components/Footer";
import { globalStyles } from "../../theme/styles";
import type { User, IUserEngine, ImageRef, Signature } from "@votetorrent/vote-core";
import { ThemedText } from "../../components/ThemedText";
import type { RootStackParamList } from "../../navigation/types";
import { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { createDeviceSigner } from "../../engines/device-signer";
import { reviseUser, reviseUserDigest } from "@votetorrent/workflows/authority";
import { useDeviceSigningErrorHandler } from "../../hooks/useDeviceSigningErrorHandler";
import { KeyboardAvoidingScreen } from "../../components/KeyboardAvoidingScreen";
import { errorCopy } from "../../utils/errorCopy";

export function ReviseUserScreen() {
	const { user, userEngine } = useRoute().params as {
		user: User;
		userEngine: IUserEngine;
	};
	const { colors } = useTheme() as ExtendedTheme;
	const { t } = useTranslation();
	const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();

	const [userState, setUserState] = useState<User>(user);
	const [realSignature, setRealSignature] = useState<Signature | null>(null);
	const [edited, setEdited] = useState(false);
	const [errorMessage, setErrorMessage] = useState<string>("");
	const [isSigning, setIsSigning] = useState(false);
	const handleDeviceSigningError = useDeviceSigningErrorHandler();

	const handleSave = async () => {
		setErrorMessage("");
		try {
			if (!realSignature) {
				setErrorMessage("Signature is required — please sign before saving.");
				return;
			}
			// The signature is the Sign step's, over the ENGINE's revise digest (D-03) for this info;
			// the shared reviseUser appends the revise event with it. The stored image is carried
			// forward: a missing imageRef writes a null ImageRef over it.
			await reviseUser({
				userEngine,
				name: userState.name,
				imageRef: userState.imageRef as ImageRef,
				signature: realSignature,
				nowMs: Date.now(),
			});
			navigation.popTo("UserDetails", { user: userState, userEngine });
		} catch (error) {
			setErrorMessage(errorCopy(error, t, "write"));
		}
	};

	// `imageRef` is the field vote-core's User declares and the engine stores (was `image`, read by
	// nothing: an entered URL was dropped and a stored one never showed).
	const handleImageUrlChange = (text: string) => {
		setUserState({ ...userState, imageRef: { url: text } });
		setEdited(true);
	};

	const handleNameChange = (text: string) => {
		setUserState({ ...userState, name: text });
		setEdited(true);
	};

	const handleSign = async () => {
		setErrorMessage("");
		setIsSigning(true);
		try {
			// D-01: createDeviceSigner closes over the private key app-side —
			// only the resulting Signature crosses into vote-engine.
			// D-03: the callback signs EXACTLY the bytes handed to it; we sign
			// a representative revise payload so the signature is tied to this revision.
			// WR-10: secp256k1.sign called with v2 defaults (prehash:true) inside the signer.
			// The Sign step signs the ENGINE's revise digest for the info on screen (D-03), never a
			// string this screen builds; Save signs it again at write time over the info it writes.
			const signer = await createDeviceSigner(userState.name);
			const digest = await reviseUserDigest(userEngine, userState.name, userState.imageRef as ImageRef);
			const sig = await signer(digest);
			setRealSignature(sig);
		} catch (error) {
			const outcome = handleDeviceSigningError(error);
			if (outcome.handled) return;
			setErrorMessage(outcome.message ?? errorCopy(error, t, "write"));
		} finally {
			setIsSigning(false);
		}
	};

	return (
		<KeyboardAvoidingScreen>
			<ScrollView keyboardShouldPersistTaps="handled" style={[styles.container, { backgroundColor: colors.background }]}>
				<View style={[styles.section, styles.detailContainer]}>
					<ThemedText type="defaultSemiBold">{t("id")}:</ThemedText>
					<ThemedText>{userState.id}</ThemedText>
				</View>
				<View style={styles.section}>
					<CustomTextInput
						title={t("name")}
						value={userState.name}
						onChangeText={handleNameChange}
						placeholder={t("enterName")}
					/>
					<CustomTextInput
						title={t("imageUrl")}
						value={userState.imageRef?.url}
						onChangeText={handleImageUrlChange}
						isImageUrlField={true}
						makePermanentPressed={() => {}}
						placeholder={t("enterImageUrl")}
						keyboardType="url"
						autoCapitalize="none"
					/>
					{userState.imageRef?.url && (
						<Image
							source={{ uri: userState.imageRef.url }}
							style={styles.image}
							resizeMode="contain"
						/>
					)}
				</View>
				<View style={styles.section}>
					<CustomButton
						title={isSigning ? `${t("sign")}…` : t("sign")}
						backgroundColor={colors.important}
						icon="signature"
						disabled={!edited || isSigning}
						forceDarkText={true}
						onPress={() => {
							handleSign();
						}}
					/>
					{realSignature && (
						<View style={styles.detailContainer}>
							<ThemedText type="defaultSemiBold">{t("signature")}:</ThemedText>
							<ThemedText numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1 }}>
								{realSignature.signature}
							</ThemedText>
						</View>
					)}
				</View>
				{errorMessage ? (
					<ThemedText type="small" style={{ color: colors.error }}>
						{errorMessage}
					</ThemedText>
				) : null}
			</ScrollView>
			<Footer>
				<CustomButton
					title={t("save")}
					onPress={handleSave}
					forceDarkText={false}
					icon={"save"}
					disabled={!realSignature}
					backgroundColor={colors.success}
				/>
			</Footer>
		</KeyboardAvoidingScreen>
	);
}

const localStyles = StyleSheet.create({
	image: {
		height: 200,
		marginTop: 10,
	},
	detailContainer: {
		flexDirection: "row",
		gap: 4,
	},
});

const styles = { ...globalStyles, ...localStyles };

export default ReviseUserScreen;
