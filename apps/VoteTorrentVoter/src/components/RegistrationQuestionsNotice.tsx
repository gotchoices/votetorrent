/**
 * RegistrationQuestionsNotice — shown in place of a registration form step when the form must not be
 * shown: this phone has no election to register for, or the election's questions could not be read.
 * The form never falls back to the app's default questions in those cases, because the voter would
 * answer questions the election did not ask.
 */
import React from 'react';
import {Pressable, StyleSheet, Text, View} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import {useTranslation} from 'react-i18next';
import {useSafeAreaInsets} from 'react-native-safe-area-context';
import {RegisterFormHeader} from './RegisterFormHeader';
import {globalStyles} from '../theme/styles';
import type {RegistrationQuestionsSource} from '../hooks/useRegistrationFormFields';

export interface RegistrationQuestionsNoticeProps {
	source: Extract<RegistrationQuestionsSource, 'no-election' | 'failed'>;
	step: 1 | 2 | 3;
	onRetry: () => void;
	onBack: () => void;
	onClose: () => void;
}

export function RegistrationQuestionsNotice({
	source,
	step,
	onRetry,
	onBack,
	onClose,
}: RegistrationQuestionsNoticeProps) {
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('registration');
	const insets = useSafeAreaInsets();
	const noElection = source === 'no-election';
	return (
		<View
			testID={noElection ? 'register-form-no-election' : 'register-form-questions-failed'}
			style={[
				globalStyles.container,
				styles.screen,
				{
					backgroundColor: colors.background,
					paddingTop: insets.top + 16,
					paddingBottom: insets.bottom + 12,
				},
			]}>
			<RegisterFormHeader
				title={t('formHeaderTitle')}
				subtitle=""
				step={step}
				showSteps={false}
				onBack={onBack}
				onClose={onClose}
			/>
			<View style={styles.body}>
				<Text
					style={{
						color: colors.text,
						fontFamily: fonts.medium.fontFamily,
						fontWeight: fonts.medium.fontWeight,
						fontSize: typeScale.h4.fontSize,
						lineHeight: typeScale.h4.lineHeight,
					}}>
					{t(noElection ? 'form.noElectionTitle' : 'form.questionsFailedTitle')}
				</Text>
				<Text
					style={[
						styles.message,
						{
							color: colors.text,
							fontFamily: fonts.regular.fontFamily,
							fontSize: typeScale.body.fontSize,
							lineHeight: typeScale.body.lineHeight,
						},
					]}>
					{t(noElection ? 'form.noElectionBody' : 'form.questionsFailedBody')}
				</Text>
			</View>
			<Pressable
				accessibilityRole="button"
				testID="register-questions-retry"
				onPress={onRetry}
				style={[styles.cta, {backgroundColor: colors.primary, borderRadius: radii.pill}]}>
				<Text
					style={{
						color: colors.light,
						fontFamily: fonts.medium.fontFamily,
						fontWeight: fonts.medium.fontWeight,
						fontSize: typeScale.body.fontSize,
						textAlign: 'center',
					}}>
					{t('form.questionsRetry')}
				</Text>
			</Pressable>
		</View>
	);
}

const styles = StyleSheet.create({
	screen: {flex: 1},
	body: {flex: 1, marginTop: 24},
	message: {marginTop: 12},
	cta: {
		minHeight: 52,
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
		paddingVertical: 14,
	},
});
