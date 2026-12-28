/**
 * IdentityRecoveryView — shown when the voter identity record on this phone can no longer be
 * unwrapped (lost wrap key, tag mismatch, key mismatch). Explains the situation in plain words and
 * offers a DELIBERATE, confirmed way forward: create a new identity. Nothing is recovered; the new
 * identity is a new device as far as the protocol is concerned.
 *
 * Rendered by `VoterAppProvider` outside any navigation container, so it takes its colours from
 * theme/bootColors.ts (no navigation theme hook). Copy lives in the 'common' namespace under `bootError.*`; no engine text is shown.
 */
import React, {useCallback, useState} from 'react';
import {ActivityIndicator, Text, TouchableOpacity, View} from 'react-native';
import {useTranslation} from 'react-i18next';
import {bootPrimaryButton, bootSecondaryButton, useBootColors} from '../theme/bootColors';

export interface IdentityRecoveryViewProps {
	onCreateNewIdentity: () => Promise<void>;
	onRetry: () => void;
}


export function IdentityRecoveryView({onCreateNewIdentity, onRetry}: IdentityRecoveryViewProps) {
	const {t} = useTranslation('common');
	const colors = useBootColors();
	const primary = bootPrimaryButton(colors);
	const secondary = bootSecondaryButton(colors);
	const body = {marginBottom: 16, textAlign: 'center', color: colors.text} as const;
	const [confirming, setConfirming] = useState(false);
	const [busy, setBusy] = useState(false);
	const [failed, setFailed] = useState(false);

	const confirm = useCallback(async () => {
		setBusy(true);
		setFailed(false);
		try {
			await onCreateNewIdentity();
		} catch {
			// The error text is deliberately not shown (translated copy only).
			setFailed(true);
			setConfirming(false);
			setBusy(false);
		}
	}, [onCreateNewIdentity]);

	return (
		<View testID="identity-recovery-view" style={{flex: 1, justifyContent: 'center', alignItems: 'center', padding: 24, backgroundColor: colors.background}}>
			<Text accessibilityRole="header" style={{fontSize: 18, fontWeight: '600', marginBottom: 12, textAlign: 'center', color: colors.text}}>
				{t('bootError.identityLost.title')}
			</Text>
			<Text style={body}>{t('bootError.identityLost.body')}</Text>
			{failed && (
				<Text testID="identity-recovery-failed" accessibilityRole="alert" style={[body, {color: colors.error}]}>
					{t('bootError.identityLost.replaceFailed')}
				</Text>
			)}
			{busy ? (
				<ActivityIndicator size="large" color={colors.primary} />
			) : confirming ? (
				<>
					<Text style={body}>{t('bootError.identityLost.confirmBody')}</Text>
					<TouchableOpacity testID="identity-recovery-confirm" accessibilityRole="button" onPress={confirm} style={primary}>
						<Text style={{color: colors.light, fontWeight: '600'}}>{t('bootError.identityLost.confirm')}</Text>
					</TouchableOpacity>
					<TouchableOpacity
						testID="identity-recovery-cancel"
						accessibilityRole="button"
						onPress={() => setConfirming(false)}
						style={secondary}>
						<Text style={{color: colors.primary, fontWeight: '600'}}>{t('bootError.identityLost.cancel')}</Text>
					</TouchableOpacity>
				</>
			) : (
				<>
					<TouchableOpacity
						testID="identity-recovery-create"
						accessibilityRole="button"
						onPress={() => setConfirming(true)}
						style={primary}>
						<Text style={{color: colors.light, fontWeight: '600'}}>{t('bootError.identityLost.create')}</Text>
					</TouchableOpacity>
					{failed && (
						<TouchableOpacity testID="identity-recovery-retry" accessibilityRole="button" onPress={onRetry} style={secondary}>
							<Text style={{color: colors.primary, fontWeight: '600'}}>{t('bootError.tryAgain')}</Text>
						</TouchableOpacity>
					)}
				</>
			)}
		</View>
	);
}

export default IdentityRecoveryView;
