/**
 * RegistrationCard (REG-01/REG-05) — the not-registered / registered card, restyled to the Figma
 * frames: a RED card for not-registered and a GREEN card for registered (both white text), with a
 * yellow "Valid through" badge on the registered card and a separate light-grey "Update
 * registration" card below it (blue CTA). Brand fills come from theme tokens (registerNegative /
 * registerPositive / validBadge).
 *
 * Pure presentational (props + callbacks) — no useVoterApp()/useNavigation(). The registered
 * identity line is interpolated from `draft`; the valid-through badge is FROZEN from `registeredAt`
 * via computeValidThrough (parses once, +1 year — never drifts as "today + 1 year" would).
 */
import React from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import {useTranslation} from 'react-i18next';
import FontAwesome6 from 'react-native-vector-icons/FontAwesome6';
import {GhostText, INVISIBLE, SkeletonFill, SkeletonText} from './Skeleton';
import {globalStyles} from '../theme/styles';
import type {RegistrationDraft} from '../providers/RegistrationDraftProvider';

export interface RegistrationCardProps {
	isRegistered: boolean;
	/** Not registered yet, but a request is waiting for the election office: changes only the words. */
	pending?: boolean;
	draft: RegistrationDraft;
	registeredAt: string | null;
	/** The open network's name (`useNetworkName`); the `common:networkName` copy when omitted. */
	networkName?: string;
	onRegisterNow?: () => void;
	onUpdateRegistration?: () => void;
	onHelp?: () => void;
}

/** Parses `registeredAt`, adds 1 year, formats `MM/DD/YY`. Frozen from the passed value. */
export function computeValidThrough(registeredAt: string | null): string {
	if (!registeredAt) {
		return '';
	}
	const validThrough = new Date(registeredAt);
	if (Number.isNaN(validThrough.getTime())) {
		return '';
	}
	validThrough.setFullYear(validThrough.getFullYear() + 1);
	const mm = String(validThrough.getMonth() + 1).padStart(2, '0');
	const dd = String(validThrough.getDate()).padStart(2, '0');
	const yy = String(validThrough.getFullYear()).slice(-2);
	return `${mm}/${dd}/${yy}`;
}

export function RegistrationCard({
	isRegistered,
	pending = false,
	draft,
	registeredAt,
	networkName,
	onRegisterNow,
	onUpdateRegistration,
	onHelp,
}: RegistrationCardProps) {
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('registration');
	const network = networkName ?? t('networkName', {ns: 'common'});

	if (!isRegistered) {
		return (
			<View style={[globalStyles.cardSurface, styles.brandCard, {backgroundColor: colors.registerNegative}]}>
				<Text
					style={[
						styles.heading,
						{
							color: colors.light,
							fontFamily: fonts.semibold.fontFamily,
							fontWeight: fonts.semibold.fontWeight,
							fontSize: typeScale.h2.fontSize,
							lineHeight: typeScale.h2.lineHeight,
						},
					]}>
					{t(pending ? 'notRegistered.pendingHeading' : 'notRegistered.heading')}
				</Text>
				<Text
					style={[
						styles.body,
						{
							color: colors.light,
							fontFamily: fonts.regular.fontFamily,
							fontWeight: fonts.regular.fontWeight,
							fontSize: typeScale.body.fontSize,
							lineHeight: typeScale.body.lineHeight,
						},
					]}>
					{t(pending ? 'notRegistered.pendingBody' : 'notRegistered.body', {network})}{' '}
					<Text testID="registration-card-help" onPress={onHelp} accessibilityRole="button" accessibilityLabel={t('info.howHeading')}>
						<FontAwesome6 name="circle-question" size={15} color={colors.light} />
					</Text>
				</Text>
				<Pressable
					accessibilityRole="button"
					testID="registration-card-register-now"
					onPress={onRegisterNow}
					style={[styles.actionButton, styles.translucentButton, {borderRadius: radii.pill}]}>
					<Text
						style={[
							styles.actionLabel,
							{color: colors.light, fontFamily: fonts.semibold.fontFamily, fontWeight: fonts.semibold.fontWeight},
						]}>
						{t('notRegistered.cta')}
					</Text>
				</Pressable>
			</View>
		);
	}

	const fullName = `${draft.firstName} ${draft.lastName}`.trim();
	const validThrough = computeValidThrough(registeredAt);
	const partyLabel = draft.party ? t('form.party.' + draft.party) : '';
	// Only render the identity line once the draft carries real data — otherwise the
	// interpolated template collapses to a stray ": " separator (e.g. the dev toggle,
	// which flips isRegistered without populating a draft).
	const hasIdentity = fullName.length > 0 || partyLabel.length > 0 || draft.dob.length > 0;

	return (
		<View>
			<View style={[globalStyles.cardSurface, styles.brandCard, {backgroundColor: colors.registerPositive}]}>
				<Text
					style={[
						styles.heading,
						{
							color: colors.light,
							fontFamily: fonts.semibold.fontFamily,
							fontWeight: fonts.semibold.fontWeight,
							fontSize: typeScale.h2.fontSize,
							lineHeight: typeScale.h2.lineHeight,
						},
					]}>
					{t('registered.heading')}
				</Text>
				<Text
					style={[
						styles.body,
						{
							color: colors.light,
							fontFamily: fonts.regular.fontFamily,
							fontWeight: fonts.regular.fontWeight,
							fontSize: typeScale.body.fontSize,
							lineHeight: typeScale.body.lineHeight,
						},
					]}>
					{t('registered.body', {network})}
				</Text>
				{hasIdentity ? (
					<Text
						testID="registration-card-identity-line"
						style={[
							styles.identityLine,
							{
								color: colors.light,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{t('registered.identityLine', {fullName, party: partyLabel, dob: draft.dob})}
					</Text>
				) : null}
				{/* A registration approved on the device has no registeredAt here, so there is no date to show:
				    the badge is left out rather than reading "Valid through" with nothing after it. */}
				{validThrough ? (
					<View
						style={[
							styles.validThroughBadge,
							{backgroundColor: colors.validBadge, borderRadius: radii.pill},
						]}>
						<Text
							testID="registration-card-valid-through"
							style={[
								styles.validThroughText,
								{
									color: colors.light,
									fontFamily: fonts.semibold.fontFamily,
									fontWeight: fonts.semibold.fontWeight,
									fontSize: typeScale.captionSmall.fontSize,
									lineHeight: typeScale.captionSmall.lineHeight,
								},
							]}>
							{t('registered.validThrough', {validThrough})}
						</Text>
					</View>
				) : null}
			</View>

			<View style={[globalStyles.cardSurface, styles.updateBlock, {backgroundColor: colors.card}]}>
				<View style={styles.updatePromptRow}>
					<Pressable accessibilityRole="button" testID="registration-card-help" onPress={onHelp} hitSlop={11} accessibilityLabel={t('info.howHeading')}>
						<FontAwesome6 name="circle-question" size={22} color={colors.text} />
					</Pressable>
					<Text
						style={[
							styles.updatePrompt,
							{
								color: colors.text,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{t('registered.updatePrompt')}
					</Text>
				</View>
				<Pressable
					accessibilityRole="button"
					testID="registration-card-update"
					onPress={onUpdateRegistration}
					style={[styles.actionButton, {backgroundColor: colors.primary, borderRadius: radii.pill}]}>
					<Text
						style={[
							styles.actionLabel,
							{color: colors.light, fontFamily: fonts.semibold.fontFamily, fontWeight: fonts.semibold.fontWeight},
						]}>
						{t('registered.updateCta')}
					</Text>
				</Pressable>
			</View>
		</View>
	);
}

/**
 * The card's loading placeholder: the same shells, paddings and rows as the card in the given state
 * (the last state this screen showed; not-registered on a first load), on the neutral card surface --
 * the brand red/green would claim a status that is not known yet. Fixed copy sizes every block, so
 * the placeholder for the same state lines up exactly with the loaded card. The registered state's
 * identity line and valid-through badge depend on data the placeholder cannot know and are omitted.
 */
export function RegistrationCardSkeleton({isRegistered, networkName}: {isRegistered: boolean; networkName?: string}) {
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('registration');
	const network = networkName ?? t('networkName', {ns: 'common'});
	const flat = (style: unknown) => StyleSheet.flatten(style as never) as object;
	const heading = {...flat(styles.heading), fontFamily: fonts.semibold.fontFamily, fontWeight: fonts.semibold.fontWeight, fontSize: typeScale.h2.fontSize, lineHeight: typeScale.h2.lineHeight};
	const body = {fontFamily: fonts.regular.fontFamily, fontWeight: fonts.regular.fontWeight, fontSize: typeScale.body.fontSize, lineHeight: typeScale.body.lineHeight};
	const label = [styles.actionLabel, {fontFamily: fonts.semibold.fontFamily, fontWeight: fonts.semibold.fontWeight}];

	if (!isRegistered) {
		return (
			<View testID="registration-card-skeleton" style={[globalStyles.cardSurface, styles.brandCard, {backgroundColor: colors.card}]}>
				<SkeletonText testID="registration-card-skeleton-heading" sample={t('notRegistered.heading')} style={heading} />
				<SkeletonText testID="registration-card-skeleton-body" sample="" style={{...flat(styles.body), ...body}}>
					{t('notRegistered.body', {network})}{' '}
					<Text>
						<FontAwesome6 name="circle-question" size={15} color={INVISIBLE} />
					</Text>
				</SkeletonText>
				<SkeletonFill testID="registration-card-skeleton-cta" style={styles.actionButton} radius={radii.pill}>
					<GhostText sample={t('notRegistered.cta')} style={label} />
				</SkeletonFill>
			</View>
		);
	}

	return (
		<View testID="registration-card-skeleton">
			<View style={[globalStyles.cardSurface, styles.brandCard, {backgroundColor: colors.card}]}>
				<SkeletonText sample={t('registered.heading')} style={heading} />
				<SkeletonText sample={t('registered.body', {network})} style={{...flat(styles.body), ...body}} />
			</View>
			<View style={[globalStyles.cardSurface, styles.updateBlock, {backgroundColor: colors.card}]}>
				<View style={styles.updatePromptRow}>
					<SkeletonFill style={null} radius={11}>
						<FontAwesome6 name="circle-question" size={22} color={INVISIBLE} />
					</SkeletonFill>
					<SkeletonText sample={t('registered.updatePrompt')} style={{...flat(styles.updatePrompt), ...body}} />
				</View>
				<SkeletonFill style={styles.actionButton} radius={radii.pill}>
					<GhostText sample={t('registered.updateCta')} style={label} />
				</SkeletonFill>
			</View>
		</View>
	);
}

export default RegistrationCard;

const styles = StyleSheet.create({
	// A solid coloured card separates itself: no hairline. Padding is the shared card's 16.
	brandCard: {
		borderWidth: 0,
	},
	heading: {
		marginBottom: 8,
	},
	body: {
		marginTop: 8,
	},
	identityLine: {
		marginTop: 16,
	},
	validThroughBadge: {
		marginTop: 16,
		alignSelf: 'flex-end',
		paddingVertical: 4,
		paddingHorizontal: 12,
	},
	validThroughText: {},
	// An ordinary card: the shared shell's margin gives the same 12 gap as between any two cards.
	updateBlock: {},
	updatePromptRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
	},
	updatePrompt: {
		flex: 1,
	},
	translucentButton: {
		backgroundColor: 'rgba(255, 255, 255, 0.25)',
	},
	actionButton: {
		marginTop: 16,
		minHeight: 48,
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
		paddingVertical: 12,
	},
	actionLabel: {
		textAlign: 'center',
		fontSize: 16,
		lineHeight: 24,
	},
});
