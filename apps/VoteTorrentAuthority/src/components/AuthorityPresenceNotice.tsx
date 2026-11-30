/**
 * AuthorityPresenceNotice — warns when voters cannot reach an authority: no phone is listed in its
 * AuthorityPeers, or none of the listed ones is this phone or connected now (registration.md: the
 * authority's presence on the network is its listed peers). Renders nothing while loading, when a
 * listed peer is present, or when the peer list cannot be read (other screens report read errors).
 */
import React, { useCallback, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useFocusEffect, useTheme } from "@react-navigation/native";
import type { ExtendedTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import FontAwesome6 from "react-native-vector-icons/FontAwesome6";
import { ThemedText } from "./ThemedText";
import { useApp } from "../providers/AppProvider";
import { useCadreNodeIfAny } from "../providers/cadre-node-context";
import { anyPeerPresent, listAuthorityPeerIds, peerPresence } from "../engines/authority-presence";

export type AuthorityPresence = "loading" | "present" | "none-listed" | "none-reachable" | "unknown";

/** Pure: what the notice should say for a peer list read from this phone. */
export function authorityPresenceFor(node: unknown, peerIds: readonly string[] | undefined): AuthorityPresence {
	if (peerIds === undefined) return "unknown";
	if (peerIds.length === 0) return "none-listed";
	return anyPeerPresent(peerPresence(node, peerIds)) ? "present" : "none-reachable";
}

export function AuthorityPresenceNotice({ authorityId, authorityName }: { authorityId: string; authorityName?: string }) {
	const { t } = useTranslation();
	const { colors } = useTheme() as ExtendedTheme;
	const { getEngine: currentGetEngine } = useApp();
	// Through a ref: a provider may hand out a new getEngine on every render (see ServeAuthoritySection).
	const getEngineRef = useRef(currentGetEngine);
	getEngineRef.current = currentGetEngine;
	const getEngine = useCallback(<T,>(name: string) => getEngineRef.current<T>(name), []);
	const node = useCadreNodeIfAny();
	const [presence, setPresence] = useState<AuthorityPresence>("loading");

	useFocusEffect(
		useCallback(() => {
			let live = true;
			(async () => {
				let ids: string[] | undefined;
				try {
					ids = await listAuthorityPeerIds(getEngine, authorityId);
				} catch {
					ids = undefined;
				}
				if (live) setPresence(authorityPresenceFor(node, ids));
			})();
			return () => {
				live = false;
			};
		}, [getEngine, authorityId, node])
	);

	if (presence !== "none-listed" && presence !== "none-reachable") return null;
	return (
		<View testID={`authority-presence-${presence}-${authorityId}`} style={[styles.notice, { borderColor: colors.border }]}>
			<FontAwesome6 name="triangle-exclamation" size={14} color={colors.text} />
			<View style={styles.text}>
				{authorityName ? <ThemedText type="defaultSemiBold">{authorityName}</ThemedText> : null}
				<ThemedText type="small">
					{t(presence === "none-listed" ? "authorityNoPeersListed" : "authorityNoPeerReachable")}
				</ThemedText>
			</View>
		</View>
	);
}

const styles = StyleSheet.create({
	notice: {
		flexDirection: "row",
		gap: 8,
		alignItems: "flex-start",
		borderWidth: 1,
		borderRadius: 8,
		padding: 12,
		marginBottom: 12,
	},
	text: { flex: 1 },
});
