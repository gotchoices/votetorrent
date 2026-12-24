/**
 * OfflineBanner — says when this phone cannot reach the network (run 2026-12-08, finding 25: the
 * phones were offline for long spans and nothing in either app said so). Rendered by NetworkHeader,
 * right under the blue header.
 *
 *  - 'offline'  red accent: no connection at all. Check Wi-Fi or mobile data.
 *  - 'no-peers' amber accent, softer: online, but none of the election network's phones answer.
 *
 * The state is debounced app-wide by NetworkReachProvider (shown after a delay, hidden at once on
 * recovery); this component only renders it. Display-only. Renders nothing when online and outside
 * the provider. Icons are FontAwesome6 Free solid glyphs.
 */
import React from 'react';
import {StyleSheet, Text, View} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import {useTranslation} from 'react-i18next';
import FontAwesome6 from 'react-native-vector-icons/FontAwesome6';
import {useNetworkReach} from '../providers/network-reach-context';

export function OfflineBanner() {
	const {colors, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('common');
	const reach = useNetworkReach();

	if (reach === 'online') {
		return null;
	}
	const offline = reach === 'offline';
	const accent = offline ? colors.error : colors.warning;

	return (
		<View
			testID={offline ? 'offline-banner' : 'no-peers-banner'}
			accessibilityRole="alert"
			accessibilityLiveRegion="polite"
			style={[
				styles.banner,
				{backgroundColor: colors.card, borderColor: colors.border, borderLeftColor: accent, borderRadius: radii.sm},
			]}>
			<FontAwesome6 name={offline ? 'link-slash' : 'users-slash'} size={16} color={accent} />
			<Text style={[styles.text, {color: colors.text, fontSize: typeScale.body.fontSize, lineHeight: typeScale.body.lineHeight}]}>
				{offline ? t('offlineBanner.offline') : t('offlineBanner.noPeers')}
			</Text>
		</View>
	);
}

export default OfflineBanner;

const styles = StyleSheet.create({
	banner: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 10,
		marginHorizontal: 16,
		marginTop: 12,
		paddingVertical: 10,
		paddingHorizontal: 12,
		borderWidth: StyleSheet.hairlineWidth,
		borderLeftWidth: 4,
	},
	text: {
		flex: 1,
	},
});
