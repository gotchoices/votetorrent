import {ExtendedTheme, useTheme} from '@react-navigation/native';
import React, {useEffect, useState} from 'react';
import type {INetworkEngine} from '@votetorrent/vote-core';
import {useApp} from '../../providers/AppProvider';
import {useTranslation} from 'react-i18next';
import {ScrollView, StyleSheet, View, Linking} from 'react-native';
import {ThemedText} from '../../components/ThemedText';
import {globalStyles} from '../../theme/styles';
import {CustomTextInput} from '../../components/CustomTextInput';
import {useKeyboardInset} from '../../hooks/useKeyboardInset';

export default function HostingScreen() {
	const {colors} = useTheme() as ExtendedTheme;
	const {t} = useTranslation();
	const keyboardInset = useKeyboardInset();
	const {getEngine} = useApp();
	// The same source as NetworkStatisticsScreen: serverCount is the network's relay list and
	// estimatedNodes is max(serverCount, live peer count). These rows used to be the literals 42
	// and 12, which testers read as real figures. A failed read shows "-", never a number.
	const [stats, setStats] = useState<{estimatedNodes: number; serverCount: number} | null>(null);
	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				const engine = await getEngine<INetworkEngine>('network');
				const s = await engine.getStatistics();
				if (!cancelled) setStats(s);
			} catch (error) {
				console.warn('[hosting] statistics unavailable:', error instanceof Error ? error.name : typeof error);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [getEngine]);

	const openInstructions = () => {
		Linking.openURL('https://votetorrent.org');
	};

	return (
		<View style={styles.container}>
			<ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{paddingBottom: keyboardInset}}>
				<View style={styles.section}>
					<ThemedText type="title" style={styles.sectionTitle}>
						{t('statistics')}
					</ThemedText>
					<View style={styles.statRow}>
						<ThemedText type="defaultSemiBold">{t('estimatedNodes')}</ThemedText>
						<ThemedText type="defaultSemiBold" testID="hosting-estimated-nodes">{stats?.estimatedNodes ?? '-'}</ThemedText>
					</View>
					<View style={styles.statRow}>
						<ThemedText type="defaultSemiBold">{t('estimatedServers')}</ThemedText>
						<ThemedText type="defaultSemiBold" testID="hosting-server-count">{stats?.serverCount ?? '-'}</ThemedText>
					</View>
				</View>

				<View style={styles.sectionTitle}>
					<ThemedText type="defaultSemiBold">{t('addServersToThisNetwork')}</ThemedText>
				</View>

				<View style={styles.section}>
					<ThemedText type="title" style={styles.sectionTitle}>
						{t('hostMyOwn')}
					</ThemedText>
					<CustomTextInput
						title={t('configuration')}
						placeholder={t('serverConfigurationPlaceholder')}
						icon="share-nodes"
					/>
					<ThemedText style={styles.instructionsText}>
						{t('seeInstructions')}{' '}
						<ThemedText type="link" onPress={openInstructions}>
							{t('votetorrentInstructions')}
						</ThemedText>{' '}
						{t('forConfiguringAServer')}
					</ThemedText>
				</View>
			</ScrollView>
		</View>
	);
}

const localStyles = StyleSheet.create({
	statRow: {
		flexDirection: 'row',
		justifyContent: 'space-between',
		alignItems: 'center',
		marginBottom: 8
	},
	fieldLabel: {
		marginBottom: 8
	},
	inputContainer: {
		flexDirection: 'row',
		alignItems: 'flex-start',
		gap: 8
	},
	input: {
		flex: 1,
		padding: 16,
		borderRadius: 32,
		fontSize: 16,
		borderWidth: 1,
		textAlignVertical: 'top'
	},
	shareButton: {
		padding: 16
	},
	instructionsText: {
		marginTop: 8
	}
});

const styles = {...globalStyles, ...localStyles};
