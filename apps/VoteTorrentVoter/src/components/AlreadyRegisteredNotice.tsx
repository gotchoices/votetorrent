/**
 * AlreadyRegisteredNotice: shown instead of starting a registration that would replace this phone's
 * voting key, when this phone already finished registering for the same election
 * (registration-completion-store.ts, run 2026-12-08 finding 11).
 *
 * Refresh is the primary action: the usual cause is an election office, or this phone, a sync
 * behind. "Register again" is secondary, in the error colour, and says what it costs: on Android a new
 * registration deletes and regenerates the voting key, so the registration this phone already has
 * stops working.
 *
 * Pure presentational: the host screen owns the read, the refresh and the navigation.
 */
import React from 'react';
import {ActivityIndicator, Pressable, StyleSheet, Text, View} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import {useTranslation} from 'react-i18next';
import {globalStyles} from '../theme/styles';

export interface AlreadyRegisteredNoticeProps {
	/** ISO time this phone finished registering. */
	completedAt: string;
	refreshing: boolean;
	/** True after a refresh that still did not read "registered". */
	notSyncedYet: boolean;
	onRefresh: () => void;
	onRegisterAgain: () => void;
}

/** "14:05" for today, otherwise the date with the time, in the app language and the phone's time zone. */
export function formatCompletedAt(iso: string, language: string, now: Date = new Date()): string {
	const at = new Date(iso);
	const sameDay = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
	const options: Intl.DateTimeFormatOptions = sameDay ? {hour: '2-digit', minute: '2-digit'} : {dateStyle: 'medium', timeStyle: 'short'};
	return new Intl.DateTimeFormat(language, options).format(at);
}

export function AlreadyRegisteredNotice({completedAt, refreshing, notSyncedYet, onRefresh, onRegisterAgain}: AlreadyRegisteredNoticeProps) {
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t, i18n} = useTranslation('registration');
	const bodyText = {
		color: colors.textSecondary,
		fontFamily: fonts.regular.fontFamily,
		fontWeight: fonts.regular.fontWeight,
		fontSize: typeScale.body.fontSize,
		lineHeight: typeScale.body.lineHeight,
	};

	return (
		<View testID="already-registered-notice" style={[globalStyles.cardSurface, {backgroundColor: colors.card}]}>
			<Text
				accessibilityRole="header"
				style={{
					color: colors.text,
					fontFamily: fonts.bold.fontFamily,
					fontWeight: fonts.bold.fontWeight,
					fontSize: typeScale.h4.fontSize,
					lineHeight: typeScale.h4.lineHeight,
				}}>
				{t('alreadyRegistered.heading')}
			</Text>
			<Text testID="already-registered-body" style={[styles.body, bodyText]}>
				{t('alreadyRegistered.body', {time: formatCompletedAt(completedAt, i18n.language)})}
			</Text>
			{notSyncedYet ? (
				<Text testID="already-registered-not-synced" accessibilityLiveRegion="polite" style={[styles.body, bodyText]}>
					{t('alreadyRegistered.notSyncedYet')}
				</Text>
			) : null}
			<Pressable
				testID="already-registered-refresh"
				accessibilityRole="button"
				accessibilityState={{disabled: refreshing, busy: refreshing}}
				disabled={refreshing}
				onPress={onRefresh}
				style={({pressed}) => [
					styles.cta,
					{backgroundColor: colors.primary, borderRadius: radii.pill},
					refreshing ? styles.busy : pressed ? styles.pressed : null,
				]}>
				{refreshing ? (
					<View style={styles.busyRow}>
						<ActivityIndicator size="small" color={colors.light} accessible={false} />
						<Text style={[styles.ctaLabel, styles.busyLabel, {color: colors.light}]}>{t('alreadyRegistered.refreshing')}</Text>
					</View>
				) : (
					<Text style={[styles.ctaLabel, {color: colors.light}]}>{t('alreadyRegistered.refreshCta')}</Text>
				)}
			</Pressable>
			<Pressable
				accessibilityState={{disabled: refreshing}}
				testID="already-registered-register-again"
				accessibilityRole="button"
				accessibilityHint={t('alreadyRegistered.registerAgainNote')}
				disabled={refreshing}
				onPress={onRegisterAgain}
				style={({pressed}) => [
					styles.secondaryCta,
					{borderColor: colors.error, borderRadius: radii.pill},
					pressed ? styles.pressed : null,
				]}>
				<Text style={[styles.ctaLabel, styles.centered, {color: colors.error}]}>{t('alreadyRegistered.registerAgainCta')}</Text>
			</Pressable>
			<Text style={[styles.note, {color: colors.textSecondary, fontSize: typeScale.caption.fontSize, lineHeight: typeScale.caption.lineHeight}]}>
				{t('alreadyRegistered.registerAgainNote')}
			</Text>
		</View>
	);
}

const styles = StyleSheet.create({
	body: {
		marginTop: 8, // sm spacing token
	},
	cta: {
		marginTop: 24, // lg spacing token
		minHeight: 44, // minimum touch target
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
	},
	secondaryCta: {
		marginTop: 16, // md spacing token
		minHeight: 44, // minimum touch target
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 16,
		paddingVertical: 8,
		borderWidth: 1,
	},
	ctaLabel: {
		fontWeight: '600',
	},
	centered: {
		textAlign: 'center',
	},
	note: {
		marginTop: 8, // sm spacing token
		textAlign: 'center',
	},
	busyRow: {
		flexDirection: 'row',
		alignItems: 'center',
	},
	busyLabel: {
		marginLeft: 8, // sm spacing token
	},
	pressed: {
		opacity: 0.7,
	},
	busy: {
		opacity: 0.6,
	},
});
