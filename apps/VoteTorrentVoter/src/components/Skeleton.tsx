/**
 * Skeleton — placeholder blocks shown while a screen's first read is in flight. A block keeps the
 * footprint of the content it stands in for, so nothing jumps when the real content lands.
 *
 * `SkeletonGroup` owns the single pulse (one native-driver opacity loop for every block inside it,
 * so the blocks breathe in unison) and announces ONE "loading" state to screen readers instead of
 * one per block. With Reduce Motion on, the pulse is skipped and the blocks stay at rest.
 * Colors and radii come from the theme only (a low-alpha tint of `colors.text`).
 */
import React, {createContext, useContext, useEffect, useMemo, useRef} from 'react';
import {AccessibilityInfo, Animated, Easing, StyleSheet, View} from 'react-native';
import type {DimensionValue, StyleProp, ViewStyle} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';

// Blocks are the theme's text color at low alpha, so they read on a white card AND on the page
// background in both themes (the old `progressTrack` grey at partial opacity vanished on #fbfbfb).
const TINT = 0.18;
const PULSE_LOW = 0.65;
const PULSE_MS = 900;

const PulseContext = createContext<Animated.Value | null>(null);

export function SkeletonGroup({
	label,
	testID,
	style,
	children,
}: {
	/** Spoken once for the whole group (e.g. t('common:loading')). */
	label: string;
	testID?: string;
	style?: StyleProp<ViewStyle>;
	children: React.ReactNode;
}) {
	const pulse = useRef(new Animated.Value(1)).current;

	useEffect(() => {
		let loop: Animated.CompositeAnimation | null = null;
		let live = true;
		Promise.resolve(AccessibilityInfo.isReduceMotionEnabled?.())
			.catch(() => false)
			.then(reduced => {
				if (!live || reduced) return;
				loop = Animated.loop(
					Animated.sequence([
						Animated.timing(pulse, {toValue: PULSE_LOW, duration: PULSE_MS, easing: Easing.inOut(Easing.ease), useNativeDriver: true}),
						Animated.timing(pulse, {toValue: 1, duration: PULSE_MS, easing: Easing.inOut(Easing.ease), useNativeDriver: true}),
					]),
				);
				loop.start();
			});
		return () => {
			live = false;
			loop?.stop();
		};
	}, [pulse]);

	return (
		<PulseContext.Provider value={pulse}>
			<View
				testID={testID}
				style={style}
				accessible
				accessibilityRole="progressbar"
				accessibilityLabel={label}
				accessibilityState={{busy: true}}
				importantForAccessibility="yes">
				{children}
			</View>
		</PulseContext.Provider>
	);
}

export function Skeleton({
	width = '100%',
	height,
	radius,
	style,
	testID,
}: {
	width?: DimensionValue;
	height: number;
	/** Defaults to the small radius; pass `radii.pill` / `radii.lg` for pills and card-sized blocks. */
	radius?: number;
	style?: StyleProp<ViewStyle>;
	testID?: string;
}) {
	const {colors, radii} = useTheme() as ExtendedTheme;
	const pulse = useContext(PulseContext);
	const opacity = useMemo(() => (pulse ? Animated.multiply(pulse, TINT) : TINT), [pulse]);

	return (
		<Animated.View
			testID={testID}
			importantForAccessibility="no-hide-descendants"
			accessibilityElementsHidden
			style={[
				{width, height, borderRadius: radius ?? radii.sm, backgroundColor: colors.text, opacity},
				style,
			]}
		/>
	);
}

/** Home's election card: title, countdown digits, progress bar, summary line, CTA pill. */
export function ElectionCardSkeleton() {
	const {colors, radii} = useTheme() as ExtendedTheme;
	return (
		<View testID="election-card-skeleton" style={[styles.card, {backgroundColor: colors.card, borderRadius: radii.lg}]}>
			<Skeleton width="60%" height={28} />
			<Skeleton width="80%" height={40} style={styles.gapLg} />
			<Skeleton height={8} radius={radii.pill} style={styles.gapLg} />
			<Skeleton width="45%" height={16} style={styles.gapSm} />
			<Skeleton height={44} radius={radii.pill} style={styles.gapLg} />
		</View>
	);
}

/** A timeline stage row: rail dot + label column. */
export function TimelineRowSkeleton() {
	const {radii} = useTheme() as ExtendedTheme;
	return (
		<View style={styles.row}>
			<Skeleton width={24} height={24} radius={radii.pill} />
			<View style={styles.rowText}>
				<Skeleton width="55%" height={18} />
				<Skeleton width="35%" height={14} style={styles.gapSm} />
			</View>
		</View>
	);
}

/** A keyholder row: avatar + name + status line. */
export function KeyholderRowSkeleton() {
	const {colors, radii} = useTheme() as ExtendedTheme;
	return (
		<View style={[styles.card, styles.row, {backgroundColor: colors.card, borderRadius: radii.lg}]}>
			<Skeleton width={40} height={40} radius={radii.pill} />
			<View style={styles.rowText}>
				<Skeleton width="50%" height={18} />
				<Skeleton width="30%" height={14} style={styles.gapSm} />
			</View>
		</View>
	);
}

/** Ballot: continue CTA, progress bar + label, then office cards (title + candidate line). */
export function BallotSkeleton() {
	const {colors, radii} = useTheme() as ExtendedTheme;
	return (
		<View testID="ballot-skeleton">
			<Skeleton height={48} radius={radii.pill} />
			<View style={styles.gapLg}>
				<Skeleton height={8} radius={radii.pill} />
				<Skeleton width="40%" height={16} style={styles.gapSm} />
			</View>
			{[0, 1, 2].map(i => (
				<View key={i} style={[styles.card, {backgroundColor: colors.card, borderRadius: radii.lg}]}>
					<Skeleton width="55%" height={20} />
					<Skeleton width="75%" height={16} style={styles.gapSm} />
				</View>
			))}
		</View>
	);
}

/** Registration tab's status card: heading, two body lines, action pill. */
export function RegistrationCardSkeleton() {
	const {colors, radii} = useTheme() as ExtendedTheme;
	return (
		<View testID="registration-card-skeleton" style={[styles.card, {backgroundColor: colors.card, borderRadius: radii.lg}]}>
			<Skeleton width="50%" height={24} />
			<Skeleton height={16} style={styles.gapLg} />
			<Skeleton width="70%" height={16} style={styles.gapSm} />
			<Skeleton height={44} radius={radii.pill} style={styles.gapLg} />
		</View>
	);
}

/** Saved-vote receipt: a heading and a block per vote code line. */
export function ReceiptSkeleton() {
	const {colors, radii} = useTheme() as ExtendedTheme;
	return (
		<View testID="receipt-skeleton" style={[styles.card, {backgroundColor: colors.card, borderRadius: radii.lg}]}>
			<Skeleton width="45%" height={20} />
			<Skeleton height={16} style={styles.gapLg} />
			<Skeleton width="85%" height={16} style={styles.gapSm} />
			<Skeleton width="60%" height={16} style={styles.gapSm} />
		</View>
	);
}

/** Label + value pairs (info dialogs, registration facts). */
export function InfoRowsSkeleton({rows = 3}: {rows?: number}) {
	return (
		<View testID="info-rows-skeleton">
			{Array.from({length: rows}, (_, i) => (
				<View key={i} style={i === 0 ? undefined : styles.gapLg}>
					<Skeleton width="30%" height={14} />
					<Skeleton width={i % 2 === 0 ? '80%' : '60%'} height={16} style={styles.gapSm} />
				</View>
			))}
		</View>
	);
}

/** Ballot question screen: office title, instruction line, candidate cards, nav pills. */
export function QuestionSkeleton() {
	const {colors, radii} = useTheme() as ExtendedTheme;
	return (
		<View testID="question-skeleton">
			<Skeleton width="65%" height={28} />
			<Skeleton width="45%" height={16} style={styles.gapSm} />
			{[0, 1, 2].map(i => (
				<View key={i} style={[styles.card, styles.row, {backgroundColor: colors.card, borderRadius: radii.lg}]}>
					<Skeleton width={24} height={24} radius={radii.pill} />
					<View style={styles.rowText}>
						<Skeleton width="55%" height={18} />
						<Skeleton width="35%" height={14} style={styles.gapSm} />
					</View>
				</View>
			))}
			<Skeleton height={48} radius={radii.pill} style={styles.gapLg} />
		</View>
	);
}

/** Review & Submit / validation evidence: a card per row with a label and a value line. */
export function SummaryRowsSkeleton({rows = 4}: {rows?: number}) {
	const {colors, radii} = useTheme() as ExtendedTheme;
	return (
		<View testID="summary-rows-skeleton">
			{Array.from({length: rows}, (_, i) => (
				<View key={i} style={[styles.card, {backgroundColor: colors.card, borderRadius: radii.lg}]}>
					<Skeleton width="35%" height={14} />
					<Skeleton width="65%" height={18} style={styles.gapSm} />
				</View>
			))}
		</View>
	);
}

const styles = StyleSheet.create({
	card: {padding: 16, marginVertical: 10, marginHorizontal: 4},
	row: {flexDirection: 'row', alignItems: 'center', gap: 16, paddingVertical: 12},
	rowText: {flex: 1},
	gapSm: {marginTop: 8},
	gapLg: {marginTop: 16},
});
