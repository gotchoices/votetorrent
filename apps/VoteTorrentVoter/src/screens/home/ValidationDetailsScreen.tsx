/**
 * ValidationDetailsScreen — pushed within the Vote stack (HOME-03/D-11 trust-story drill-in),
 * faithful to Figma frame `276:868`. Plain native-stack push (mirrors `BallotScreen`'s own
 * registration exactly) — NOT a modal, with NO custom breadcrumb component (the native-stack
 * default header, back chevron + title, IS the "breadcrumb" D-06 refers to).
 *
 * Terminal drill-in (D-05): no action button, nothing navigates further from here.
 */
import React, {useEffect, useState} from 'react';
import {ScrollView, StyleSheet, Text, View} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import {useTranslation} from 'react-i18next';
import {INVISIBLE, SkeletonFill, SkeletonGroup, SkeletonText} from '../../components/Skeleton';
import FontAwesome6 from 'react-native-vector-icons/FontAwesome6';
import {useVoterApp} from '../../providers/VoterAppProvider';
import type {VoterElection} from '../../providers/types';
import {globalStyles} from '../../theme/styles';

type SkeletonCheck = {name: string; result: string; elapsedSeconds: number; verified: boolean};
/** What this screen last showed, for the loading placeholder. Display text only. */
let lastEvidence: {evidence: SkeletonCheck[]; fingerprint: string} | null = null;
const PLACEHOLDER_CHECKS: SkeletonCheck[] = Array.from({length: 5}, () => ({name: 'Check name', result: 'Check result', elapsedSeconds: 0, verified: false}));

export default function ValidationDetailsScreen() {
	// D-06/SHELL-03: reads through useVoterApp() — no inline fixture-module import.
	const {getElection} = useVoterApp();
	const {colors, fonts, type: typeScale} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('home');
	const {t: tCommon} = useTranslation('common');
	const [election, setElection] = useState<VoterElection | null>(null);
	// A failed read must not leave the skeleton up forever — it settles to the same blank as "no evidence".
	const [readFailed, setReadFailed] = useState(false);

	useEffect(() => {
		let cancelled = false;
		// Evidence only exists under the __DEV__ review override (no engine source yet); a failed
		// read renders the same nothing as "no evidence".
		getElection().then(
			result => {
				if (!cancelled) {
					setElection(result);
				}
			},
			() => {
				if (!cancelled) {
					setReadFailed(true);
				}
			},
		);
		return () => {
			cancelled = true;
		};
	}, [getElection]);

	if (!election && !readFailed) {
		// Not yet loaded: the loaded layout below, block for block (same styles), for the evidence this
		// screen last showed (or five pending checks on a first load).
		const checks = lastEvidence?.evidence ?? PLACEHOLDER_CHECKS;
		const body = {fontFamily: fonts.regular.fontFamily, fontWeight: fonts.regular.fontWeight, fontSize: typeScale.body.fontSize, lineHeight: typeScale.body.lineHeight};
		const caption = {fontSize: typeScale.caption.fontSize, lineHeight: typeScale.caption.lineHeight};
		const flat = (style: unknown) => StyleSheet.flatten(style as never) as object;
		return (
			<ScrollView style={[styles.screen, {backgroundColor: colors.background}]} contentContainerStyle={globalStyles.container}>
				<SkeletonGroup testID="validation-loading" label={tCommon('loading')}>
					<SkeletonText
						sample={t('validationDetails.overallCount', {verified: checks.filter(c => c.verified).length, total: checks.length})}
						style={{...flat(styles.overallCount), fontFamily: fonts.medium.fontFamily, fontWeight: fonts.medium.fontWeight, fontSize: typeScale.h4.fontSize, lineHeight: typeScale.h4.lineHeight}}
					/>
					<View style={styles.rowList}>
						{checks.map((check, index) => (
							<View key={index} style={[globalStyles.cardSurface, {backgroundColor: colors.card}, styles.row]}>
								<View style={styles.rowLeft}>
									<SkeletonText sample={check.name} style={{...flat(styles.rowName), ...body}} />
									<SkeletonText sample={check.result} style={{...flat(styles.rowResult), ...body}} />
								</View>
								<View style={styles.rowRight}>
									<SkeletonText sample={`${check.elapsedSeconds}s`} style={{...flat(styles.rowTime), ...caption}} />
									<View style={styles.statusFlag}>
										<SkeletonFill style={null} radius={8}>
											<FontAwesome6 name={check.verified ? 'circle-check' : 'circle'} size={16} color={INVISIBLE} />
										</SkeletonFill>
										<SkeletonText sample={t(check.verified ? 'validationDetails.verified' : 'validationDetails.pending')} style={{...flat(styles.statusLabel), ...caption}} />
									</View>
								</View>
							</View>
						))}
					</View>
					<View style={styles.footer}>
						<SkeletonText sample={t('validationDetails.fingerprintLabel')} style={{...flat(styles.fingerprintLabel), ...caption}} />
						<SkeletonText
							sample={lastEvidence?.fingerprint ?? '0000 0000 0000 0000'}
							style={{...flat(styles.fingerprintValue), fontFamily: fonts.medium.fontFamily, fontWeight: fonts.medium.fontWeight, fontSize: typeScale.body.fontSize, lineHeight: typeScale.body.lineHeight}}
						/>
						<SkeletonText sample={t('validationDetails.recordedInBlockchain')} style={{...flat(styles.recordedLine), ...caption}} />
					</View>
				</SkeletonGroup>
			</ScrollView>
		);
	}

	if (!election || !election.evidence) {
		// A settled read with no evidence (or a failed one) is the bare shell.
		return <View style={[globalStyles.container, styles.screen, {backgroundColor: colors.background}]} />;
	}

	lastEvidence = {
		evidence: election.evidence.map(check => ({name: t(check.nameKey), result: t(check.resultKey), elapsedSeconds: check.elapsedSeconds, verified: check.verified})),
		fingerprint: election.fingerprint ?? '',
	};

	const evidence = election.evidence;
	const verified = evidence.filter(check => check.verified).length;
	const total = evidence.length;

	return (
		<ScrollView
			style={[styles.screen, {backgroundColor: colors.background}]}
			contentContainerStyle={globalStyles.container}>
			<Text
				style={[
					styles.overallCount,
					{
						color: colors.text,
						fontFamily: fonts.medium.fontFamily,
						fontWeight: fonts.medium.fontWeight,
						fontSize: typeScale.h4.fontSize,
						lineHeight: typeScale.h4.lineHeight,
					},
				]}>
				{t('validationDetails.overallCount', {verified, total})}
			</Text>

			<View style={styles.rowList}>
				{evidence.map((check, index) => (
					<View
						key={`${check.nameKey}-${index}`}
						style={[globalStyles.cardSurface, {backgroundColor: colors.card}, styles.row]}>
						<View style={styles.rowLeft}>
							<Text
								style={[
									styles.rowName,
									{
										color: colors.text,
										fontFamily: fonts.regular.fontFamily,
										fontWeight: fonts.regular.fontWeight,
										fontSize: typeScale.body.fontSize,
										lineHeight: typeScale.body.lineHeight,
									},
								]}>
								{t(check.nameKey)}
							</Text>
							<Text
								style={[
									styles.rowResult,
									{
										color: colors.textSecondary,
										fontFamily: fonts.regular.fontFamily,
										fontWeight: fonts.regular.fontWeight,
										fontSize: typeScale.body.fontSize,
										lineHeight: typeScale.body.lineHeight,
									},
								]}>
								{t(check.resultKey)}
							</Text>
						</View>
						<View style={styles.rowRight}>
							<Text
								style={[
									styles.rowTime,
									{
										color: colors.textSecondary,
										fontSize: typeScale.caption.fontSize,
										lineHeight: typeScale.caption.lineHeight,
									},
								]}>
								{check.elapsedSeconds}s
							</Text>
							<View style={styles.statusFlag}>
								<FontAwesome6
									name={check.verified ? 'circle-check' : 'circle'}
									size={16}
									color={check.verified ? colors.success : colors.muted}
								/>
								<Text
									style={[
										styles.statusLabel,
										{
											color: check.verified ? colors.success : colors.muted,
											fontSize: typeScale.caption.fontSize,
											lineHeight: typeScale.caption.lineHeight,
										},
									]}>
									{t(check.verified ? 'validationDetails.verified' : 'validationDetails.pending')}
								</Text>
							</View>
						</View>
					</View>
				))}
			</View>

			<View style={styles.footer}>
				<Text
					style={[
						styles.fingerprintLabel,
						{color: colors.textSecondary, fontSize: typeScale.caption.fontSize, lineHeight: typeScale.caption.lineHeight},
					]}>
					{t('validationDetails.fingerprintLabel')}
				</Text>
				<Text
					style={[
						styles.fingerprintValue,
						{
							color: colors.text,
							fontFamily: fonts.medium.fontFamily,
							fontWeight: fonts.medium.fontWeight,
							fontSize: typeScale.body.fontSize,
							lineHeight: typeScale.body.lineHeight,
						},
					]}>
					{election.fingerprint}
				</Text>
				<Text
					style={[
						styles.recordedLine,
						{color: colors.textSecondary, fontSize: typeScale.caption.fontSize, lineHeight: typeScale.caption.lineHeight},
					]}>
					{t('validationDetails.recordedInBlockchain')}
				</Text>
			</View>
		</ScrollView>
	);
}

const styles = StyleSheet.create({
	screen: {
		flex: 1,
	},
	overallCount: {
		marginBottom: 24, // lg spacing token (40-UI-SPEC.md Spacing Scale)
	},
	rowList: {
		gap: 0,
	},
	row: {
		flexDirection: 'row',
		justifyContent: 'space-between',
		alignItems: 'flex-start',
	},
	rowLeft: {
		flex: 1,
		marginRight: 12,
	},
	rowName: {},
	rowResult: {
		marginTop: 4, // xs spacing token
	},
	rowRight: {
		alignItems: 'flex-end',
	},
	rowTime: {},
	statusFlag: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 4,
		marginTop: 4, // xs spacing token
	},
	statusLabel: {},
	footer: {
		marginTop: 24, // lg spacing token
	},
	fingerprintLabel: {},
	fingerprintValue: {
		marginTop: 4,
	},
	recordedLine: {
		marginTop: 8,
		textAlign: 'center',
	},
});
