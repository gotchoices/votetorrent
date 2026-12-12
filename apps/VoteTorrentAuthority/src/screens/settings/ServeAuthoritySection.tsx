/**
 * ServeAuthoritySection — "Serve <authority> from this phone" (registration.md: the authority's
 * presence on the network is the peers listed in AuthorityPeers).
 *
 * Shown under Settings > Keep screen on while that is on, and whenever this phone already serves an
 * authority (so it can stop). One switch per authority where this device's officer holds 'cap'
 * (the Configure Authority Peers scope): on lists this phone's peer id in the authority's
 * AuthorityPeers, off removes it. Each change is an officer-signed write (one fingerprint prompt).
 * A phone that serves an authority with its screen allowed to turn off is warned: a suspended app
 * cannot answer voters.
 */
import React, { useCallback, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { useTheme } from "@react-navigation/native";
import type { ExtendedTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import type { IAuthorityConfigEngine } from "@votetorrent/vote-core";
import { ThemedText } from "../../components/ThemedText";
import { InlineError } from "../../components/InlineError";
import { ToggleRow } from "../../components/ToggleRow";
import { useApp } from "../../providers/AppProvider";
import { useCadreNodeIfAny } from "../../providers/cadre-node-context";
import type { SignCallback } from "@votetorrent/workflows";

/** The device signer, loaded when first needed (its module initialises native signing and i18n). */
function createDeviceSigner(displayName: string): Promise<SignCallback> {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	return (require("../../engines/device-signer") as typeof import("../../engines/device-signer")).createDeviceSigner(displayName) as Promise<SignCallback>;
}
import { useDeviceSigningErrorHandler } from "../../hooks/useDeviceSigningErrorHandler";
import { enableAutomaticDeviceApprovals, setServingAuthority } from "@votetorrent/workflows/authority";
import { ChipButton } from "../../components/ChipButton";

/**
 * Schema version 5: this phone's own peer key (engines/peer-signing-key.ts), loaded lazily because the
 * vault module initialises native secret wrapping. `create` makes the key on first use; without it a
 * phone that has none reads as undefined. Never throws: undefined when the vault is unavailable.
 */
async function phonePeerKey(create: boolean): Promise<string | undefined> {
	try {
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const { resolveAuthorityKeyVault } = require("../../engines/key-vault") as typeof import("../../engines/key-vault");
		// eslint-disable-next-line @typescript-eslint/no-var-requires
		const keys = require("../../engines/peer-signing-key") as typeof import("../../engines/peer-signing-key");
		const vault = resolveAuthorityKeyVault();
		return create ? await keys.ensurePeerSigningKey(vault) : await keys.readPeerSigningPublicKey(vault);
	} catch {
		return undefined;
	}
}
import { loadServedAuthorities, ownPeerId, type ServedAuthority } from "../../engines/authority-presence";

export function ServeAuthoritySection({ keepScreenOn }: { keepScreenOn: boolean }) {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const { getEngine: currentGetEngine } = useApp();
	// Read through a ref: a provider may hand out a new getEngine on every render, and the list must
	// load once per peer id, not once per render.
	const getEngineRef = useRef(currentGetEngine);
	getEngineRef.current = currentGetEngine;
	const getEngine = useCallback(<T,>(name: string) => getEngineRef.current<T>(name), []);
	const node = useCadreNodeIfAny();
	const handleDeviceSigningError = useDeviceSigningErrorHandler();
	const self = ownPeerId(node);
	const [authorities, setAuthorities] = useState<ServedAuthority[]>([]);
	const [busy, setBusy] = useState<string | undefined>(undefined);
	const [errorMessage, setErrorMessage] = useState("");

	const load = useCallback(async () => {
		const rows = await loadServedAuthorities(getEngine, self, await phonePeerKey(false));
		// Unchanged rows keep the same state (an empty list stays the same array): no re-render loop.
		setAuthorities((prev) => (JSON.stringify(prev) === JSON.stringify(rows) ? prev : rows));
	}, [getEngine, self]);

	useEffect(() => {
		void load();
	}, [load]);

	const toggle = useCallback(
		async (authority: ServedAuthority, next: boolean) => {
			if (!self) return;
			setBusy(authority.id);
			setErrorMessage("");
			try {
				// Serving also records this phone's own key (schema version 5): one prompt for both.
				const peerKey = next ? await phonePeerKey(true) : undefined;
				const sign = await createDeviceSigner("Device User");
				const config = await getEngine<IAuthorityConfigEngine>("authorityConfig");
				await setServingAuthority({ config, authorityId: authority.id, self, serve: next, sign, peerKey });
				await load();
			} catch (err) {
				const outcome = handleDeviceSigningError(err);
				if (!outcome.handled) setErrorMessage(outcome.message ?? t("serveAuthorityFailed"));
			} finally {
				setBusy(undefined);
			}
		},
		[self, getEngine, load, handleDeviceSigningError, t],
	);

	// A phone that already serves but has no recorded key starts approving automatic device changes.
	const enableApprovals = useCallback(
		async (authority: ServedAuthority) => {
			if (!self) return;
			setBusy(authority.id);
			setErrorMessage("");
			try {
				const peerKey = await phonePeerKey(true);
				if (peerKey === undefined) throw new Error("no phone key");
				const sign = await createDeviceSigner("Device User");
				const config = await getEngine<IAuthorityConfigEngine>("authorityConfig");
				await enableAutomaticDeviceApprovals({ config, authorityId: authority.id, self, peerKey, sign });
				await load();
			} catch (err) {
				const outcome = handleDeviceSigningError(err);
				if (!outcome.handled) setErrorMessage(outcome.message ?? t("serveAuthorityFailed"));
			} finally {
				setBusy(undefined);
			}
		},
		[self, getEngine, load, handleDeviceSigningError, t],
	);

	const servingAny = authorities.some((a) => a.serving);
	if (!keepScreenOn && !servingAny) return null;
	if (authorities.length === 0) return null;

	return (
		<View testID="settings-serve-authority">
			<ThemedText type="small" style={{ color: colors.textSecondary, marginBottom: 8 }}>
				{self ? t("serveAuthorityHint") : t("serveAuthorityNoNode")}
			</ThemedText>
			{authorities.map((a) => (
				<View key={a.id}>
					<ToggleRow
						testID={`settings-serve-authority-${a.id}`}
						label={t("serveAuthorityTitle", { name: a.name })}
						value={a.serving}
						onValueChange={(next) => {
							if (busy || !self) return;
							void toggle(a, next);
						}}
					/>
					{a.serving && a.approvesDeviceChanges && (
						<ThemedText testID={`settings-serve-authority-approves-${a.id}`} type="small" style={{ color: colors.textSecondary, marginBottom: 8 }}>
							{t("serveAuthorityApprovesDeviceChanges")}
						</ThemedText>
					)}
					{a.serving && !a.approvesDeviceChanges && (
						<View testID={`settings-serve-authority-enable-approvals-${a.id}`} style={{ marginBottom: 8 }}>
							<ChipButton
								label={t("serveAuthorityEnableDeviceApprovals")}
								disabled={busy !== undefined}
								onPress={busy ? undefined : () => void enableApprovals(a)}
							/>
						</View>
					)}
				</View>
			))}
			{servingAny && !keepScreenOn && (
				<ThemedText testID="settings-serve-authority-screen-off" type="small" style={{ color: colors.text }}>
					{t("serveAuthorityScreenOffWarning")}
				</ThemedText>
			)}
			<InlineError message={errorMessage} />
		</View>
	);
}
