import React from "react";
import { StyleSheet, View, useColorScheme } from "react-native";
import type { PropsWithChildren } from "react";
import FontAwesome6 from "react-native-vector-icons/FontAwesome6";
import { useTranslation } from "react-i18next";
import { ExtendedTheme, ThemeProvider, useTheme } from "@react-navigation/native";
import { ThemedText } from "./ThemedText";
import { useNetworkReach } from "../providers/network-reach-context";
import { darkTheme, lightTheme } from "../theme/themes";

/**
 * OfflineBanner — says when this phone cannot reach the network (run 2026-12-08, finding 25: the
 * phones were offline for long spans and nothing in the app said so).
 *
 *  - 'offline'  red: no connection at all. Check Wi-Fi or mobile data.
 *  - 'no-peers' amber, softer: online, but none of the network's other phones answer.
 *
 * The state is debounced app-wide by NetworkReachProvider (shown after a delay, hidden at once on
 * recovery); this component only renders it. Display-only, nothing to tap. Renders nothing when
 * online and outside the provider. Icons are FontAwesome6 Free solid glyphs (see SyncChip's note).
 */
export function OfflineBanner() {
	const { colors } = useTheme() as ExtendedTheme;
	const { t } = useTranslation();
	const reach = useNetworkReach();

	if (reach === "online") return null;
	const offline = reach === "offline";
	const accent = offline ? colors.error : colors.warning;

	return (
		<View
			testID={offline ? "offline-banner" : "no-peers-banner"}
			accessibilityRole="alert"
			accessibilityLiveRegion="polite"
			style={[styles.banner, { backgroundColor: colors.card, borderLeftColor: accent, borderBottomColor: colors.border }]}
		>
			<FontAwesome6 name={offline ? "link-slash" : "users-slash"} size={16} color={accent} />
			<ThemedText type="small" style={styles.text}>
				{offline ? t("offlineBannerOffline") : t("offlineBannerNoPeers")}
			</ThemedText>
		</View>
	);
}

/**
 * The banner on the boot screens AppProvider draws before the navigator exists (the spinner and the
 * boot error). An offline keyholder launch can wait there for minutes (run 2026-12-08: killed after
 * 39 s with nothing said). There is no navigation theme yet, so it brings the system one; when
 * online it renders nothing and touches no theme at all.
 */
export function BootOfflineBanner() {
	const reach = useNetworkReach();
	const scheme = useColorScheme();
	if (reach === "online") return null;
	return (
		<View style={styles.boot}>
			<ThemeProvider value={scheme === "dark" ? darkTheme : lightTheme}>
				<OfflineBanner />
			</ThemeProvider>
		</View>
	);
}

/** A screen's content with the banner above it (navigation/index.tsx `screenLayout`). */
export function WithOfflineBanner({ children }: PropsWithChildren) {
	return (
		<View style={styles.screen}>
			<OfflineBanner />
			{children}
		</View>
	);
}

const styles = StyleSheet.create({
	screen: {
		flex: 1,
	},
	boot: {
		alignSelf: "stretch",
		marginBottom: 16,
	},
	banner: {
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingVertical: 10,
		paddingHorizontal: 16,
		borderLeftWidth: 4,
		borderBottomWidth: StyleSheet.hairlineWidth,
	},
	text: {
		flex: 1,
	},
});
