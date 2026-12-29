/**
 * NetworkHeader — the branded blue app header from the Figma Registration frames: a primary-color
 * banner (rounded bottom corners) with the open network's name + a chevron (network
 * switcher affordance) on the left and a bell (notifications) in a circle on the right. Replaces
 * the plain native "Registration" header on the Registration tab root (headerShown:false there).
 *
 * Uses the top safe-area inset so the banner sits clear of the status bar. Presentational — the
 * chevron/bell are mock affordances (no-op by default); no provider/navigation reads here. The one
 * exception is the OfflineBanner under it (run 2026-12-08), which reads a context that defaults to
 * 'online', so this header still renders with no provider and shows nothing extra there.
 */
import React from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import {useTranslation} from 'react-i18next';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import FontAwesome6 from 'react-native-vector-icons/FontAwesome6';
import {OfflineBanner} from './OfflineBanner';

export interface NetworkHeaderProps {
	/** The open network's name; the `noNetworkTitle` copy when omitted (no network open). */
	networkName?: string;
	onPressNetwork?: () => void;
	onPressBell?: () => void;
}

export function NetworkHeader({networkName, onPressNetwork, onPressBell}: NetworkHeaderProps) {
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('common');
	const insets = useSafeAreaInsets();

	return (
		<>
			<View
				style={[
					styles.header,
					{
						backgroundColor: colors.primary,
						paddingTop: insets.top + 12,
						borderBottomLeftRadius: radii.lg,
						borderBottomRightRadius: radii.lg,
					},
				]}>
				<Pressable
					testID="network-header-title"
					onPress={onPressNetwork}
					disabled={!onPressNetwork}
					style={styles.titleRow}
					accessibilityRole={onPressNetwork ? 'button' : 'header'}>
					<Text
						style={[
							styles.title,
							{
								color: colors.light,
								fontFamily: fonts.semibold.fontFamily,
								fontWeight: fonts.semibold.fontWeight,
								fontSize: typeScale.h1.fontSize,
								lineHeight: typeScale.h1.lineHeight,
							},
						]}>
						{networkName ?? t('noNetworkTitle')}
					</Text>
					{/* The chevron promises a menu: shown only where a tap opens something. */}
					{onPressNetwork ? <FontAwesome6 name="chevron-down" size={20} color={colors.light} /> : null}
				</Pressable>

				{onPressBell ? <Pressable
					testID="network-header-bell"
					onPress={onPressBell}
					hitSlop={8}
					style={[styles.bell, {borderColor: colors.light}]}
					accessibilityRole="button"
					accessibilityLabel={t('notifications')}>
					<FontAwesome6 name="bell" size={18} color={colors.light} />
				</Pressable> : null}
			</View>
			{/* This phone has no connection, or reaches no other phone (NetworkReachProvider). */}
			<OfflineBanner />
		</>
	);
}

export default NetworkHeader;

const styles = StyleSheet.create({
	header: {
		flexDirection: 'row',
		alignItems: 'center',
		justifyContent: 'space-between',
		// 16 = the screen margin, so the title lines up with the cards below it.
		paddingHorizontal: 16,
		paddingBottom: 16,
	},
	titleRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
		flexShrink: 1,
	},
	title: {flexShrink: 1},
	bell: {
		width: 40,
		height: 40,
		borderRadius: 20,
		borderWidth: 1.5,
		alignItems: 'center',
		justifyContent: 'center',
	},
});
