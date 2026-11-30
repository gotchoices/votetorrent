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
import React, { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import { useTheme } from "@react-navigation/native";
import type { ExtendedTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import type { IAuthorityConfigEngine } from "@votetorrent/vote-core";
import { ThemedText } from "../../components/ThemedText";
import { InlineError } from "../../components/InlineError";
import { ToggleRow } from "../../components/ToggleRow";
import { useApp } from "../../providers/AppProvider";
import { useCadreNode } from "../../providers/CadreNodeProvider";
import { createDeviceSigner } from "../../engines/device-signer";
import { useDeviceSigningErrorHandler } from "../../hooks/useDeviceSigningErrorHandler";
import {
	listAuthorityPeerIds,
	officerAuthoritiesWithScope,
	ownPeerId,
	type OfficerAuthority,
} from "../../engines/authority-presence";

interface ServedAuthority extends OfficerAuthority {
	serving: boolean;
}

export function ServeAuthoritySection({ keepScreenOn }: { keepScreenOn: boolean }) {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const { getEngine } = useApp();
	const { node } = useCadreNode();
	const handleDeviceSigningError = useDeviceSigningErrorHandler();
	const self = ownPeerId(node);
	const [authorities, setAuthorities] = useState<ServedAuthority[]>([]);
	const [busy, setBusy] = useState<string | undefined>(undefined);
	const [errorMessage, setErrorMessage] = useState("");

	const load = useCallback(async () => {
		const own = await officerAuthoritiesWithScope(getEngine, "cap");
		const rows: ServedAuthority[] = [];
		for (const a of own) {
			let serving = false;
			try {
				serving = self !== undefined && (await listAuthorityPeerIds(getEngine, a.id)).includes(self);
			} catch {
				serving = false;
			}
			rows.push({ ...a, serving });
		}
		setAuthorities(rows);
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
				const sign = await createDeviceSigner("Device User");
				const engine = await getEngine<IAuthorityConfigEngine>("authorityConfig");
				if (next) await engine.addAuthorityPeer(authority.id, self, sign);
				else await engine.removeAuthorityPeer(authority.id, self, sign);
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
				<ToggleRow
					key={a.id}
					testID={`settings-serve-authority-${a.id}`}
					label={t("serveAuthorityTitle", { name: a.name })}
					value={a.serving}
					onValueChange={(next) => {
						if (busy || !self) return;
						void toggle(a, next);
					}}
				/>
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
