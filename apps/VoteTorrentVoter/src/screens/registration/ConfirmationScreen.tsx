/**
 * ConfirmationScreen (D-01/D-02/D-03/D-05/D-07/D-08/D-09/D-11/D-12/D-18/D-28/D-29/D-32) — the
 * Face-ID confirmation screen. The "Confirm with Face ID" tap IS the deliberate confirming
 * gesture (D-05), not decorative or an auto-advance. `navigation.popToTop()` clears the whole
 * `DeviceAttestation → RegisterPersonal → RegisterAddressParty → RegisterConfirm → Confirmation`
 * chain in one call (41-RESEARCH.md Pattern 5) — NOT `navigate('RegistrationHome')`, which would
 * leave that entire chain on the back stack.
 *
 * Plan 11 (D-07) / Phase 62 Plan 22 (D-28/D-29/D-32) — the voter never runs the authority's
 * admin-signed ceremony for either the register step or the associate step.
 * `doc/registration.md:10/:105/:119` puts issuing the challenge, verifying the produced attestation,
 * signing and writing on the AUTHORITY's side; the voter's job is to SUBMIT self-signed requests and
 * an answer, never to sign as an officer. The officer signer (`useVoterApp().sign`) is deliberately
 * not even destructured in this file — it must not appear anywhere in this ceremony. Delivery is
 * P2P by default over the Voter's own joined-network strand, or the authority-configured REST
 * bridge for registration only — association is ALWAYS P2P (D-28/D-29, `attach-voter-request-
 * transport.ts`'s `resolveVoterRequestTransports`).
 *
 * The ceremony (order matters — the biometric-last property, D-06/D-15/D-16, is unchanged):
 *   0. Read the voter's own secp256k1 identity (`getOrCreateDeviceUser` + `createDeviceSigner`,
 *      which unwraps eagerly) BEFORE the election and network preconditions, so a permanently lost
 *      identity reaches the recovery view in a release build too (62-REVIEW WR-04). No biometric:
 *      the identity wrap alias is `requireAuth: false`.
 *   1. `provisionDeviceKey()` — resolves the hardware-backed P-256 public key BEFORE any request is
 *      submitted. Does NOT prompt biometric. ONCE per attempt (spike 104): on Android it regenerates
 *      the key, so "Try Again" — and a press on a fresh mount that resumes the stored attempt —
 *      reuses the attempt's key (read back with `getCurrentDeviceKey`, never re-provisioned); the
 *      cached association request names it. Only a key that is gone or changed starts a new
 *      association request for a newly provisioned key. The key is resolved after the network
 *      details and the stored attempt are read, so a resume never provisions.
 *   2. Map the shared draft onto `RegisterInit` tiers (unchanged tier mapping / WR-04).
 *   3. Submit a self-signed registration-request document through the joined network's transports
 *      (`attach-voter-request-transport.ts`), signed under the voter's OWN secp256k1 device
 *      identity (62-08's `createDeviceSigner`, unwrapped in memory — D-42) — never the officer
 *      signer.
 *   4. Submit a self-signed association-request document bound to the P-256 device key, then wait
 *      for the authority's challenge-issued decision notice — a bounded wall-clock wait (64 D-27),
 *      cancelled by Stop or unmount — never calling the authority's challenge-issuing engine method
 *      directly.
 *   5. `producer.produce(challenge)` — the D-11 second step, after the challenge is obtained and before
 *      the attestation answer is submitted. On iOS this is where the biometric prompt fires. On
 *      Android it raises none (spike 104, R1d): a throwaway key answers the nonce and the voting key
 *      is left in place, so the answer below is signed by the SAME key that signed the request.
 *   6. Submit the self-signed attestation-answer document. The submission itself carries no
 *      decision, so the screen shows an honest PENDING state instead of claiming a success it cannot
 *      yet prove. D-100 (UAT 65 gap 5, replacing 51-11's "PENDING, not a further poll"): while
 *      pending, the screen re-reads the authoritative Association status
 *      (`resolveRegistrationStatus`, read-only device key) on focus, on a strand change, and 10 s
 *      after each read ends, for at most 10 min, and moves to a completed state only on 'registered'.
 *      Every read goes through `readRegistrationStatusShared`, so reads never pile up. It pops the stack
 *      (`navigation.popToTop()`) only when the voter presses Done or Back to registration.
 *
 * D-12: the voter proposes NO expiration for a record the authority signs. `RegisterInit` still
 * requires an `expiration` field on `registrant`/`private`/`selective` (the type is unchanged this
 * phase); a clearly-named placeholder is passed and IGNORED — the authority's approval path
 * overrides it with its own policy-derived value before ever creating the Registrant record.
 *
 * D-32/D-05: both inits (not just their ids) are minted once per attempt and reused
 * byte-identical on every "Try Again" retry — a P2P re-submit of an identical Digest + RequesterKey
 * is idempotent, but a fresh `submittedAt` would change the Digest and be refused forever as
 * 'duplicate-request-id'. The decision wait is bounded by wall clock (64 D-27) and ends on a
 * timeout, a Stop or an unmount; a timeout or a Stop is recovered by "Try Again", which re-submits
 * idempotently and waits again.
 *
 * An attempt outlives its mount (registration-attempt-store.ts): the ids, the association init, the
 * device key and the registration's `submittedAt` — never the payload — are stored before the first
 * submit, and a press on a fresh mount (navigation back and forth, an app restart, a Fast Refresh)
 * resumes them, so a wait that ends before the officer's manual approval never forks the request
 * into a second registrant. The stored attempt ends when the answer is staged (an answer already
 * staged by an earlier press counts), when the authority closes the registration request, or when
 * it belongs to another identity, authority or election; a refused association request is replaced
 * by a new one for the same registrant.
 *
 * On any thrown step, `classifyAttestationFailure(err)` (D-09) drives the failure UX exactly as
 * before: `'recoverable-action'` renders a setup prompt + retry reusing the same `registrantId`
 * (WR-02); `'recoverable-transient'` renders a generic retry; `'terminal'` (release-only) renders a
 * terminal message with no retry; `'identity-lost'` (WR-02, a permanently unrecoverable identity)
 * renders the identity recovery view with no retry. Classified copy is generic by design — raw
 * reject codes / internal error messages never reach the UI.
 *
 * Plan 28 (D-45) addition: on the P2P route only, step (1) also mints the registration code
 * (`mintRegistrationCodeForSubmit`, the registering device's own identity-key signer — never a raw
 * key) and passes it as `extras.registrationCode` on the registration-request submit. The REST
 * bridge route cannot carry extras at all (62-15's own constraint), so the mint and the 4th
 * argument are both skipped there. Once pending, a re-focus-driven read offers the
 * `RegistrationConfirmationCodeCard` appended below the existing pending content whenever this
 * device both staged the registration over P2P and holds the derived code's matching identity key.
 *
 * Run 2026-12-08 finding 11: a ceremony that ends answered also writes a completion record
 * (registration-completion-store.ts). A Confirm press that would start a FRESH attempt (none in memory)
 * first asks `findCompletedRegistrationAtRisk`; when this phone already finished registering for this
 * election with the key it still holds, the screen shows `AlreadyRegisteredNotice` instead of running,
 * because a fresh attempt provisions a new key, which on Android replaces the approved one. Refresh
 * reads the status (registered completes the screen); "Register again" clears the record and runs.
 * RegistrationScreen asks the same before Register now; this check covers the other ways in
 * (Update registration goes straight to the form, past DeviceAttestation).
 *
 * Phase 67 (CLI-02): steps 1-6 above now run in `runRegistrationCeremony`
 * (`packages/workflows/src/voter/registration-ceremony.ts`), the one shared copy the CLI voter drives
 * too. This screen reads the identity (step 0), resolves the producer, injects the app's attempt store,
 * transports, election read, code mint and commit tracker, and owns the React state, the refs (the
 * attempt memory and the in-flight press), the Stop/unmount wake, the failure classification, the debug
 * line and all presentation.
 *
 * 2026-12-08 (registration in the background): the running attempt moved out of this screen into the
 * app-level runner (engines/registration-runner.ts), together with the identity read, the producer, the
 * injected seams, the failure classification and the debug line. Leaving the screen (Back, another tab)
 * no longer ends the wait; Stop still does. A mount while a run is going shows that run (waiting, with
 * Stop); any other mount starts a fresh session, as before, and a press resumes the stored attempt. After
 * the answer the runner keeps checking the outcome at app level and posts a notice (Android) when the
 * voter is registered or refused; this screen's own 10-min poll is unchanged and reports its reads to the
 * runner, and a refused answer now shows here too. Everything above about one key per attempt,
 * byte-identical re-submits, the stored attempt and the completion record still holds; it is the
 * runner that does it.
 *
 * Update registration (RegistrationScreen's Update, which skips DeviceAttestation; user decision
 * 2026-12-08): the press runs the runner's update session (`startRegistrationUpdateRun`, the shared
 * `runRegistrationUpdate`) instead of the ceremony. It reads the current voting key (never provisions, which
 * on Android would replace it), keeps the same registrant id and its association, has the device key sign
 * the new details (the one biometric prompt), sends them to the election office and waits for its decision:
 * updated, or not approved (the registration stays as it was). It never shows the already-registered
 * notice, which guards fresh registrations only. What the screen shows follows the session's kind, so a
 * mount while a run is going shows that run whatever the entry point.
 *
 * The wait copy is platform-true (2026-12-08): Android keeps waiting in the background and notifies, so it
 * says the voter can leave; iOS suspends the app, so it asks the voter to keep it open or come back.
 */
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ActivityIndicator, Linking, Platform, Pressable, ScrollView, StyleSheet, Text, View} from 'react-native';
import {useFocusEffect, useNavigation, useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import type {NativeStackNavigationProp} from '@react-navigation/native-stack';
import {useTranslation} from 'react-i18next';
import FontAwesome6 from 'react-native-vector-icons/FontAwesome6';
import {useVoterApp} from '../../providers/VoterAppProvider';
import {useRegistrationDraft} from '../../providers/RegistrationDraftProvider';
import {resolveAttestationProducer} from '../../engines/attestation-producer';
import {readRegistrationStatusShared} from '../../engines/registration-status-reads';
import {resolveRegistrationCodeAvailability} from '../../engines/continuity';
import {clearRegistrationCompletion, findCompletedRegistrationAtRisk} from '../../engines/registration-completion-store';
import type {RegistrationCompletionRecord} from '../../engines/registration-completion-store';
import {
	getRegistrationIntent,
	getRegistrationRunMemory,
	getRegistrationRunState,
	noteRegistrationStatusRead,
	prepareRegistrationRunForMount,
	registerRegistrationScreen,
	startRegistrationRun,
	startRegistrationUpdateRun,
	stopRegistrationRun,
	useRegistrationRun,
} from '../../engines/registration-runner';
import type {RegistrationCodeAvailability} from '../../engines/continuity';
import {RegistrationConfirmationCodeCard} from './RegistrationConfirmationCodeCard';
import {AlreadyRegisteredNotice} from '../../components/AlreadyRegisteredNotice';
import {globalStyles} from '../../theme/styles';
import {errorClassName} from '../../utils/errorClassName';
import {IdentityRecoveryView} from '../../components/IdentityRecoveryView';
import type {RegistrationStackParamList} from '../../navigation/types';
import {trackCommits, useActionShareState, useCommitShareTracker} from '../../hooks/useCommitShare';
import {useStrandChanges} from '../../hooks/useStrandChanges';

type ConfirmationNavigationProp = NativeStackNavigationProp<RegistrationStackParamList, 'Confirmation'>;

/** 64 D-27: the decision wait's cadence and cap live in the shared ceremony; re-exported for the tests. */
export {DECISION_POLL_INTERVAL_MS, DECISION_WAIT_MAX_MS, pollForNotice} from '@votetorrent/workflows/voter';

/** The wait's wall clock lives with the runner now; re-exported for the tests, which spy on its methods. */
export {decisionWaitClock} from '../../engines/registration-runner';

/** D-100: the pending screen's outcome poll — 10 s after each read ends, for at most 10 min of wall clock. */
export const OUTCOME_POLL_INTERVAL_MS = 10_000;
export const OUTCOME_POLL_MAX_MS = 600_000;

export default function ConfirmationScreen() {
	// WR-02: `createNewIdentity` is the provider's explicit, user-confirmed identity replacement —
	// reached ONLY from the recovery view's confirm step below (never the officer signer).
	const {seededElectionId, getEngine, createNewIdentity} = useVoterApp();
	const {draft, clearDraft} = useRegistrationDraft();
	const navigation = useNavigation<ConfirmationNavigationProp>();
	const {popToTop} = navigation;
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('registration');
	const {t: tContinuity} = useTranslation('continuity');

	// The attempt is the app-level runner's (registration-runner.ts): a run going on is shown, otherwise
	// this mount starts a fresh session of the entry point's kind (new or update; fresh memory, and a press
	// resumes the stored attempt). Read once per mount, before the first state read.
	useState(() => {
		prepareRegistrationRunForMount(getRegistrationIntent());
		return null;
	});
	const run = useRegistrationRun();
	// What this screen shows follows the session's kind (a running session of either kind is shown as is).
	const updateMode = run.kind === 'update';
	// Outcome notices skip a voter who is looking at this screen.
	useEffect(() => registerRegistrationScreen(), []);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// Finding 11's check before a fresh run (the run's own steps are the runner's).
	const [checking, setChecking] = useState(false);
	const isSubmitting = checking || run.running;
	const failureClass = run.failureClass;
	// 64 D-27 / UI-SPEC A3: true only while the run waits for the officer's decision.
	const isWaiting = run.waiting;
	// Pending: this session sent its answer, or the finding-11 Refresh read registered.
	const [guardPending, setGuardPending] = useState(false);
	const isPending = run.answered || guardPending;
	// The request this phone submitted is attributed to `registration:<registrantId>`, so the waiting and
	// pending views can say when it has not reached the election network (todo 2026-09-11-optimystic-
	// commit-success-hides-unresolvable-cohort): an office cannot approve a request it never received.
	const commitTracker = useCommitShareTracker();
	// Plan 28 (D-45): the re-showable code card's own availability read — re-resolved on every
	// focus while pending, never cached beyond this render (59 D-23).
	const [codeAvailability, setCodeAvailability] = useState<RegistrationCodeAvailability | null>(null);
	// D-100: the authoritative outcome while pending; 'registered' completes the screen. The runner's
	// app-level check can complete it too, or find the answer refused.
	const [registrationOutcome, setRegistrationOutcome] = useState<'pending' | 'registered'>('pending');
	const registered = registrationOutcome === 'registered' || run.outcome === 'registered';
	const rejected = !registered && run.outcome === 'rejected';
	// D-100: true once the bounded outcome poll has run out its 10 min.
	const [outcomePollExpired, setOutcomePollExpired] = useState(false);
	const shareState = useActionShareState(run.registrantId ? `registration:${run.registrantId}` : null);
	// Finding 11: the registration this phone already finished, shown instead of a fresh attempt; and
	// whether the voter chose "Register again" on this mount (the check then stays out of the way).
	const [completedHere, setCompletedHere] = useState<RegistrationCompletionRecord | null>(null);
	const [guardRefreshing, setGuardRefreshing] = useState(false);
	const [guardNotSynced, setGuardNotSynced] = useState(false);
	const replaceConsentedRef = useRef(false);

	/** The Stop control: ends the wait. It sets no state; the run's own end does. */
	function onStopWaiting() {
		stopRegistrationRun();
	}

	async function onConfirm() {
		if (checking || getRegistrationRunState().running) {
			return;
		}
		if (getRegistrationRunState().kind === 'update') {
			// Update registration: the same registrant and voting key; no finding-11 check (that guards a fresh
			// registration's new key). Never rejects: failures land in the runner's state.
			await startRegistrationUpdateRun({
				getEngine,
				fallbackElectionId: __DEV__ ? seededElectionId : undefined,
				draft,
				clearDraft,
				trackSubmit: (actionKey, fn) => trackCommits(commitTracker, actionKey, fn),
			});
			return;
		}
		// Finding 11: a fresh attempt provisions a new voting key (Android replaces the old one). When this
		// phone already finished registering for this election with the key it still holds, ask first. A
		// resumed or retried attempt (memory filled) never provisions, so it is not asked.
		if (!replaceConsentedRef.current && getRegistrationRunMemory().registrantId === null) {
			setChecking(true);
			let completed: RegistrationCompletionRecord | null;
			try {
				completed = await findCompletedRegistrationAtRisk({
					getEngine,
					getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
					fallbackElectionId: __DEV__ ? seededElectionId : undefined,
				});
			} finally {
				if (mountedRef.current) setChecking(false);
			}
			if (completed !== null) {
				if (mountedRef.current) {
					setGuardNotSynced(false);
					setCompletedHere(completed);
				}
				return;
			}
		}
		// The run (identity read, the shared ceremony's steps 1-6, the completion record, the outcome
		// check) is the runner's; it outlives this screen. It never rejects: failures land in its state.
		await startRegistrationRun({
			getEngine,
			// WR-03 / 64 D-28: the dev seed stands in only for an EMPTY election list in a dev build.
			fallbackElectionId: __DEV__ ? seededElectionId : undefined,
			draft,
			clearDraft,
			trackSubmit: (actionKey, fn) => trackCommits(commitTracker, actionKey, fn),
		});
	}

	/** Finding 11, the notice's primary action: the authoritative status read; registered completes the screen. */
	async function onGuardRefresh() {
		if (guardRefreshing) return;
		setGuardRefreshing(true);
		setGuardNotSynced(false);
		try {
			const result = await readRegistrationStatusShared({
				getEngine,
				getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
				electionId: completedHere?.electionId,
			});
			if (result.kind === 'registered') {
				setCompletedHere(null);
				setRegistrationOutcome('registered');
				setGuardPending(true);
			} else {
				setGuardNotSynced(true);
			}
		} catch {
			setGuardNotSynced(true);
		} finally {
			setGuardRefreshing(false);
		}
	}

	/** Finding 11, the explicit destructive choice: forget the finished registration and run a new one. */
	async function onRegisterAgain() {
		replaceConsentedRef.current = true;
		await clearRegistrationCompletion();
		setCompletedHere(null);
		await onConfirm();
	}

	/**
	 * D-09 recoverable-action remediation: deep-link to Android's biometric enrollment
	 * settings. Falls back to the general security-settings screen if the specific
	 * enrollment intent isn't resolvable on this device/OS version.
	 */
	async function handleSetupDeviceUnlock() {
		try {
			await Linking.sendIntent('android.settings.BIOMETRIC_ENROLL');
		} catch (err) {
			console.error('ConfirmationScreen: BIOMETRIC_ENROLL intent failed, falling back to security settings:', errorClassName(err));
			try {
				await Linking.sendIntent('android.settings.SECURITY_SETTINGS');
			} catch (fallbackErr) {
				console.error('ConfirmationScreen: SECURITY_SETTINGS fallback intent also failed:', errorClassName(fallbackErr));
			}
		}
	}

	// D-100: while pending, read the authoritative registration status on focus, then again 10 s after
	// each read ends, for at most 10 min (wall clock). A decision landing on the strand reads at once
	// (readOutcomeNowRef). Read-only device key (never provisionDeviceKey, which rotates the Android key).
	// Stops on 'registered' or a refused answer, on blur and on unmount; each read is reported to the
	// runner, whose app-level check carries on after this poll stops.
	// Every read is the shared one (registration-status-reads.ts): at most one runs per election, and a
	// request made meanwhile waits for one follow-up read. A fixed 10 s interval used to start a new read
	// whether or not the last had ended; on a slow phone they piled up on the database lock (Redmi 8,
	// 1,000 voters, 2026-12-22: about 45 queued, 60-300 s each) and "registered" showed minutes late.
	const readOutcomeNowRef = useRef<(() => void) | undefined>(undefined);
	useStrandChanges(
		['Registration.RegistrationDecision', 'Registration.RegistrationRequest'],
		() => readOutcomeNowRef.current?.(),
		'voter-registration-outcome',
	);
	useFocusEffect(
		useCallback(() => {
			if (!isPending || registered || rejected) return;
			let cancelled = false;
			let done = false;
			const startedAt = Date.now();
			let timer: ReturnType<typeof setTimeout> | null = null;
			const read = async () => {
				try {
					const result = await readRegistrationStatusShared({
						getEngine,
						getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
						electionId: getRegistrationRunMemory().electionId ?? undefined,
					});
					noteRegistrationStatusRead(result.kind);
					if (cancelled) return;
					if (result.kind === 'registered') {
						done = true;
						setRegistrationOutcome('registered');
					}
				} catch {
					// An unreadable status keeps the pending state; the next read tries again.
				}
			};
			// The poll: one read, then the next 10 s after it ends, until the 10 min cap.
			const poll = async () => {
				await read();
				if (cancelled || done) return;
				if (Date.now() - startedAt >= OUTCOME_POLL_MAX_MS) {
					setOutcomePollExpired(true);
					return;
				}
				timer = setTimeout(() => {
					timer = null;
					void poll();
				}, OUTCOME_POLL_INTERVAL_MS);
			};
			setOutcomePollExpired(false);
			readOutcomeNowRef.current = () => {
				if (!done) void read();
			};
			void poll();
			return () => {
				cancelled = true;
				readOutcomeNowRef.current = undefined;
				if (timer !== null) {
					clearTimeout(timer);
					timer = null;
				}
			};
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, [isPending, registered, rejected]),
	);

	// Plan 28 (D-45): re-resolved on every focus while pending — never cached beyond this render
	// (59 D-23). Inert before the ceremony reaches the pending state.
	const readCodeAvailability = useCallback(
		() =>
			resolveRegistrationCodeAvailability({
				getEngine,
				getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
			}),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[],
	);
	useFocusEffect(
		useCallback(() => {
			// An update has no registration code of its own: nothing to offer after it.
			if (!isPending || updateMode) return;
			let cancelled = false;
			(async () => {
				const result = await readCodeAvailability();
				if (!cancelled) setCodeAvailability(result);
			})();
			return () => {
				cancelled = true;
			};
			// eslint-disable-next-line react-hooks/exhaustive-deps
		}, [isPending, updateMode]),
	);

	// gap6/WR-07 (same dead end on this screen): Try Again re-reads fresh (nothing is stored — 59
	// D-23) and is busy-guarded against double taps.
	const codeRetryInFlightRef = useRef(false);
	async function onRetryCodeRead() {
		if (codeRetryInFlightRef.current) return;
		codeRetryInFlightRef.current = true;
		try {
			setCodeAvailability(await readCodeAvailability());
		} finally {
			codeRetryInFlightRef.current = false;
		}
	}

	// The confirm copy names the platform's own biometric: Face ID on iOS, the BIOMETRIC_STRONG
	// prompt (fingerprint / face unlock) on Android. Literal keys per branch keep the i18n parity
	// scan able to resolve each one.
	const isIos = Platform.OS === 'ios';
	const bodyCopy = updateMode
		? isIos
			? t('confirmation.update.body')
			: t('confirmation.update.body.android')
		: isIos
			? t('confirmation.body')
			: t('confirmation.body.android');
	const headingCopy = updateMode ? t('confirmation.update.heading') : t('confirmation.heading');
	// Platform-true: Android keeps waiting in the background and notifies; iOS asks to keep the app open.
	const waitingCopy = isIos ? t('confirmation.waiting') : t('confirmation.waiting.android');
	const captionCopy = isIos ? t('confirmation.caption') : t('confirmation.caption.android');
	const confirmStepCurrent = !isPending && !isWaiting;
	const ctaCopy = isIos ? t('confirmation.cta') : t('confirmation.cta.android');

	// WR-02: a permanently lost identity can never succeed on retry. In release the boot never
	// reads the identity (only the __DEV__ seed does), so registration is where the voter meets
	// it: offer the same recovery view as the boot, in place of the confirm screen. The provider's
	// createNewIdentity re-runs the boot (re-mounting the app tree), so no navigation is needed;
	// the view's Try Again (shown only after a failed create) re-runs this screen's ceremony.
	if (failureClass === 'identity-lost' && !isPending) {
		return (
			<View testID="confirmation-identity-lost" style={[styles.screen, {backgroundColor: colors.background}]}>
				<IdentityRecoveryView onCreateNewIdentity={createNewIdentity} onRetry={onConfirm} />
			</View>
		);
	}

	if (completedHere !== null && !isPending) {
		return (
			<ScrollView
				style={[styles.screen, {backgroundColor: colors.background}]}
				contentContainerStyle={[globalStyles.container, styles.centerColumn]}>
				<AlreadyRegisteredNotice
					completedAt={completedHere.completedAt}
					refreshing={guardRefreshing}
					notSyncedYet={guardNotSynced}
					onRefresh={() => void onGuardRefresh()}
					onRegisterAgain={() => void onRegisterAgain()}
				/>
			</ScrollView>
		);
	}

	const errorCopy =
		failureClass === 'recoverable-action'
			? isIos
				? t('confirmation.error.biometricNotEnrolled')
				: t('confirmation.error.biometricNotEnrolled.android')
			: failureClass === 'terminal'
				? t('confirmation.error.terminal')
				: failureClass === 'recoverable-transient'
					? t('confirmation.error.transient')
					: failureClass === 'network'
					? t('confirmation.error.network')
					: failureClass === 'intake-unavailable'
						? t('confirmation.error.intakeUnavailable')
						: failureClass === 'no-election'
							? t('confirmation.error.noElection')
							: failureClass === 'wait-stopped'
								? t('confirmation.error.waitStopped')
								: failureClass === 'update-unavailable'
									? t('confirmation.update.notRegistered')
									: null; // includes 'identity-lost': IdentityRecoveryView above, never error copy

	return (
		<ScrollView
			style={[styles.screen, {backgroundColor: colors.background}]}
			contentContainerStyle={[globalStyles.container, styles.centerColumn]}>
			{/* The Face ID step's heading, prompt, glyph and caption show only while that step is current: once the
			    confirm succeeds (waiting, pending, registered) they would still tell the voter to confirm. */}
			{confirmStepCurrent ? (
				<>
					<Text
						testID="confirmation-heading"
						style={[
							styles.heading,
							{
								color: colors.text,
								fontFamily: fonts.medium.fontFamily,
								fontWeight: fonts.medium.fontWeight,
								fontSize: typeScale.h2.fontSize,
								lineHeight: typeScale.h2.lineHeight,
							},
						]}>
						{headingCopy}
					</Text>
					<Text
						testID="confirmation-body"
						style={[
							styles.body,
							{
								color: colors.textSecondary,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{bodyCopy}
					</Text>
					<View style={styles.iconWrap}>
						<FontAwesome6 name="fingerprint" size={96} color={colors.primary} />
					</View>
					<Text
						testID="confirmation-caption"
						style={[
							styles.caption,
							{
								color: colors.textSecondary,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.caption.fontSize,
								lineHeight: typeScale.caption.lineHeight,
							},
						]}>
						{captionCopy}
					</Text>
				</>
			) : null}
			{isPending && registered ? (
				<>
					<Text
						testID="confirmation-registered"
						style={[
							styles.error,
							{
								color: colors.text,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{updateMode ? t('confirmation.update.updated') : t('confirmation.registered')}
					</Text>
					<Pressable
						testID="confirmation-done"
						accessibilityRole="button"
						onPress={() => popToTop()}
						style={[styles.cta, {backgroundColor: colors.primary, borderRadius: radii.pill}]}>
						<Text style={[styles.ctaLabel, {color: colors.light}]}>{t('confirmation.doneCta')}</Text>
					</Pressable>
				</>
				) : isPending && rejected ? (
				<>
					<Text
						testID="confirmation-rejected"
						accessibilityLiveRegion="polite"
						style={[
							styles.error,
							{
								color: colors.text,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{updateMode ? t('confirmation.update.rejected') : t('confirmation.rejected')}
					</Text>
					<Pressable
						testID="confirmation-pending-back"
						accessibilityRole="button"
						onPress={() => popToTop()}
						style={[styles.retryCta, {borderColor: colors.primary, borderRadius: radii.pill}]}>
						<Text style={[styles.ctaLabel, {color: colors.primary}]}>{t('confirmation.pendingBackCta')}</Text>
					</Pressable>
				</>
				) : isPending ? (
				<>
					<Text
						testID="confirmation-pending"
						style={[
							styles.error,
							{
								color: colors.text,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{t('confirmation.pending')}
					</Text>
					{shareState === 'waiting' && !run.answered ? (
						<Text
							testID="confirmation-not-shared"
							accessibilityLiveRegion="polite"
							style={[
								styles.waitingText,
								{
									color: colors.textSecondary,
									fontFamily: fonts.regular.fontFamily,
									fontWeight: fonts.regular.fontWeight,
									fontSize: typeScale.body.fontSize,
									lineHeight: typeScale.body.lineHeight,
								},
							]}>
							{t('confirmation.notShared')}
						</Text>
					) : null}
					{/* UI-SPEC Screen Composition Reference: appended, never replacing the pending
					    content above (D-45). */}
					{codeAvailability?.kind === 'available' ? (
						<RegistrationConfirmationCodeCard state={{kind: 'code', code: codeAvailability.code}} />
					) : codeAvailability?.kind === 'unavailable' && codeAvailability.reason === 'read-failed' ? (
						<>
							<Text
								testID="confirmation-code-unavailable"
								style={[
									styles.body,
									{
										color: colors.textSecondary,
										fontFamily: fonts.regular.fontFamily,
										fontWeight: fonts.regular.fontWeight,
										fontSize: typeScale.body.fontSize,
										lineHeight: typeScale.body.lineHeight,
									},
								]}>
								{tContinuity('code.unavailable')}
							</Text>
							<Pressable
								accessibilityRole="button"
								testID="confirmation-code-retry"
								onPress={onRetryCodeRead}
								style={[styles.retryCta, {borderColor: colors.primary, borderRadius: radii.pill}]}>
								<Text style={[styles.ctaLabel, {color: colors.primary}]}>{tContinuity('code.retryButton')}</Text>
							</Pressable>
						</>
					) : codeAvailability?.kind === 'not-sent' ||
					  codeAvailability?.kind === 'not-holder' ||
					  (codeAvailability?.kind === 'unavailable' && codeAvailability.reason === 'holder-key-missing') ? (
						<Text
							testID="confirmation-code-not-available"
							style={[
								styles.body,
								{
									color: colors.textSecondary,
									fontFamily: fonts.regular.fontFamily,
									fontWeight: fonts.regular.fontWeight,
									fontSize: typeScale.body.fontSize,
									lineHeight: typeScale.body.lineHeight,
								},
							]}>
							{tContinuity('code.notAvailableOnDevice')}
						</Text>
					) : null}
				{outcomePollExpired ? (
					<Text
						testID="confirmation-pending-check-later"
						style={[
							styles.body,
							{
								color: colors.textSecondary,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{t('confirmation.pendingCheckLater')}
					</Text>
				) : null}
				<Pressable
					testID="confirmation-pending-back"
					accessibilityRole="button"
					onPress={() => popToTop()}
					style={[styles.retryCta, {borderColor: colors.primary, borderRadius: radii.pill}]}>
					<Text style={[styles.ctaLabel, {color: colors.primary}]}>{t('confirmation.pendingBackCta')}</Text>
				</Pressable>
				</>
			) : isWaiting ? (
				<View testID="confirmation-waiting" style={styles.waiting}>
					<ActivityIndicator testID="confirmation-waiting-indicator" size="large" color={colors.primary} accessible={false} />
					<Text
						testID="confirmation-waiting-text"
						accessibilityLiveRegion="polite"
						style={[
							styles.waitingText,
							{
								color: colors.text,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{waitingCopy}
					</Text>
					{shareState === 'waiting' && !run.answered ? (
						<Text
							testID="confirmation-not-shared"
							accessibilityLiveRegion="polite"
							style={[
								styles.waitingText,
								{
									color: colors.textSecondary,
									fontFamily: fonts.regular.fontFamily,
									fontWeight: fonts.regular.fontWeight,
									fontSize: typeScale.body.fontSize,
									lineHeight: typeScale.body.lineHeight,
								},
							]}>
							{t('confirmation.notShared')}
						</Text>
					) : null}
					<Pressable
						testID="confirmation-waiting-cancel"
						accessibilityRole="button"
						onPress={onStopWaiting}
						style={[styles.waitingCancel, {borderColor: colors.primary, borderRadius: radii.pill}]}>
						<Text
							style={{
								color: colors.primary,
								fontFamily: fonts.bold.fontFamily,
								fontWeight: fonts.bold.fontWeight,
								fontSize: typeScale.body.fontSize,
							}}>
							{t('confirmation.waitingCancel')}
						</Text>
					</Pressable>
				</View>
			) : (
				<>
					{errorCopy ? (
						<Text
							testID="confirmation-error"
							accessibilityRole="alert"
							style={[
								styles.error,
								{
									color: colors.text,
									fontFamily: fonts.regular.fontFamily,
									fontWeight: fonts.regular.fontWeight,
									fontSize: typeScale.body.fontSize,
									lineHeight: typeScale.body.lineHeight,
								},
							]}>
							{errorCopy}
						</Text>
					) : null}
					{failureClass === 'update-unavailable' ? (
						<Pressable
							testID="confirmation-update-back"
							accessibilityRole="button"
							onPress={() => popToTop()}
							style={[styles.retryCta, {borderColor: colors.primary, borderRadius: radii.pill}]}>
							<Text style={[styles.ctaLabel, {color: colors.primary}]}>{t('confirmation.pendingBackCta')}</Text>
						</Pressable>
					) : failureClass === 'terminal' || failureClass === 'no-election' ? (
						// Nothing here can be retried, but the header and tabs are hidden: without this the only way out is the system back.
						<Pressable
							testID="confirmation-failure-back"
							accessibilityRole="button"
							onPress={() => popToTop()}
							style={[styles.retryCta, {borderColor: colors.primary, borderRadius: radii.pill}]}>
							<Text style={[styles.ctaLabel, {color: colors.primary}]}>{t('confirmation.pendingBackCta')}</Text>
						</Pressable>
					) : failureClass === 'identity-lost' ? null : failureClass === 'recoverable-action' ? (
						<>
							<Pressable
								testID="confirmation-setup-cta"
								onPress={handleSetupDeviceUnlock}
								accessibilityRole="button"
								android_ripple={{color: colors.light}}
								style={({pressed}) => [
									styles.cta,
									{backgroundColor: colors.primary, borderRadius: radii.pill},
									pressStateStyle(pressed, false),
								]}>
								<Text style={[styles.ctaLabel, {color: colors.light}]}>{t('confirmation.error.setupCta')}</Text>
							</Pressable>
							<Pressable
								testID="confirmation-retry-cta"
								onPress={onConfirm}
								disabled={isSubmitting}
								accessibilityRole="button"
								accessibilityState={{disabled: isSubmitting, busy: isSubmitting}}
								android_ripple={{color: colors.primary}}
								style={({pressed}) => [
									styles.retryCta,
									{borderColor: colors.primary, borderRadius: radii.pill},
									pressStateStyle(pressed, isSubmitting),
								]}>
								{isSubmitting ? (
									<View testID="confirmation-submitting" style={styles.ctaBusyRow}>
										<ActivityIndicator size="small" color={colors.primary} accessible={false} />
										<Text style={[styles.ctaLabel, styles.ctaBusyLabel, {color: colors.primary}]}>
											{t('confirmation.submitting')}
										</Text>
									</View>
								) : (
									<Text style={[styles.ctaLabel, {color: colors.primary}]}>{t('confirmation.retryCta')}</Text>
								)}
							</Pressable>
						</>
					) : (
						<Pressable
							testID="confirmation-confirm-face-id"
							onPress={onConfirm}
							disabled={isSubmitting}
							accessibilityRole="button"
							accessibilityState={{disabled: isSubmitting, busy: isSubmitting}}
							android_ripple={{color: colors.light}}
							style={({pressed}) => [
								styles.cta,
								{backgroundColor: colors.primary, borderRadius: radii.pill},
								pressStateStyle(pressed, isSubmitting),
							]}>
							{isSubmitting ? (
								<View testID="confirmation-submitting" style={styles.ctaBusyRow}>
									<ActivityIndicator size="small" color={colors.light} accessible={false} />
									<Text style={[styles.ctaLabel, styles.ctaBusyLabel, {color: colors.light}]}>
										{t('confirmation.submitting')}
									</Text>
								</View>
							) : (
								<Text style={[styles.ctaLabel, {color: colors.light}]}>
									{errorCopy ? t('confirmation.retryCta') : ctaCopy}
								</Text>
							)}
						</Pressable>
					)}
				</>
			)}
		</ScrollView>
	);
}

const styles = StyleSheet.create({
	screen: {
		flex: 1,
	},
	centerColumn: {
		flexGrow: 1,
		justifyContent: 'center',
		alignItems: 'center',
	},
	heading: {
		textAlign: 'center',
	},
	body: {
		marginTop: 16, // md spacing token
		textAlign: 'center',
	},
	iconWrap: {
		marginTop: 32, // xl spacing token
	},
	caption: {
		marginTop: 8, // sm spacing token
		textAlign: 'center',
	},
	error: {
		marginTop: 16, // md spacing token
		textAlign: 'center',
	},
	cta: {
		marginTop: 32, // xl spacing token
		minHeight: 44, // minimum touch target
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
	},
	retryCta: {
		marginTop: 16, // md spacing token
		minHeight: 44, // minimum touch target
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
		borderWidth: 1,
	},
	waiting: {
		marginTop: 24, // lg spacing token
		alignItems: 'center',
	},
	waitingText: {
		marginTop: 16, // md spacing token
		textAlign: 'center',
	},
	waitingCancel: {
		marginTop: 24, // lg spacing token
		minHeight: 44, // minimum touch target
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
		borderWidth: 1,
	},
	ctaLabel: {
		fontWeight: '600',
	},
	ctaBusyRow: {
		flexDirection: 'row',
		alignItems: 'center',
	},
	ctaBusyLabel: {
		marginLeft: 8, // sm spacing token
	},
	ctaPressed: {
		opacity: 0.7,
	},
	ctaBusy: {
		opacity: 0.6,
	},
});

/**
 * Feedback for the confirm / retry buttons. A press dims the button at once, and while the
 * ceremony runs it stays dimmed with a spinner: the first steps (identity, two network submits)
 * run before any prompt or waiting view, and can take many seconds on a slow strand, so without
 * this the tap looked like it did nothing.
 */
function pressStateStyle(pressed: boolean, busy: boolean) {
	if (busy) return styles.ctaBusy;
	return pressed ? styles.ctaPressed : null;
}
