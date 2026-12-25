/**
 * IndividualQuestionScreen (VOTE-02) — replaces the `PlaceholderModal` at the `IndividualQuestion`
 * route (navigation wiring lands in Plan 07; the route keeps its existing `presentation: 'modal'`
 * + close-X header chrome unchanged — only the rendered component swaps, 42-RESEARCH.md Pitfall 6).
 *
 * Reads `getBallot()` from `useVoterApp()` (SHELL-03/D-06 gate — satisfies
 * `no-inline-mock-imports.test.ts`'s "every screen calls useVoterApp(" rule; also supplies the
 * offices this screen renders) and `currentQuestionIndex`/`selectionMap`/`toggleCandidate`/
 * `goToPreviousQuestion`/`goToNextQuestion` from `useBallotSelection()`. The question
 * position is provider-held state, never a route param (42-RESEARCH.md Pattern 5 — every
 * `ParamList` entry across all 4 tab stacks stays `undefined`).
 *
 * The "Vote for N" heading and Previous/Next controls live in the screen BODY, not the header
 * (Pitfall 6 — React Navigation header `options` are static per-route, they can't reflect a
 * changing `currentQuestionIndex`). Previous is hidden at index 0 (D-06, no wrap-around). Next
 * advances the index, or on the last question calls `navigation.replace('ReviewSubmit')` instead
 * of `navigate()` (RESEARCH Pattern 7 / Assumption A2) so Android hardware-back from Review lands
 * on the Ballot Page, not a re-opened modal at the last question. "Learn about this candidate"
 * opens the in-place candidate InfoDialog with that candidate's authority-published detail.
 */
import React, {useCallback, useLayoutEffect, useState} from 'react';
import {Pressable, ScrollView, StyleSheet, Text, View} from 'react-native';
import {useNavigation, useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import type {NativeStackNavigationProp} from '@react-navigation/native-stack';
import {useTranslation} from 'react-i18next';
import FontAwesome6 from 'react-native-vector-icons/FontAwesome6';
import {useVoterApp} from '../../providers/VoterAppProvider';
import {useBallotSelection} from '../../providers/BallotSelectionProvider';
import {CandidateSelector, CandidateSelectorSkeleton} from '../../components/CandidateSelector';
import {InfoDialog} from '../../components/InfoDialog';
import {InfoDetails} from '../../components/InfoDetails';
import {readCandidateInfo} from '../../engines/info-read';
import {useInfoRead} from '../../hooks/useInfoRead';
import {globalStyles} from '../../theme/styles';
import {GhostText, INVISIBLE, SkeletonFill, SkeletonGroup, SkeletonText} from '../../components/Skeleton';
import {getLastLoadedBallot, useBallot} from '../../hooks/useBallot';
import type {VoteStackParamList} from '../../navigation/types';

type IndividualQuestionNavigationProp = NativeStackNavigationProp<
	VoteStackParamList,
	'IndividualQuestion'
>;

/** A first load has no ballot to go on: one vote-for-one office with three candidates. */
const PLACEHOLDER_OFFICE = {
	title: 'Office title',
	voteFor: 1,
	candidates: [
		{name: 'Candidate name', party: 'Party'},
		{name: 'Candidate name', party: 'Party'},
		{name: 'Candidate name', party: 'Party'},
	],
};

export default function IndividualQuestionScreen() {

	// D-06/SHELL-03: every screen routes through useVoterApp() — no inline fixture-module import.
	const {getBallot, getEngine, seededElectionId} = useVoterApp();
	const {
		currentQuestionIndex,
		selectionMap,
		toggleCandidate,
		goToPreviousQuestion,
		goToNextQuestion,
	} = useBallotSelection();
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('ballot');
	const {t: tCommon} = useTranslation('common');
	const navigation = useNavigation<IndividualQuestionNavigationProp>();
	// 42-REVIEW IN-01: shared live-guarded fetch-on-mount effect, extracted out of the screen.
	const {ballot, failed} = useBallot(getBallot);
	// The candidate whose "Learn about this candidate" dialog is open, or null when it is closed.
	const [candidateInfoId, setCandidateInfoId] = useState<string | null>(null);
	const loadCandidateInfo = useCallback(
		() =>
			candidateInfoId === null
				? Promise.reject(new Error('no candidate selected'))
				: readCandidateInfo({getEngine, fallbackElectionId: __DEV__ ? seededElectionId : undefined}, candidateInfoId),
		[getEngine, seededElectionId, candidateInfoId],
	);
	const candidateInfo = useInfoRead(candidateInfoId === null ? null : loadCandidateInfo);

	const offices = ballot?.offices ?? [];
	const office = offices[currentQuestionIndex];
	// Figma: the modal header shows the current office name, not a generic "Individual Question".
	// setOptions from the screen because the header title must track currentQuestionIndex (Pitfall 6).
	const officeTitle = office ? office.title : '';
	useLayoutEffect(() => {
		if (officeTitle) {
			navigation.setOptions({title: officeTitle});
		}
	}, [navigation, officeTitle]);

	if (!office && ballot === null && !failed) {
		// Still loading: the loaded layout below, block for block (same styles), for the office at this
		// index in the last ballot the app loaded -- so the same office lands without a pixel moving.
		const skeletonOffice = getLastLoadedBallot()?.offices[currentQuestionIndex] ?? PLACEHOLDER_OFFICE;
		const crumb = {fontSize: typeScale.caption.fontSize, lineHeight: typeScale.caption.lineHeight};
		const chevron = (
			<SkeletonFill style={null} radius={2}>
				<FontAwesome6 name="chevron-right" size={10} color={INVISIBLE} />
			</SkeletonFill>
		);
		return (
			<View style={[globalStyles.container, styles.screen, {backgroundColor: colors.background}]}>
				<SkeletonGroup testID="question-loading" label={tCommon('loading')} style={styles.screen}>
					<ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
						<View style={styles.breadcrumb}>
							<SkeletonText sample={tCommon('breadcrumb.home')} style={crumb} />
							{chevron}
							<SkeletonText sample={tCommon('breadcrumb.ballot')} style={crumb} />
							{chevron}
							<SkeletonText sample={skeletonOffice.title} style={{...crumb, fontFamily: fonts.medium.fontFamily, fontWeight: fonts.medium.fontWeight}} />
						</View>
						<SkeletonText
							testID="question-skeleton-heading"
							sample={t('voteForN', {n: skeletonOffice.voteFor})}
							style={{...StyleSheet.flatten(styles.heading), fontFamily: fonts.medium.fontFamily, fontWeight: fonts.medium.fontWeight, fontSize: typeScale.h4.fontSize, lineHeight: typeScale.h4.lineHeight}}
						/>
						<CandidateSelectorSkeleton candidates={skeletonOffice.candidates} voteFor={skeletonOffice.voteFor} learnLabel={t('learnAboutCandidate')} />
					</ScrollView>
					<View style={styles.footer}>
						{currentQuestionIndex !== 0 ? (
							<SkeletonFill style={[styles.footerButton, styles.previousButton, {borderColor: 'transparent'}]} radius={radii.pill}>
								<GhostText sample={t('previousCta')} style={styles.footerButtonLabel} />
							</SkeletonFill>
						) : null}
						<SkeletonFill style={styles.footerButton} radius={radii.pill}>
							<GhostText sample={t('nextCta')} style={styles.footerButtonLabel} />
						</SkeletonFill>
					</View>
				</SkeletonGroup>
			</View>
		);
	}

	if (!office) {
		// A failed read (or an out-of-range index) says so instead of staying blank.
		return (
			<View style={[globalStyles.container, styles.screen, {backgroundColor: colors.background}]}>
				{failed ? (
					<Text
						testID="question-ballot-unavailable"
						style={{color: colors.textSecondary, fontSize: typeScale.body.fontSize, lineHeight: typeScale.body.lineHeight}}>
						{t('ballotUnavailable')}
					</Text>
				) : null}
			</View>
		);
	}

	const isFirst = currentQuestionIndex === 0;
	const isLast = currentQuestionIndex === offices.length - 1;

	const handleNext = () => {
		if (isLast) {
			// replace(), not navigate() — see class-level doc comment / RESEARCH Assumption A2.
			navigation.replace('ReviewSubmit');
			return;
		}
		// 42-REVIEW WR-01: route through the provider's clamp-safe, functional-update
		// goToNextQuestion(offices) rather than a render-scope-read setCurrentQuestionIndex(...)
		// increment (stale-closure/double-fire footgun).
		goToNextQuestion(offices);
	};

	return (
		<View style={[globalStyles.container, styles.screen, {backgroundColor: colors.background}]}>
			<ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
				{/* Breadcrumb (Figma): Home › Ballot › {office} — Home to the Vote root, Ballot back
					out of this modal question. */}
				<View style={styles.breadcrumb}>
					<Pressable accessibilityRole="link" testID="question-breadcrumb-home" onPress={() => navigation.popToTop()} hitSlop={{top: 12, bottom: 12}}>
						<Text
							style={[
								styles.crumb,
								{
									color: colors.textSecondary,
									fontSize: typeScale.caption.fontSize,
									lineHeight: typeScale.caption.lineHeight,
								},
							]}>
							{tCommon('breadcrumb.home')}
						</Text>
					</Pressable>
					<FontAwesome6 name="chevron-right" size={10} color={colors.textSecondary} />
					<Pressable accessibilityRole="link" testID="question-breadcrumb-ballot" onPress={() => navigation.goBack()} hitSlop={{top: 12, bottom: 12}}>
						<Text
							style={[
								styles.crumb,
								{
									color: colors.textSecondary,
									fontSize: typeScale.caption.fontSize,
									lineHeight: typeScale.caption.lineHeight,
								},
							]}>
							{tCommon('breadcrumb.ballot')}
						</Text>
					</Pressable>
					<FontAwesome6 name="chevron-right" size={10} color={colors.textSecondary} />
					<Text
						style={[
							styles.crumb,
							{
								color: colors.text,
								fontFamily: fonts.medium.fontFamily,
								fontWeight: fonts.medium.fontWeight,
								fontSize: typeScale.caption.fontSize,
								lineHeight: typeScale.caption.lineHeight,
							},
						]}>
						{officeTitle}
					</Text>
				</View>

				<Text
					style={[
						styles.heading,
						{
							color: colors.text,
							fontFamily: fonts.medium.fontFamily,
							fontWeight: fonts.medium.fontWeight,
							fontSize: typeScale.h4.fontSize,
							lineHeight: typeScale.h4.lineHeight,
						},
					]}>
					{t('voteForN', {n: office.voteFor})}
				</Text>

				<CandidateSelector
					candidates={office.candidates.map(candidate => ({
						id: candidate.id,
						name: candidate.name,
						party: candidate.party,
					}))}
					selectedIds={selectionMap[office.id] ?? []}
					voteFor={office.voteFor}
					onToggle={candidateId => toggleCandidate(office.id, candidateId, office.voteFor)}
					learnLabel={t('learnAboutCandidate')}
					onLearnAboutCandidate={candidateId => setCandidateInfoId(candidateId)}
				/>
			</ScrollView>

			<View style={styles.footer}>
				{!isFirst && (
					<Pressable
						accessibilityRole="button"
						testID="question-previous"
						onPress={() => goToPreviousQuestion()}
						style={[
							styles.footerButton,
							styles.previousButton,
							{
								backgroundColor: colors.secondaryButtonSurface,
								borderColor: colors.primary,
								borderRadius: radii.pill,
							},
						]}>
						<Text style={[styles.footerButtonLabel, {color: colors.primary}]}>{t('previousCta')}</Text>
					</Pressable>
				)}
				<Pressable
					accessibilityRole="button"
					testID="question-next"
					onPress={handleNext}
					style={[styles.footerButton, {backgroundColor: colors.primary, borderRadius: radii.pill}]}>
					<Text style={[styles.footerButtonLabel, {color: colors.light}]}>{t(isLast ? 'reviewCta' : 'nextCta')}</Text>
				</Pressable>
			</View>

			<InfoDialog
				visible={candidateInfoId !== null}
				title={t('candidateInfo.title')}
				subtitle={t('candidateInfo.subtitle')}
				body={t('candidateInfo.body')}
				closeLabel={tCommon('close')}
				onClose={() => setCandidateInfoId(null)}>
				<InfoDetails
					testID="candidate-info-details"
					loading={candidateInfo.loading}
					failed={candidateInfo.failed}
					unavailableLabel={tCommon('info.unavailable')}
					rows={[
						{label: t('candidateInfo.name'), value: candidateInfo.data?.name},
						{label: t('candidateInfo.details'), value: candidateInfo.data?.details},
					]}
					link={
						candidateInfo.data?.infoURL
							? {label: tCommon('info.openLink'), url: candidateInfo.data.infoURL}
							: undefined
					}
				/>
			</InfoDialog>
		</View>
	);
}

const styles = StyleSheet.create({
	screen: {
		flex: 1,
	},
	scroll: {
		flex: 1,
	},
	scrollContent: {
		flexGrow: 1,
	},
	breadcrumb: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 8,
		marginBottom: 16,
	},
	crumb: {},
	heading: {
		marginBottom: 16, // md spacing token
	},
	footer: {
		marginTop: 24, // lg spacing token
		gap: 12,
	},
	footerButton: {
		minHeight: 48,
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
		paddingVertical: 14,
	},
	previousButton: {
		borderWidth: 1,
	},
	footerButtonLabel: {
		fontWeight: '600',
	},
});
