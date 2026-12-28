/**
 * RegisterPersonalScreen — Register form Step 1 · Personal (REG-03, Figma `2868:1522`). Full-bleed
 * (headerShown:false; the bottom tab bar is hidden across the whole form flow, see navigation/
 * index.tsx) so the register form reads as one continuous, un-interruptible process.
 *
 * Layout matches the Figma frame: an in-content RegisterFormHeader (back-arrow top-left, close
 * top-right, "Register" title + subtitle + step dots), then two grouped field cards
 * ({First, Last, DOB} and {Email, Phone}) with placeholder labels, then a full-width Continue.
 *
 * The questions are the election's own (`useRegistrationFormFields`, from its registration policy):
 * this step shows its name, date of birth, email and phone questions, each required or optional as
 * the policy says; an election with no policy gets all five, required. With none of them in the
 * policy the step is skipped.
 *
 * Fields bind write-through to the shared RegistrationDraftProvider (no local buffer). DOB is a
 * masked MM/DD/YYYY text field (the app has no date-picker package — DOB is its only date input).
 * Continue VALIDATES (required + email/phone/dob format) and only advances when the step is
 * valid, surfacing inline field errors otherwise.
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
import {globalStyles} from '../../theme/styles';
import {useRegistrationFormFields} from '../../hooks/useRegistrationFormFields';
import {RegistrationQuestionsNotice} from '../../components/RegistrationQuestionsNotice';
import {
	maskDateInput,
	validateFormFields,
	hasErrors,
	PERSONAL_FIELD_KINDS,
	type FieldError,
} from '../../utils/registrationForm';
import type {RegistrationDraftField} from '../../providers/RegistrationDraftProvider';
import type {RegistrationStackParamList} from '../../navigation/types';

type RegisterPersonalNavigationProp = NativeStackNavigationProp<
	RegistrationStackParamList,
	'RegisterPersonal'
>;

export default function RegisterPersonalScreen() {
	// D-06/SHELL-03 (no-inline-mock-imports gate) — token call, unused value is fine (Pitfall 1).
	useVoterApp();
	const {draft, updateField} = useRegistrationDraft();
	const navigation = useNavigation<RegisterPersonalNavigationProp>();
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('registration');
	const networkName = useNetworkName();
	const insets = useSafeAreaInsets();
	const keyboardInset = useKeyboardInset();

	const {fields, loaded, source, retry} = useRegistrationFormFields();
	const stepFields = fields.filter(f => PERSONAL_FIELD_KINDS.includes(f.kind));
	const fieldOf = (kind: RegistrationDraftField) =>
		stepFields.find(f => f.kind === kind);

	const [errors, setErrors] = useState<Record<string, FieldError | undefined>>(
		{},
	);

	// Errors are keyed by the policy's field name.
	const errText = (kind: RegistrationDraftField): string | undefined => {
		const field = fieldOf(kind);
		const err = field ? errors[field.fieldName] : undefined;
		return err ? t('form.errors.' + err) : undefined;
	};

	// Update a field and clear its error (re-validated on the next Continue attempt).
	const bind = (kind: RegistrationDraftField) => (v: string) => {
		updateField(kind, v);
		const name = fieldOf(kind)?.fieldName;
		if (name && errors[name]) setErrors(e => ({...e, [name]: undefined}));
	};

	// An election whose policy asks none of this step's questions skips straight to the next step.
	useEffect(() => {
		// Only for questions actually read (the election's own, or its defaults), never behind the notice.
		if ((source === 'election' || source === 'defaults') && stepFields.length === 0)
			navigation.replace('RegisterAddressParty');
	}, [source, stepFields.length, navigation]);

	const onContinue = () => {
		const errs = validateFormFields(stepFields, draft);
		setErrors(errs);
		if (!hasErrors(errs)) navigation.navigate('RegisterAddressParty');
	};

	const show = (kind: RegistrationDraftField) => fieldOf(kind) !== undefined;
	const hasNameGroup = show('firstName') || show('lastName') || show('dob');
	const hasContactGroup = show('email') || show('phone');


	// No election, or its questions could not be read: never show the default questions instead.
	if (source === 'no-election' || source === 'failed') {
		return (
			<RegistrationQuestionsNotice
				source={source}
				step={1}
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
					step={1}
					onBack={() => navigation.goBack()}
					onClose={() => navigation.popToTop()}
				/>

				<View style={styles.groups}>
					{hasNameGroup && (
						<FieldGroupCard>
							{show('firstName') && (
								<FieldRow
									testID="register-first-name"
									placeholder={t('form.firstName')}
									value={draft.firstName}
									onChangeText={bind('firstName')}
									autoCapitalize="words"
									error={errText('firstName')}
								/>
							)}
							{show('lastName') && (
								<FieldRow
									testID="register-last-name"
									placeholder={t('form.lastName')}
									value={draft.lastName}
									onChangeText={bind('lastName')}
									autoCapitalize="words"
									error={errText('lastName')}
								/>
							)}
							{show('dob') && (
								<FieldRow
									testID="register-dob"
									placeholder={t('form.dobPlaceholder')}
									value={draft.dob}
									onChangeText={v => bind('dob')(maskDateInput(v))}
									keyboardType="number-pad"
									maxLength={10}
									error={errText('dob')}
								/>
							)}
						</FieldGroupCard>
					)}

					{hasContactGroup && (
						<View style={hasNameGroup ? styles.groupGap : undefined}>
							<FieldGroupCard>
								{show('email') && (
									<FieldRow
										testID="register-email"
										placeholder={t('form.email')}
										value={draft.email}
										onChangeText={bind('email')}
										keyboardType="email-address"
										autoCapitalize="none"
										error={errText('email')}
									/>
								)}
								{show('phone') && (
									<FieldRow
										testID="register-phone"
										placeholder={t('form.phone')}
										value={draft.phone}
										onChangeText={bind('phone')}
										keyboardType="phone-pad"
										error={errText('phone')}
									/>
								)}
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
		marginTop: 24, // lg — space below the header/dots
	},
	groupGap: {
		marginTop: 16, // md — gap between the two field-group cards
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
