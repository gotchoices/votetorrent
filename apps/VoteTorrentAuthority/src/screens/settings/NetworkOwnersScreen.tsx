import React, { useCallback, useEffect, useState } from "react";
import { ScrollView, Share, StyleSheet, View } from "react-native";
import { ExtendedTheme, useTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import {
	addCadreOwner,
	readOwners,
	removalBlock,
	removeCadreOwner,
	type CadreOwnerView,
	type CadreOwnersNode,
	type CadreOwnersView,
} from "@votetorrent/workflows/authority";
import { ThemedText } from "../../components/ThemedText";
import { CustomButton } from "../../components/CustomButton";
import { CustomTextInput } from "../../components/CustomTextInput";
import { InlineError } from "../../components/InlineError";
import { globalStyles } from "../../theme/styles";
import { copyToClipboard } from "../../utils/copyToClipboard";
import { useCadreNode } from "../../providers/CadreNodeProvider";

/**
 * NetworkOwnersScreen — Settings > Network owners (tester item 7, 2026-11-28).
 *
 * Only an owner phone can invite voters and admit new phones, and a network used to have exactly
 * one: the phone that created it. Here any owner adds another phone's owner key, and removes an
 * owner. The rules are cadre-core's, read back by `@votetorrent/workflows` cadre-owners.ts: the
 * last owner is never removable, an owner cannot remove its own key, and a change needs another
 * member online. Adding gives the key full control of the network, so it takes a second, explicit
 * confirmation. Removing keeps every phone the removed owner admitted (re-vouched first).
 *
 * The owner key is a public key, safe to show, copy and share; it is never logged.
 */
export default function NetworkOwnersScreen() {
	const { colors } = useTheme() as ExtendedTheme;
	const { t } = useTranslation();
	const { node } = useCadreNode();
	const ownersNode = node as unknown as CadreOwnersNode | null;

	const [view, setView] = useState<CadreOwnersView | undefined>(undefined);
	const [loadFailed, setLoadFailed] = useState(false);
	const [newKey, setNewKey] = useState("");
	const [newLabel, setNewLabel] = useState("");
	const [confirmingAdd, setConfirmingAdd] = useState(false);
	const [confirmingRemove, setConfirmingRemove] = useState<string | undefined>(undefined);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const [notice, setNotice] = useState("");

	const refresh = useCallback(async () => {
		if (!ownersNode) return;
		try {
			setView(await readOwners(ownersNode));
			setLoadFailed(false);
		} catch (error) {
			console.warn("[network-owners] read failed:", error instanceof Error ? error.name : typeof error);
			setLoadFailed(true);
		}
	}, [ownersNode]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const failureCopy = (reason: string): string => {
		switch (reason) {
			case "invalid-key":
				return t("networkOwnersErrorInvalidKey");
			case "not-an-owner":
				return t("networkOwnersErrorNotOwner");
			case "alone":
				return t("networkOwnersErrorAlone");
			case "last-owner":
				return t("networkOwnersLastOwner");
			case "self":
				return t("networkOwnersErrorSelf");
			default:
				return t("networkOwnersErrorFailed");
		}
	};

	const onAdd = async () => {
		if (!ownersNode) return;
		setBusy(true);
		setMessage("");
		setNotice("");
		const outcome = await addCadreOwner(ownersNode, newKey, newLabel);
		setBusy(false);
		setConfirmingAdd(false);
		if (!outcome.ok) {
			setMessage(failureCopy(outcome.reason));
			return;
		}
		setNotice(outcome.added ? t("networkOwnersAdded") : t("networkOwnersAlreadyOwner"));
		setNewKey("");
		setNewLabel("");
		await refresh();
	};

	const onRemove = async (owner: CadreOwnerView) => {
		if (!ownersNode) return;
		setBusy(true);
		setMessage("");
		setNotice("");
		const outcome = await removeCadreOwner(ownersNode, owner.key);
		setBusy(false);
		setConfirmingRemove(undefined);
		if (!outcome.ok) {
			setMessage(failureCopy(outcome.reason));
			return;
		}
		setNotice(t("networkOwnersRemoved"));
		await refresh();
	};

	if (!ownersNode) {
		return (
			<View style={styles.container} testID="network-owners-screen">
				<ThemedText style={localStyles.body}>{t("networkOwnersNotConnected")}</ThemedText>
			</View>
		);
	}

	const ownerName = (owner: CadreOwnerView) =>
		owner.label ?? t("networkOwnersUnnamed", { key: owner.key.slice(0, 8) });

	return (
		<ScrollView style={styles.container} testID="network-owners-screen" keyboardShouldPersistTaps="handled">
			<ThemedText type="small" style={[localStyles.body, { color: colors.textSecondary }]}>
				{t("networkOwnersIntro")}
			</ThemedText>
			{loadFailed ? <InlineError message={t("networkOwnersErrorLoad")} /> : null}
			{message ? <InlineError message={message} /> : null}
			{notice ? (
				<ThemedText testID="network-owners-notice" style={[localStyles.body, { color: colors.success }]}>
					{notice}
				</ThemedText>
			) : null}

			<ThemedText type="title" style={styles.sectionTitle}>
				{t("networkOwnersListTitle")}
			</ThemedText>
			{view?.owners.map((owner) => {
				const block = view ? removalBlock(view, owner) : "not-an-owner";
				return (
					<View key={owner.key} testID={`network-owner-${owner.key.slice(0, 8)}`} style={[localStyles.ownerRow, { borderColor: colors.border }]}>
						<ThemedText type="defaultSemiBold">
							{ownerName(owner)}
							{owner.isThisPhone ? ` · ${t("networkOwnersThisPhone")}` : ""}
						</ThemedText>
						{block === "last-owner" ? (
							<ThemedText type="small" style={{ color: colors.textSecondary }}>
								{t("networkOwnersLastOwner")}
							</ThemedText>
						) : null}
						{block === null && confirmingRemove !== owner.key ? (
							<CustomButton
								title={t("networkOwnersRemove")}
								size="thin"
								backgroundColor={colors.card}
								disabled={busy}
								onPress={() => setConfirmingRemove(owner.key)}
							/>
						) : null}
						{block === null && confirmingRemove === owner.key ? (
							<View testID="network-owner-remove-confirm">
								<ThemedText type="small" style={{ color: colors.text }}>
									{t("networkOwnersRemoveConfirmBody", { name: ownerName(owner) })}
								</ThemedText>
								<CustomButton
									title={t("networkOwnersRemoveConfirm")}
									size="thin"
									backgroundColor={colors.error}
									disabled={busy}
									onPress={() => void onRemove(owner)}
								/>
								<CustomButton
									title={t("cancel")}
									size="thin"
									backgroundColor={colors.card}
									disabled={busy}
									onPress={() => setConfirmingRemove(undefined)}
								/>
							</View>
						) : null}
					</View>
				);
			})}

			<ThemedText type="title" style={styles.sectionTitle}>
				{t("networkOwnersThisPhoneKeyTitle")}
			</ThemedText>
			<ThemedText type="small" style={[localStyles.body, { color: colors.textSecondary }]}>
				{view?.thisPhoneIsOwner ? t("networkOwnersThisPhoneKeyOwner") : t("networkOwnersThisPhoneKeyMember")}
			</ThemedText>
			{view ? (
				<>
					<ThemedText testID="network-owners-this-key" selectable style={localStyles.key}>
						{view.thisPhoneKey}
					</ThemedText>
					<View style={localStyles.buttonRow}>
						<CustomButton
							title={t("copy")}
							size="thin"
							backgroundColor={colors.card}
							onPress={async () => setNotice((await copyToClipboard(view.thisPhoneKey)) ? t("networkOwnersCopied") : "")}
						/>
						<CustomButton
							title={t("share")}
							size="thin"
							backgroundColor={colors.card}
							onPress={() => void Share.share({ message: view.thisPhoneKey }).catch(() => undefined)}
						/>
					</View>
				</>
			) : null}

			{view?.thisPhoneIsOwner ? (
				<View testID="network-owners-add">
					<ThemedText type="title" style={styles.sectionTitle}>
						{t("networkOwnersAddTitle")}
					</ThemedText>
					<CustomTextInput
						title={t("networkOwnersAddKey")}
						value={newKey}
						placeholder={t("networkOwnersAddKeyPlaceholder")}
						onChangeText={(v: string) => {
							setNewKey(v);
							setConfirmingAdd(false);
						}}
					/>
					<CustomTextInput
						title={t("networkOwnersAddLabel")}
						value={newLabel}
						placeholder={t("networkOwnersAddLabelPlaceholder")}
						onChangeText={setNewLabel}
					/>
					{confirmingAdd ? (
						<View testID="network-owners-add-confirm">
							<ThemedText style={[localStyles.body, { color: colors.text }]}>
								{t("networkOwnersAddConfirmBody")}
							</ThemedText>
							<CustomButton
								title={t("networkOwnersAddConfirm")}
								backgroundColor={colors.accent}
								disabled={busy}
								onPress={() => void onAdd()}
							/>
							<CustomButton
								title={t("cancel")}
								size="thin"
								backgroundColor={colors.card}
								disabled={busy}
								onPress={() => setConfirmingAdd(false)}
							/>
						</View>
					) : (
						<CustomButton
							title={t("networkOwnersAdd")}
							backgroundColor={colors.accent}
							disabled={busy || newKey.trim().length === 0}
							onPress={() => setConfirmingAdd(true)}
						/>
					)}
				</View>
			) : null}
		</ScrollView>
	);
}

const localStyles = StyleSheet.create({
	body: {
		marginTop: 8,
		marginBottom: 8,
		lineHeight: 20,
	},
	ownerRow: {
		borderBottomWidth: StyleSheet.hairlineWidth,
		paddingVertical: 10,
		gap: 6,
	},
	key: {
		fontFamily: "monospace",
		fontSize: 13,
		marginVertical: 8,
	},
	buttonRow: {
		flexDirection: "row",
		gap: 8,
	},
});

const styles = { ...globalStyles, ...localStyles };
