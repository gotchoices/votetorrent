/**
 * RegistrationScreen — Registration tab root. Renders the branded blue NetworkHeader (Figma) then
 * the not-registered / registered RegistrationCard, reading draft from useRegistrationDraft().
 * Card callbacks map to navigation: Register now -> DeviceAttestation, Update registration ->
 * RegisterPersonal (in update mode, engines/registration-intent.ts: Confirmation then sends the new details
 * as an update of the same registrant, never the key-replacing ceremony), (?) help -> RegistrationInfo.
 *
 * UAT 65 gap 5 / D-100: the card now reads the authoritative registration status
 * (`resolveRegistrationStatus`, the Association row for this device's key) on every focus, so a
 * device the election office has approved shows the registered card without any in-session action.
 * The session-only `isRegistered`/`registeredAt` state from Phase 44-07 remains as the __DEV__
 * toggle's override for manual QA: once toggled in this session it wins over the engine read. An
 * engine-derived registration carries no date, so `registeredAt` stays null (the card handles it).
 *
 * headerShown:false for RegistrationHome (navigation/index.tsx) — NetworkHeader replaces the plain
 * native header. A __DEV__-gated isRegistered toggle is kept for manual QA (compiled out of release).
 *
 * Phase 62 Plan 28 (D-40/D-45) addition: below the card, a `useFocusEffect`-driven read of
 * `resolveRegistrationCodeAvailability` offers 'available' -> the show-again link (re-resolves
 * fresh on tap, never cached — 59 D-23), 'not-registered' -> `newDevice.entryLink` into
 * `ContinueOnAnotherDevice`, 'not-sent'/'not-holder'/'unavailable' -> the code-unavailable notice,
 * and an unsettled read (null) -> a distinct "checking" line, so "still loading" is never visually
 * identical to "settled with nothing to show" (UAT 62 test 14: a settled 'unavailable' rendered
 * nothing and read as a hang).
 * Known limitation: the code read is independent of the __DEV__ toggle override above, so a
 * toggled-off approved device can show the not-registered card alongside "Show my registration code".
 *
 * Run 2026-12-08 finding 11: Register now first asks `findCompletedRegistrationAtRisk` whether this phone
 * already finished registering for the current election with the voting key it still holds. If it did,
 * the card gives way to `AlreadyRegisteredNotice` (Refresh first, "Register again" second) instead of
 * navigating, because the very next screen, DeviceAttestation, calls `provisionDeviceKey()`, which on
 * Android replaces that key and orphans the association the office already approved. Only the explicit
 * "Register again" clears the record and goes on to DeviceAttestation. A blur dismisses the notice.
 */
import React, {useCallback, useRef, useState} from 'react';
import {Pressable, ScrollView, StyleSheet, Text, View} from 'react-native';
import {useFocusEffect, useNavigation, useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import type {NativeStackNavigationProp} from '@react-navigation/native-stack';
import {useTranslation} from 'react-i18next';
import {SkeletonGroup} from '../../components/Skeleton';
import {useVoterApp} from '../../providers/VoterAppProvider';
import {useNetworkName} from '../../hooks/useNetworkName';
import {useRegistrationDraft} from '../../providers/RegistrationDraftProvider';
import {resolveAttestationProducer} from '../../engines/attestation-producer';
import {resolveRegistrationCodeAvailability} from '../../engines/continuity';
import {resolveRegistrationStatus} from '../../engines/registration-status';
import type {RegistrationCodeAvailability} from '../../engines/continuity';
import {clearRegistrationCompletion, findCompletedRegistrationAtRisk} from '../../engines/registration-completion-store';
import type {RegistrationCompletionRecord} from '../../engines/registration-completion-store';
import {RegistrationConfirmationCodeCard} from './RegistrationConfirmationCodeCard';
import {AlreadyRegisteredNotice} from '../../components/AlreadyRegisteredNotice';
import type {RegistrationStackParamList} from '../../navigation/types';
import {RegistrationCard, RegistrationCardSkeleton} from '../../components/RegistrationCard';
import {setRegistrationIntent} from '../../engines/registration-intent';
import {NetworkHeader} from '../../components/NetworkHeader';
import {useStrandChanges} from '../../hooks/useStrandChanges';

type RegistrationNavigationProp = NativeStackNavigationProp<
	RegistrationStackParamList,
	'RegistrationHome'
>;

/** The registration state the card last showed: the loading placeholder takes that state's shape. */
let lastRegistered = false;

export default function RegistrationScreen() {

	// D-06/SHELL-03: every screen routes through useVoterApp() — no inline fixture-module import.
	const {isInitialized, getEngine, hasNetwork, networkName: openNetworkName, isConnecting, seededElectionId} = useVoterApp();
	const {t: tCommon} = useTranslation('common');
	const networkName = useNetworkName();
	const {draft} = useRegistrationDraft();
	// __DEV__ toggle override (null until toggled this session) — see file header comment.
	const [devOverride, setDevOverride] = useState<boolean | null>(null);
	const [devRegisteredAt, setDevRegisteredAt] = useState<string | null>(null);
	// D-100: the authoritative read, re-resolved on every focus.
	const [engineRegistered, setEngineRegistered] = useState(false);
	// A request waiting for the election office: the card keeps its Register button but says so.
	const [enginePending, setEnginePending] = useState(false);
	const isRegistered = devOverride ?? engineRegistered;
	if (isInitialized) lastRegistered = isRegistered; // render-time and idempotent
	const registeredAt = devOverride === true ? devRegisteredAt : null;
	const setIsRegistered = useCallback((value: boolean) => {
		setDevOverride(value);
		if (value) {
			setDevRegisteredAt(new Date().toISOString());
		}
	}, []);
	const {colors, type: typeScale} = useTheme() as ExtendedTheme;
	const navigation = useNavigation<RegistrationNavigationProp>();
	const {t} = useTranslation('continuity');
	const {t: tJoin} = useTranslation('join');

	const [codeAvailability, setCodeAvailability] = useState<RegistrationCodeAvailability | null>(null);
	// A decision on this voter's registration re-reads the status card while the screen is shown (not the code
	// card: re-running it would hide a code the voter chose to reveal).
	const [registrationTick, setRegistrationTick] = useState(0);
	useStrandChanges(['Registration.RegistrationDecision', 'Registration.RegistrationRequest'], () => setRegistrationTick(n => n + 1), 'voter-registration');
	// Explicit, voter-initiated reveal (D-23/D-45) — set only by the showAgainLink tap below, and
	// cleared on blur so a return visit is a fresh, un-revealed state, never a stale one.
	const [revealed, setRevealed] = useState<RegistrationCodeAvailability | null>(null);
	// Finding 11: the registration this phone already finished, shown instead of starting another one.
	const [completedHere, setCompletedHere] = useState<RegistrationCompletionRecord | null>(null);
	const [guardRefreshing, setGuardRefreshing] = useState(false);
	const [guardNotSynced, setGuardNotSynced] = useState(false);
	const registerPressInFlightRef = useRef(false);

	useFocusEffect(
		useCallback(() => {
			let cancelled = false;
			(async () => {
				const result = await resolveRegistrationCodeAvailability({
					getEngine,
					getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
				});
				if (!cancelled) setCodeAvailability(result);
			})();
			return () => {
				cancelled = true;
				setRevealed(null);
				setCompletedHere(null);
				setGuardNotSynced(false);
			};
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, [getEngine]),
	);

	useFocusEffect(
		useCallback(() => {
			let cancelled = false;
			(async () => {
				try {
					const result = await resolveRegistrationStatus({
						getEngine,
						getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
					});
					// An indeterminate read (a dangling linkage, or a failed network or strand read) is not a
					// "no": it leaves the card as it was, like a throw. `pending` is determinate (no active
					// association yet), so it shows the not-registered card.
					if (!cancelled && result.kind !== 'indeterminate') {
						setEngineRegistered(result.kind === 'registered');
						setEnginePending(result.kind === 'pending');
					}
				} catch {
					// An unreadable status leaves the card as it was.
				}
			})();
			return () => {
				cancelled = true;
			};
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, [getEngine, registrationTick]),
	);

	const retryInFlightRef = useRef(false);
	async function onRetryCodeRead() {
		if (retryInFlightRef.current) return;
		retryInFlightRef.current = true;
		try {
			const result = await resolveRegistrationCodeAvailability({
				getEngine,
				getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
			});
			setCodeAvailability(result);
		} finally {
			retryInFlightRef.current = false;
		}
	}

	/**
	 * Register now: never straight into a key-replacing registration when this phone already finished one
	 * for this election (finding 11). The read is local plus two read-only lookups; nothing is provisioned.
	 */
	async function onRegisterNow() {
		if (registerPressInFlightRef.current) return;
		registerPressInFlightRef.current = true;
		try {
			const completed = await findCompletedRegistrationAtRisk({
				getEngine,
				getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
				fallbackElectionId: __DEV__ ? seededElectionId : undefined,
			});
			if (completed !== null) {
				setGuardNotSynced(false);
				setCompletedHere(completed);
				return;
			}
			setRegistrationIntent('new');
			navigation.navigate('DeviceAttestation');
		} finally {
			registerPressInFlightRef.current = false;
		}
	}

	/** The notice's primary action: the same authoritative read as the card, on demand. */
	async function onGuardRefresh() {
		if (guardRefreshing) return;
		setGuardRefreshing(true);
		setGuardNotSynced(false);
		try {
			const result = await resolveRegistrationStatus({
				getEngine,
				getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
			});
			if (result.kind === 'registered') {
				setEngineRegistered(true);
				setCompletedHere(null);
			} else {
				setGuardNotSynced(true);
			}
		} catch {
			setGuardNotSynced(true);
		} finally {
			setGuardRefreshing(false);
		}
	}

	/** The notice's explicit, destructive choice: forget the finished registration and start a new one. */
	async function onRegisterAgain() {
		await clearRegistrationCompletion();
		setCompletedHere(null);
		setRegistrationIntent('new');
		navigation.navigate('DeviceAttestation');
	}

	async function onShowAgain() {
		const result = await resolveRegistrationCodeAvailability({
			getEngine,
			getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
		});
		setRevealed(result);
	}

	return (
		<View style={[styles.screen, {backgroundColor: colors.background}]}>
			<NetworkHeader networkName={openNetworkName} onPressNetwork={() => navigation.navigate('RegistrationInfo')} />

			<ScrollView contentContainerStyle={styles.content}>
				{/* Home-while-connecting: the registration card needs the open network. */}
				{isConnecting ? (
					<Text testID="registration-connecting" style={{color: colors.textSecondary, fontSize: typeScale.body.fontSize}}>
						{tCommon('connectingToNetwork')}
					</Text>
				) : null}
				{/* Spike 100: no network open yet — the way in is the authority's join code. */}
				{isInitialized && !hasNetwork ? (
					<Pressable
						accessibilityRole="button"
						testID="join-network-entry-link"
						onPress={() => navigation.navigate('JoinNetwork')}
						style={styles.link}>
						<Text style={[styles.linkText, {color: colors.link, fontSize: typeScale.body.fontSize}]}>
							{tJoin('entryLink')}
						</Text>
					</Pressable>
				) : null}
				{!isInitialized ? (
					<SkeletonGroup testID="registration-loading" label={tCommon('loading')}>
						<RegistrationCardSkeleton isRegistered={lastRegistered} networkName={networkName} />
					</SkeletonGroup>
				) : null}
				{isInitialized && completedHere !== null && !isRegistered ? (
					<AlreadyRegisteredNotice
						completedAt={completedHere.completedAt}
						refreshing={guardRefreshing}
						notSyncedYet={guardNotSynced}
						onRefresh={() => void onGuardRefresh()}
						onRegisterAgain={() => void onRegisterAgain()}
					/>
				) : isInitialized ? (
					<RegistrationCard
						isRegistered={isRegistered}
						pending={enginePending}
						draft={draft}
						registeredAt={registeredAt}
						networkName={networkName}
						onRegisterNow={() => void onRegisterNow()}
						onUpdateRegistration={() => {
							// An update keeps this phone's voting key and registrant: Confirmation sends it as an update.
							setRegistrationIntent('update');
							navigation.navigate('RegisterPersonal');
						}}
						onHelp={() => navigation.navigate('RegistrationInfo')}
					/>
				) : null}

				{codeAvailability?.kind === 'available' ? (
					<View style={styles.codeSection}>
						<Pressable accessibilityRole="button" testID="registration-code-show-again-link" onPress={onShowAgain} style={styles.link}>
							<Text style={[styles.linkText, {color: colors.link, fontSize: typeScale.body.fontSize}]}>
								{t('code.showAgainLink')}
							</Text>
						</Pressable>
						{revealed ? (
							<RegistrationConfirmationCodeCard
								state={revealed.kind === 'available' ? {kind: 'code', code: revealed.code} : {kind: 'unavailable'}}
							/>
						) : null}
					</View>
				) : codeAvailability?.kind === 'not-registered' ? (
					<View style={styles.codeSection}>
						<Pressable
							accessibilityRole="button"
							testID="continue-device-entry-link"
							onPress={() => navigation.navigate('ContinueOnAnotherDevice')}
							style={styles.link}>
							<Text style={[styles.linkText, {color: colors.link, fontSize: typeScale.body.fontSize}]}>
								{t('newDevice.entryLink')}
							</Text>
						</Pressable>
					</View>
				) : codeAvailability?.kind === 'unavailable' && codeAvailability.reason === 'read-failed' ? (
					// gap6/WR-07: a FAILED read is retryable and distinct from the permanent not-available
					// notice. If the failure came before the device's registration was known, the voter
					// still gets the continue-on-another-device entry so they are never at a dead end.
					<View style={styles.codeSection}>
						<Text
							testID="registration-code-unavailable"
							style={{color: colors.textSecondary, fontSize: typeScale.body.fontSize}}>
							{t('code.unavailable')}
						</Text>
						<Pressable accessibilityRole="button" testID="registration-code-retry" onPress={onRetryCodeRead} style={styles.link}>
							<Text style={[styles.linkText, {color: colors.link, fontSize: typeScale.body.fontSize}]}>
								{t('code.retryButton')}
							</Text>
						</Pressable>
						{codeAvailability.registrantKnown === false ? (
							<Pressable
								accessibilityRole="button"
								testID="continue-device-entry-link"
								onPress={() => navigation.navigate('ContinueOnAnotherDevice')}
								style={styles.link}>
								<Text style={[styles.linkText, {color: colors.link, fontSize: typeScale.body.fontSize}]}>
									{t('newDevice.entryLink')}
								</Text>
							</Pressable>
						) : null}
					</View>
				) : codeAvailability?.kind === 'not-sent' ||
				  codeAvailability?.kind === 'not-holder' ||
				  codeAvailability?.kind === 'unavailable' ? (
					<View style={styles.codeSection}>
						<Text
							testID="registration-code-not-available"
							style={{color: colors.textSecondary, fontSize: typeScale.body.fontSize}}>
							{t('code.notAvailableOnDevice')}
						</Text>
					</View>
				) : codeAvailability === null && isInitialized ? (
					<View style={styles.codeSection}>
						<Text
							testID="registration-code-checking"
							style={{color: colors.textSecondary, fontSize: typeScale.body.fontSize}}>
							{t('code.checking')}
						</Text>
					</View>
				) : null}

				{/* D-03: __DEV__-gated isRegistered toggle — manual QA only, never ships to release. */}
				{__DEV__ && isInitialized ? (
					<Pressable
						onPress={() => setIsRegistered(!isRegistered)}
						style={styles.devToggle}
						testID="registration-dev-toggle">
						<Text style={{color: colors.muted, fontSize: typeScale.caption.fontSize}}>
							Toggle isRegistered (dev): {String(isRegistered)}
						</Text>
					</Pressable>
				) : null}
			</ScrollView>
		</View>
	);
}

const styles = StyleSheet.create({
	screen: {
		flex: 1,
	},
	content: {
		padding: 16,
	},
	codeSection: {
		marginTop: 16, // md
	},
	link: {
		minHeight: 44,
		justifyContent: 'center',
	},
	linkText: {},
	devToggle: {
		alignSelf: 'center',
		paddingVertical: 8,
	},
});
