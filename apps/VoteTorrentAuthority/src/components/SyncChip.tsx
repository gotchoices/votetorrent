import React from 'react';
import {Alert, Pressable, StyleSheet} from 'react-native';
import FontAwesome6 from 'react-native-vector-icons/FontAwesome6';
import {useTranslation} from 'react-i18next';
import {ExtendedTheme, useTheme} from '@react-navigation/native';
import {ThemedText} from './ThemedText';
import {useCadreNode} from '../providers/CadreNodeProvider';
import {useUnsharedCommitCount} from '../hooks/useCommitShare';
import {useNetworkReach} from '../providers/network-reach-context';

/**
 * SyncChip — P2P-07 + D-14 config-fault precedence (56-10)
 *
 * A single, global, non-interactive chip that reflects the CadreNode fabric
 * sync state. State is read from useCadreNode() — it arrives via CadreNode
 * events registered in CadreNodeProvider (D-10: event-driven, NO polling /
 * NO setInterval here). Display-only: no onPress, no privileged action gated
 * on the state (T-22-11 accepted).
 *
 * State → presentation (configFault takes precedence over syncState — a
 * bootstrap-configuration fault is a DIFFERENT condition from being offline:
 * offline means peers were unreachable, a fault means the app was never told
 * which peers to reach):
 *   configFault != null → orange 'triangle-exclamation' icon + Not configured label
 *   'connected'         → green  'wifi'                 icon + Connected label
 *   'syncing'           → orange 'rotate'                icon + Syncing label
 *   'offline'           → red    'link-slash'            icon + Offline label
 *   unshared > 0        → orange 'cloud-arrow-up'        icon + Not shared: N label
 *     (after configFault and 'offline', before 'syncing'/'connected': N writes on this phone that
 *     no other member holds yet -- todo 2026-09-11-optimystic-commit-success-hides-unresolvable-cohort)
 *
 * Note: icon names must exist in the FontAwesome6 *Free* glyphmap — 'wifi-slash'
 * is Pro-only and renders as a tofu "?" glyph, so 'link-slash' is used for offline;
 * 'triangle-exclamation' is confirmed present in the Free solid set.
 */
export function SyncChip() {
	const {colors} = useTheme() as ExtendedTheme;
	const {t} = useTranslation();
	const {syncState: nodeSyncState, configFault} = useCadreNode();
	const unshared = useUnsharedCommitCount();
	// The node's 'connected' means it STARTED (cadre-core's control:connected), not that it reaches anyone.
	// When the phone has had no connection at all (NetworkReachProvider, run 2026-12-08), the chip says
	// Offline too, so it never reads "Connected" under the offline banner.
	const syncState = useNetworkReach() === 'offline' ? 'offline' : nodeSyncState;

	const presentation = configFault
		? {icon: 'triangle-exclamation', color: colors.warning, textColor: colors.warningText, label: t('syncNotConfigured'), explain: t('syncExplainNotConfigured')}
		: syncState !== 'offline' && unshared > 0
		? {icon: 'cloud-arrow-up', color: colors.warning, textColor: colors.warningText, label: t('syncUnshared', {count: unshared}), explain: t('syncExplainUnshared', {count: unshared})}
		: {
				connected: {icon: 'wifi', color: colors.success, textColor: colors.success, label: t('syncConnected'), explain: t('syncExplainConnected')},
				syncing: {icon: 'rotate', color: colors.warning, textColor: colors.warningText, label: t('syncSyncing'), explain: t('syncExplainSyncing')},
				offline: {icon: 'link-slash', color: colors.error, textColor: colors.error, label: t('syncOffline'), explain: t('syncExplainOffline')},
			}[syncState];

	// Tapping explains the state (testers asked what "Not shared: 12" means). Still display-only:
	// the explanation offers no action, so nothing privileged is gated on this chip (T-22-11).
	return (
		<Pressable
			testID="sync-chip"
			accessibilityRole="button"
			accessibilityLabel={presentation.label}
			accessibilityHint={t('syncExplainHint')}
			hitSlop={{top: 6, bottom: 6}}
			onPress={() => Alert.alert(presentation.label, presentation.explain)}
			style={[styles.chip, {backgroundColor: colors.card}]}>
			<FontAwesome6 name={presentation.icon} size={14} color={presentation.color} />
			<ThemedText type="small" numberOfLines={1} style={{color: presentation.textColor ?? presentation.color}}>
				{presentation.label}
			</ThemedText>
		</Pressable>
	);
}

const styles = StyleSheet.create({
	chip: {
		flexDirection: 'row',
		alignItems: 'center',
		height: 32,
		paddingHorizontal: 12,
		borderRadius: 16,
		alignSelf: 'flex-start',
		gap: 8,
	},
});
