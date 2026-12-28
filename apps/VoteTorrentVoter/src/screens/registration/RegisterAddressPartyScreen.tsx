/**
 * RegisterAddressPartyScreen — Register form Step 2 · Address + Party (REG-03, Figma `2891:1542`).
 * Full-bleed (headerShown:false, tab bar hidden). Matches the Figma frame: RegisterFormHeader,
 * one grouped card of the three address lines, then "Select Your Party" as a DROPDOWN (not chips),
 * then a full-width Continue. The old footer Back button is gone — Back is the header arrow.
 *
 * The questions are the election's own (`useRegistrationFormFields`, from its registration policy):
 * the address lines, the district, the party and any field the authority added (a plain text answer
 * under its policy name), each required or optional as the policy says. An election with no policy
 * gets the three address lines (line 1 required) and the party (required). With none of these in the
 * policy the step is skipped.
 *
 * Fields bind write-through to the shared RegistrationDraftProvider. Party stores the stable KEY.
 * Continue validates and only advances when valid.
 */
import React, {useEffect, useState} from 'react';
import {Pressable, ScrollView, StyleSheet, Text, View} from 'react-native';
import {useNavigation, useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import type {NativeStackNavigationProp} from '@react-navigation/native-stack';
import {useTranslation} from 'react-i18next';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {useVoterApp} from '../../providers/VoterAppProvider';
import {useNetworkName} from '../../hooks/useNetworkName';
import {useRegistrationDraft} from '../../providers/RegistrationDraftProvider';
import {useKeyboardInset} from '../../hooks/useKeyboardInset';
import {RegisterFormHeader} from '../../components/RegisterFormHeader';
import {FieldGroupCard, FieldRow} from '../../components/FieldGroup';
import {PartyDropdown} from '../../components/PartyDropdown';
import type {PartyOption} from '../../components/PartyDropdown';
import {globalStyles} from '../../theme/styles';
import {useRegistrationFormFields} from '../../hooks/useRegistrationFormFields';
import {RegistrationQuestionsNotice} from '../../components/RegistrationQuestionsNotice';
import {
	validateFormFields,
	hasErrors,
	PERSONAL_FIELD_KINDS,
	type FieldError,
} from '../../utils/registrationForm';
import type {RegistrationStackParamList} from '../../navigation/types';

type RegisterAddressPartyNavigationProp = NativeStackNavigationProp<
	RegistrationStackParamList,
	'RegisterAddressParty'
>;

export default function RegisterAddressPartyScreen() {
	// D-06/SHELL-03 (no-inline-mock-imports gate) — token call, unused value is fine (Pitfall 1).
	useVoterApp();
	const {draft, updateField, updateExtraField} = useRegistrationDraft();
	const navigation = useNavigation<RegisterAddressPartyNavigationProp>();
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('registration');
	const networkName = useNetworkName();
	const insets = useSafeAreaInsets();
	const keyboardInset = useKeyboardInset();

	const {fields, loaded, source, retry} = useRegistrationFormFields();
	const stepFields = fields.filter(f => !PERSONAL_FIELD_KINDS.includes(f.kind));
	const fieldOf = (kind: string) => stepFields.find(f => f.kind === kind);
	const show = (kind: string) => fieldOf(kind) !== undefined;
	const customFields = stepFields.filter(f => f.kind === 'custom');
	const hasAddressGroup =
		show('addressLine1') || show('addressLine2') || show('addressLine3');

	// Errors are keyed by the policy's field name.
	const [errors, setErrors] = useState<Record<string, FieldError | undefined>>(
		{},
	);
	const errOf = (fieldName: string | undefined): string | undefined => {
		const err = fieldName ? errors[fieldName] : undefined;
		return err ? t('form.errors.' + err) : undefined;
	};
	const errText = (kind: string): string | undefined =>
		errOf(fieldOf(kind)?.fieldName);
	const clearError = (fieldName: string | undefined) => {
		if (fieldName && errors[fieldName])
			setErrors(e => ({...e, [fieldName]: undefined}));
	};

	// An election whose policy asks none of this step's questions skips straight to the review.
	useEffect(() => {
		// Only for questions actually read (the election's own, or its defaults), never behind the notice.
		if ((source === 'election' || source === 'defaults') && stepFields.length === 0)
			navigation.replace('RegisterConfirm');
	}, [source, stepFields.length, navigation]);

	const partyOptions: PartyOption[] = [
		{key: 'democratic', label: t('form.party.democratic')},
		{key: 'republican', label: t('form.party.republican')},
		{key: 'independent', label: t('form.party.independent')},
		{key: 'other', label: t('form.party.other')},
	];

	const onContinue = () => {
		const errs = validateFormFields(stepFields, draft);
		setErrors(errs);
		if (!hasErrors(errs)) navigation.navigate('RegisterConfirm');
	};


	// No election, or its questions could not be read: never show the default questions instead.
	if (source === 'no-election' || source === 'failed') {
		return (
			<RegistrationQuestionsNotice
				source={source}
				step={2}
				onRetry={retry}
				onBack={() => navigation.goBack()}
				onClose={() => navigation.popToTop()}
			/>
		);
	}
	return (
		<View
			style={[
				globalStyles.container,
				styles.screen,
				{
					backgroundColor: colors.background,
					paddingTop: insets.top + 16,
					// Under Android's forced edge-to-edge the IME does not resize the window, so
					// pad past it ourselves — this is what lets the ScrollView scroll and keeps the
					// pinned Continue CTA above the keyboard. Added to the safe-area inset, not
					// max'd with it: the reported height stops at the navigation bar. See
					// useKeyboardInset.
					paddingBottom: insets.bottom + 12 + keyboardInset,
				},
			]}>
			<ScrollView
				testID={loaded ? 'register-form-ready' : 'register-form-loading'}
				style={styles.scroll}
				contentContainerStyle={styles.scrollContent}>
				<RegisterFormHeader
					title={t('formHeaderTitle')}
					subtitle={t('form.sectionTitle', {network: networkName})}
					step={2}
					onBack={() => navigation.goBack()}
					onClose={() => navigation.popToTop()}
				/>

				<View style={styles.groups}>
					{hasAddressGroup && (
						<FieldGroupCard>
							{show('addressLine1') && (
								<FieldRow
									testID="register-address-1"
									placeholder={t('form.addressLine1')}
									value={draft.addressLine1}
									onChangeText={v => {
										updateField('addressLine1', v);
										clearError(fieldOf('addressLine1')?.fieldName);
									}}
									error={errText('addressLine1')}
								/>
							)}
							{show('addressLine2') && (
								<FieldRow
									testID="register-address-2"
									placeholder={t('form.addressLine2')}
									value={draft.addressLine2}
									onChangeText={v => {
										updateField('addressLine2', v);
										clearError(fieldOf('addressLine2')?.fieldName);
									}}
									error={errText('addressLine2')}
								/>
							)}
							{show('addressLine3') && (
								<FieldRow
									testID="register-address-3"
									placeholder={t('form.addressLine3')}
									value={draft.addressLine3}
									onChangeText={v => {
										updateField('addressLine3', v);
										clearError(fieldOf('addressLine3')?.fieldName);
									}}
									error={errText('addressLine3')}
								/>
							)}
						</FieldGroupCard>
					)}

					{show('district') && (
						<View style={hasAddressGroup ? styles.groupGap : undefined}>
							<FieldGroupCard>
								<FieldRow
									testID="register-district"
									placeholder={t('form.district')}
									value={draft.district}
									onChangeText={v => {
										updateField('district', v);
										clearError(fieldOf('district')?.fieldName);
									}}
									error={errText('district')}
								/>
							</FieldGroupCard>
						</View>
					)}

					{show('party') && (
						<View style={styles.groupGap}>
							<PartyDropdown
								testID="register-party"
								options={partyOptions}
								value={draft.party}
								placeholder={t('form.selectParty')}
								onChange={v => {
									updateField('party', v);
									clearError(fieldOf('party')?.fieldName);
								}}
								error={errText('party')}
							/>
						</View>
					)}

					{customFields.length > 0 && (
						<View style={styles.groupGap}>
							<FieldGroupCard>
								{customFields.map(field => (
									<FieldRow
										key={field.fieldName}
										testID={`register-extra-${field.fieldName}`}
										placeholder={
											field.required
												? field.fieldName
												: t('form.optionalField', {name: field.fieldName})
										}
										value={draft.extraFields[field.fieldName] ?? ''}
										onChangeText={v => {
											updateExtraField(field.fieldName, v);
											clearError(field.fieldName);
										}}
										error={errOf(field.fieldName)}
									/>
								))}
							</FieldGroupCard>
						</View>
					)}
				</View>
			</ScrollView>

			<View style={styles.footer}>
				<Pressable
					accessibilityRole="button"
					testID="register-continue"
					onPress={onContinue}
					style={[
						styles.cta,
						{backgroundColor: colors.primary, borderRadius: radii.pill},
					]}>
					<Text
						style={[
							styles.ctaLabel,
							{
								color: colors.light,
								fontFamily: fonts.medium.fontFamily,
								fontWeight: fonts.medium.fontWeight,
								fontSize: typeScale.body.fontSize,
							},
						]}>
						{t('form.continueCta')}
					</Text>
				</Pressable>
			</View>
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
	groups: {
		marginTop: 24,
	},
	groupGap: {
		marginTop: 16,
	},
	footer: {
		paddingTop: 16,
	},
	cta: {
		minHeight: 52,
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
		paddingVertical: 14,
	},
	ctaLabel: {
		textAlign: 'center',
	},
});
