/**
 * registration-runner.ts — the Voter's registration ceremony, run at app level so it outlives the
 * Confirmation screen, plus the check that follows the answer and tells the voter how it ended.
 *
 * Why: the screen used to own the running attempt and cancel it on unmount, so going Back or to
 * another tab stopped the wait for the officer's decision. A voter who pressed Confirm and left was
 * never asked for the fingerprint the answer needs, and never told the outcome.
 *
 * What runs here (the screen keeps the presentation, the finding-11 guard and its own outcome poll):
 *  - One registration run at a time (`startRegistrationRun`), in a session that holds the attempt
 *    memory. The memory survives Try Again, so the inits are re-submitted byte-identical (D-05/D-32);
 *    the stored attempt (registration-attempt-store.ts) is resumed, never forked. Unmounting the screen
 *    no longer ends a run: only Stop does (`stopRegistrationRun`). A screen mounted while a run is
 *    going shows that run; mounted otherwise it starts a fresh session, exactly as a fresh mount did
 *    before (`prepareRegistrationRunForMount`).
 *  - The ceremony itself is the shared `runRegistrationCeremony` (it holds the `registration`
 *    background work, so the wait keeps running on Android when the voter leaves the app). From the
 *    officer's challenge until the run ends, a fingerprint step waiting for the app shows
 *    "Registration approved, open VoteTorrent to confirm" (background-hold-setup.ts).
 *  - A run that ends answered writes the completion record (finding 11), then checks the outcome
 *    10 s after each check ends, for at most 30 min (`OUTCOME_WATCH_*`), under its own `registration-outcome` hold so
 *    Android keeps checking in the background. Registered or refused posts a one-off notice
 *    (`postAppNotice`; Android only, see its iOS note) unless the voter is looking at the
 *    Confirmation screen. While that screen polls, it reports its reads here and the watch does not
 *    read the status a second time (`noteRegistrationStatusRead`).
 *  - App launch (`resumeStoredRegistrationOnLaunch`, RegistrationRunnerHost): a stored attempt whose
 *    registration and association requests are both on the strand resumes its decision wait without
 *    any prompt. It never provisions a key (Android would replace the voting key), never signs again
 *    (a request not confirmed staged halts it quietly, keeping the stored attempt for a press), and
 *    gives up after 30 min unless a screen is showing it.
 *
 *  - Stop (user decision 2026-12-08): pressing Stop marks the stored attempt stopped
 *    (registration-attempt-store.ts), and app launch does not resume a stopped attempt. Confirm or Try
 *    Again clears the mark and resumes it as before. An attempt the app closing or a restart ended has
 *    no mark and still resumes, for at most 30 min.
 *  - Update registration (user decision 2026-12-08): `startRegistrationUpdateRun` runs the shared
 *    `runRegistrationUpdate` in an 'update' session instead of the ceremony: it reads the current voting
 *    key (never provisions), keeps the registrant and its association, has the device key sign the
 *    update, and waits for the office's decision; the outcome is the decision itself ('registered' here
 *    means the new details were applied). Its signed request lives in the session, so Try Again re-sends
 *    it unchanged with no second fingerprint. It writes no stored attempt and no completion record.
 *
 * Logging: string literals and `errorClassName` only (T-62-28-01). The two ceremony lines keep their
 * historical `ConfirmationScreen:` prefix, which the device runs grep for.
 */
import {useSyncExternalStore} from 'react';
import {
	createRegistrationCeremonyMemory,
	createRegistrationUpdateMemory,
	runRegistrationCeremony,
	runRegistrationUpdate,
	throwIfCeremonyStopped,
} from '@votetorrent/workflows/voter';
import type {
	RegistrationCeremonyDraft,
	RegistrationCeremonyEvent,
	RegistrationCeremonyMemory,
	RegistrationUpdateEvent,
	RegistrationUpdateMemory,
} from '@votetorrent/workflows/voter';
import type {ElectionSummary} from '@votetorrent/vote-core';
import {holdBackground, isAppInForeground, postAppNotice} from '@votetorrent/attestation-native';
import {getOrCreateDeviceUser} from './device-user';
import {createDeviceSigner} from './device-signer';
import {resolveAttestationProducer} from './attestation-producer';
import type {AttestationProducer} from './attestation-producer';
import {resolveCurrentElectionId} from './election-read';
import {readRegistrationStatusShared, __resetRegistrationStatusReadsForTests} from './registration-status-reads';
import {classifyAttestationFailure, type AttestationFailureClass} from './attestation-failure';
import {mintRegistrationCodeForSubmit} from './continuity';
import {
	clearRegistrationAttempt,
	clearRegistrationAttemptStopped,
	markRegistrationAttemptStopped,
	readRegistrationAttempt,
	readStoppedRegistrationAttempt,
	writeRegistrationAttempt,
} from './registration-attempt-store';
import {writeRegistrationCompletion} from './registration-completion-store';
import {registrationOutcomeNotice, registrationUpdateOutcomeNotice, setRegistrationAnswerAwaited} from './background-hold-setup';
import {setRegistrationIntent} from './registration-intent';
export {getRegistrationIntent, setRegistrationIntent} from './registration-intent';
export type {RegistrationIntent} from './registration-intent';
import {vtDebug} from './vt-debug';
import {errorClassName} from '../utils/errorClassName';
import {resolveVoterRequestTransports} from '../screens/registration/attach-voter-request-transport';
import type {VoterRequestTransports} from '../screens/registration/attach-voter-request-transport';
import {profileStep} from '../profiler/profile-hooks';

/**
 * The decision wait's clock. It is WALL clock (`Date.now`), so a suspended app cannot extend the deadline.
 * A test seam: tests spy on its two methods, so it is read at call time and never destructured.
 */
export const decisionWaitClock: {now(): number; sleep(ms: number): Promise<void>} = {
	now: () => Date.now(),
	sleep: ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
};

/** After the answer: the app-level outcome check's cadence and cap (wall clock). */
export const OUTCOME_WATCH_INTERVAL_MS = 10_000;
export const OUTCOME_WATCH_MAX_MS = 30 * 60_000;
/** A screen status read this recent stands in for the watch's own read. */
export const SCREEN_READ_FRESH_MS = 15_000;
/** An auto-resumed decision wait (app launch) ends after this, unless a screen is showing it. */
export const AUTO_RESUME_WAIT_MAX_MS = 30 * 60_000;

/** The attestation ceremony's failure classes, the stopped wait, and an update this phone cannot make. */
export type RegistrationRunFailureClass = AttestationFailureClass | 'wait-stopped' | 'update-unavailable';

/** What a session runs: a new registration (the ceremony) or an update of the existing one. */
export type RegistrationRunKind = 'new' | 'update';

/** What a screen shows of the current session. Immutable: every change is a new object. */
export interface RegistrationRunState {
	sessionId: number;
	/** What this session runs (a screen shows a running session by its kind, not by its own intent). */
	kind: RegistrationRunKind;
	/** A run is going (the Confirm button's busy state). */
	running: boolean;
	/** The run is in the officer-decision wait. */
	waiting: boolean;
	/** The run ended with the answer submitted. */
	answered: boolean;
	failureClass: RegistrationRunFailureClass | null;
	/** The attempt's registrant id, for the share-state key; null before one is minted. */
	registrantId: string | null;
	/** The app-level outcome check's result for this session's answer (an update: the office's decision). */
	outcome: 'pending' | 'registered' | 'rejected';
}

export interface RegistrationRunDeps {
	getEngine: <T>(engineName: string, initParams?: unknown) => Promise<T>;
	/** The dev seed's election; callers pass it only in a `__DEV__` build (64 D-28). */
	fallbackElectionId?: string;
	draft: RegistrationCeremonyDraft;
	/** Called once the answer is submitted (the draft is then safe to clear). */
	clearDraft?: () => void;
	/** Attributes a submit to `registration:<registrantId>` (the app's commit tracker). */
	trackSubmit?: <T>(actionKey: string, fn: () => Promise<T>) => Promise<T>;
}

interface RunControl {
	stopRequested: boolean;
	/** Test reset only: ends the run with no state change and no log. */
	silenced: boolean;
	wake: (() => void) | null;
	/** Auto-resume only: the wait gives up after this (wall clock) while no screen shows it. */
	deadlineAt: number | null;
}

interface Session {
	id: number;
	kind: RegistrationRunKind;
	memory: RegistrationCeremonyMemory;
	/** An update session's signed request, reused on Try Again. */
	updateMemory: RegistrationUpdateMemory;
	state: RegistrationRunState;
	control: RunControl | null;
}

let nextSessionId = 1;
let current: Session = freshSession();
let attachedScreens = 0;
let autoResumeTried = false;
/** The run going now (or the last one), so a second start waits on it instead of starting twice. */
let runningPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function freshSession(kind: RegistrationRunKind = 'new'): Session {
	const id = nextSessionId++;
	return {
		id,
		kind,
		memory: createRegistrationCeremonyMemory(),
		updateMemory: createRegistrationUpdateMemory(),
		state: {sessionId: id, kind, running: false, waiting: false, answered: false, failureClass: null, registrantId: null, outcome: 'pending'},
		control: null,
	};
}

function emit(): void {
	for (const listener of [...listeners]) listener();
}

function update(session: Session, patch: Partial<Omit<RegistrationRunState, 'sessionId'>>): void {
	const next = {...session.state, ...patch};
	const changed = (Object.keys(patch) as Array<keyof typeof patch>).some(key => session.state[key] !== next[key]);
	if (!changed) return;
	session.state = next;
	if (session === current) emit();
}

/** The current session's state (the screen's `useSyncExternalStore` snapshot). */
export function getRegistrationRunState(): RegistrationRunState {
	return current.state;
}

/** The current session's attempt memory (read-only use: the finding-11 guard asks if it is empty). */
export function getRegistrationRunMemory(): Readonly<RegistrationCeremonyMemory> {
	return current.memory;
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** The current session, re-rendered on every change. */
export function useRegistrationRun(): RegistrationRunState {
	return useSyncExternalStore(subscribe, getRegistrationRunState);
}

/**
 * A screen about to show the ceremony: it shows the running session when there is one (of whichever
 * kind), otherwise a fresh session of `kind` (fresh memory; a press resumes the stored attempt), as a
 * fresh mount always did. Call once per mount, before the first read of the state.
 */
export function prepareRegistrationRunForMount(kind: RegistrationRunKind = 'new'): void {
	if (!current.state.running) current = freshSession(kind);
}

/** A Confirmation screen is mounted; the returned function says it is gone. Outcome notices skip a looked-at screen. */
export function registerRegistrationScreen(): () => void {
	attachedScreens += 1;
	let done = false;
	return () => {
		if (done) return;
		done = true;
		attachedScreens = Math.max(0, attachedScreens - 1);
	};
}

/**
 * The Stop control: ends the current run's wait at once. Sets no state; the run's own end does. A new
 * registration's stored attempt is marked stopped, so the next app launch does not resume it.
 */
export function stopRegistrationRun(): void {
	const control = current.control;
	if (control) {
		control.stopRequested = true;
		control.wake?.();
		const registrantId = current.memory.registrantId;
		if (current.kind === 'new' && registrantId !== null) void markRegistrationAttemptStopped(registrantId);
	}
}

/** A closed code token or a numeric status code, for the debug line; anything else is dropped. */
function errorCodeOf(err: unknown): string | number | undefined {
	const code = (err as {code?: unknown} | null | undefined)?.code;
	if (typeof code === 'number' && Number.isFinite(code)) return code;
	return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(code) ? code : undefined;
}

/** The app key-value attempt store, as the shared ceremony's store seam. */
const attemptStore = {read: readRegistrationAttempt, write: writeRegistrationAttempt, clear: clearRegistrationAttempt};

/** The auto-resumed run stopped short of anything that needs the voter; its stored attempt is kept. */
const AUTO_RESUME_HALT = 'RegistrationAutoResumeHalt';

function autoResumeHalt(): Error {
	return Object.assign(new Error('The resumed registration needs a press to go on.'), {name: AUTO_RESUME_HALT});
}

/** Auto-resume: the producer never provisions (on Android that replaces the voting key). */
function withoutProvisioning(producer: AttestationProducer): AttestationProducer {
	const wrapped: AttestationProducer = {
		provisionDeviceKey: async () => {
			throw autoResumeHalt();
		},
		getCurrentDeviceKey: () => producer.getCurrentDeviceKey(),
		produce: challenge => producer.produce(challenge),
	};
	if (typeof producer.signDeviceKeyDigest === 'function') {
		const sign = producer.signDeviceKeyDigest.bind(producer);
		wrapped.signDeviceKeyDigest = (digest, options) => (options === undefined ? sign(digest) : sign(digest, options));
	}
	return wrapped;
}

/**
 * Auto-resume: the transports never sign a request again. The association request is already on the
 * strand (re-submitting would cost a fingerprint for an idempotent write), so its submit is skipped;
 * a request not found there, or any registration submit, halts the run quietly.
 */
async function resolveTransportsForAutoResume(
	getEngine: RegistrationRunDeps['getEngine'],
	authorityId: string,
): Promise<VoterRequestTransports | undefined> {
	const transports = await resolveVoterRequestTransports({getEngine, authorityId});
	if (!transports) return transports;
	const association = transports.associationTransport;
	const registration = transports.registrationTransport;
	return {
		registrationRoute: transports.registrationRoute,
		ownAssociationRequestIds: key => transports.ownAssociationRequestIds(key),
		ownStagedRegistrationRequestIds: key => transports.ownStagedRegistrationRequestIds(key),
		registrationTransport: {
			submitRequest: async () => {
				throw autoResumeHalt();
			},
			pollDecisions: cursor => registration.pollDecisions(cursor),
		},
		associationTransport: {
			submitRequest: async (init, requesterKey) => {
				const own = await transports.ownAssociationRequestIds(requesterKey);
				if (!own.includes(init.id)) throw autoResumeHalt();
				return init.id;
			},
			submitAttestation: (answer, requesterKey, sign) => association.submitAttestation(answer, requesterKey, sign),
			pollDecisions: cursor => association.pollDecisions(cursor),
		},
	};
}

/** Synchronises the state's registrant id with the memory (the share-state key). */
function syncRegistrantId(session: Session): void {
	update(session, {registrantId: session.memory.registrantId});
}

function runSession(session: Session, deps: RegistrationRunDeps, mode: {autoResume: boolean}): Promise<void> {
	return profileStep(mode.autoResume ? 'register resumed' : 'register', () => runSessionUnprofiled(session, deps, mode));
}

async function runSessionUnprofiled(session: Session, deps: RegistrationRunDeps, mode: {autoResume: boolean}): Promise<void> {
	const control: RunControl = {
		stopRequested: false,
		silenced: false,
		wake: null,
		deadlineAt: mode.autoResume ? Date.now() + AUTO_RESUME_WAIT_MAX_MS : null,
	};
	session.control = control;
	update(session, {running: true, waiting: false, answered: false, failureClass: null, outcome: 'pending'});
	const isStopped = (): boolean =>
		control.silenced ||
		control.stopRequested ||
		(control.deadlineAt !== null && attachedScreens === 0 && Date.now() >= control.deadlineAt);
	// Which step of the ceremony was running, for the debug-only failure line below.
	let step = 'identity';
	try {
		// The voter's OWN device identity (secp256k1), read first (62-REVIEW WR-04) so a permanently lost
		// identity reaches the recovery view. It prompts nothing: the identity wrap alias is requireAuth:false.
		// Never the officer signer (D-01/D-07).
		const deviceUser = await getOrCreateDeviceUser('Device User');
		throwIfCeremonyStopped(isStopped);
		const deviceSign = await createDeviceSigner('Device User');
		throwIfCeremonyStopped(isStopped);
		// D-11: resolved once per run, after the identity read; synchronous, neither prompts nor provisions.
		const producer = mode.autoResume ? withoutProvisioning(resolveAttestationProducer()) : resolveAttestationProducer();
		// Run 2026-12-08: a failed decision read no longer ends the wait (the shared ceremony retries it);
		// each one is logged here, class only. A spread, so this compiles against a workflows build with or
		// without the hook.
		const waitReadLog = {
			onWaitReadError: (err: unknown, consecutiveFailures: number) => {
				console.warn('ConfirmationScreen: decision read failed, retrying:', errorClassName(err));
				vtDebug('registration', 'decision-read-retry', {failures: consecutiveFailures, class: errorClassName(err)});
			},
		};
		await runRegistrationCeremony({
			...waitReadLog,
			getEngine: deps.getEngine,
			deviceUser,
			deviceSign,
			producer,
			store: attemptStore,
			memory: session.memory,
			draft: deps.draft,
			// WR-03 / 64 D-28: the joined network's current election; the dev seed stands in only for an
			// EMPTY list in a dev build (the caller passes it only then).
			resolveElectionId: () => resolveCurrentElectionId({getEngine: deps.getEngine, fallbackElectionId: deps.fallbackElectionId}),
			// D-28/D-29/D-32: the joined network's own strand, P2P by default or the REST bridge for registration.
			resolveTransports: authorityId =>
				mode.autoResume
					? resolveTransportsForAutoResume(deps.getEngine, authorityId)
					: resolveVoterRequestTransports({getEngine: deps.getEngine, authorityId}),
			// D-45: the registration code, from the SAME identity-key signer that signs the request.
			mintRegistrationCode: (registrantId, sign) => mintRegistrationCodeForSubmit(deps.getEngine, registrantId, sign),
			trackSubmit: deps.trackSubmit ?? (<T>(_actionKey: string, fn: () => Promise<T>) => fn()),
			now: () => decisionWaitClock.now(),
			// Stop wakes a sleeping wait at once, instead of after the interval.
			sleep: ms =>
				new Promise<void>(resolve => {
					control.wake = resolve;
					decisionWaitClock.sleep(ms).then(resolve, resolve);
				}),
			shouldStop: isStopped,
			onStep: (event: RegistrationCeremonyEvent) => {
				if (control.silenced) return;
				if (event.type === 'step') {
					step = event.step;
					syncRegistrantId(session);
					if (event.step === 'decision-wait') update(session, {waiting: true});
					return;
				}
				syncRegistrantId(session);
				if (event.milestone === 'decision-received') {
					update(session, {waiting: false});
					// From the challenge on, a fingerprint step waiting for the app says the registration was approved.
					if (event.status === 'c') setRegistrationAnswerAwaited(true);
				}
			},
		});

		// Finding 11: remember that this phone finished, BEFORE anything else, so a later Register now for
		// this election asks before replacing the key. Best-effort, never throws.
		const finished = session.memory;
		const authorityId = finished.associationRequestInit?.authorityId;
		if (finished.electionId && finished.registrantId && finished.deviceKey && authorityId) {
			await writeRegistrationCompletion({
				version: 1,
				electionId: finished.electionId,
				authorityId,
				registrantId: finished.registrantId,
				deviceKey: finished.deviceKey,
				completedAt: new Date().toISOString(),
			});
		}
		if (control.silenced) return;
		// The authority's driver processes the answer separately, so success is not claimed here: the
		// screen shows an honest pending state and the outcome check below finds the decision.
		deps.clearDraft?.();
		update(session, {answered: true});
		if (finished.electionId && finished.registrantId && finished.associationRequestId && authorityId) {
			startOutcomeWatch({
				sessionId: session.id,
				getEngine: deps.getEngine,
				electionId: finished.electionId,
				authorityId,
				registrantId: finished.registrantId,
				associationRequestId: finished.associationRequestId,
			});
		}
	} catch (err) {
		if (control.silenced) return;
		const name = err instanceof Error ? err.name : undefined;
		if (name === AUTO_RESUME_HALT) {
			vtDebug('registration', 'auto-resume-halted', {step});
			return;
		}
		if (name === 'DecisionWaitStoppedError') {
			if (mode.autoResume && !control.stopRequested) {
				// The launch resume gave up unseen: nothing failed, and the stored attempt is kept for a press.
				vtDebug('registration', 'auto-resume-expired', {step});
				return;
			}
			// 64 D-27: closed literal tokens only, never an id, nonce or cursor.
			console.info('ConfirmationScreen: decision wait: stopped');
			update(session, {failureClass: 'wait-stopped'});
			return;
		}
		console.error('ConfirmationScreen: registration ceremony failed:', errorClassName(err));
		// Release builds too (2026-12-21: the Samsung's failure left only 'QuereusError', a wrapped dial
		// failure). The cause's class name only, never a message, key or id (T-62-28-01 scans this call).
		const failureCause = (err as {cause?: unknown} | null | undefined)?.cause;
		console.info('ConfirmationScreen: registration ceremony failure cause:', errorClassName(failureCause));
		// Off unless the __DEV__ debug switch is on: the step, the class, a code and the cause's class
		// name — never a message, key, id or code value beyond a closed token.
		vtDebug('registration', 'ceremony-failed', {
			step,
			class: errorClassName(err),
			code: errorCodeOf(err),
			cause: errorClassName((err as {cause?: unknown} | null | undefined)?.cause),
		});
		// D-09/T-45-06-04: a generic UX class; raw reject codes and messages never reach the UI.
		update(session, {failureClass: classifyAttestationFailure(err)});
	} finally {
		setRegistrationAnswerAwaited(false);
		if (session.control === control) session.control = null;
		if (!control.silenced) update(session, {running: false, waiting: false});
	}
}

/**
 * Starts a run in the current session (Confirm, Try Again, Register again). A run already going is
 * not started twice; its promise settles when it ends. Never rejects: failures land in the state.
 */
export function startRegistrationRun(deps: RegistrationRunDeps): Promise<void> {
	const session = current;
	if (session.state.running) return runningPromise ?? Promise.resolve();
	// A press resumes a stopped attempt as before: the mark only keeps app launch from resuming it.
	void clearRegistrationAttemptStopped();
	const run = runSession(session, deps, {autoResume: false});
	runningPromise = run;
	return run;
}

/**
 * Starts (or, on Try Again, resumes) an update run in the current session. Never rejects: failures land
 * in the state. A run already going is not started twice.
 */
export function startRegistrationUpdateRun(deps: RegistrationRunDeps): Promise<void> {
	if (current.state.running) return runningPromise ?? Promise.resolve();
	if (current.kind !== 'update') current = freshSession('update');
	const run = runUpdateSession(current, deps);
	runningPromise = run;
	return run;
}

/** An update run: the shared `runRegistrationUpdate`, its decision as the outcome. */
async function runUpdateSession(session: Session, deps: RegistrationRunDeps): Promise<void> {
	const control: RunControl = {stopRequested: false, silenced: false, wake: null, deadlineAt: null};
	session.control = control;
	update(session, {running: true, waiting: false, answered: false, failureClass: null, outcome: 'pending'});
	const isStopped = (): boolean => control.silenced || control.stopRequested;
	let step = 'identity';
	try {
		const deviceUser = await getOrCreateDeviceUser('Device User');
		throwIfCeremonyStopped(isStopped);
		const deviceSign = await createDeviceSigner('Device User');
		throwIfCeremonyStopped(isStopped);
		const result = await runRegistrationUpdate({
			getEngine: deps.getEngine,
			deviceUser,
			deviceSign,
			producer: resolveAttestationProducer(),
			memory: session.updateMemory,
			draft: deps.draft,
			resolveElectionId: () => resolveCurrentElectionId({getEngine: deps.getEngine, fallbackElectionId: deps.fallbackElectionId}),
			resolveTransports: authorityId => resolveVoterRequestTransports({getEngine: deps.getEngine, authorityId}),
			trackSubmit: deps.trackSubmit ?? (<T>(_actionKey: string, fn: () => Promise<T>) => fn()),
			onWaitReadError: (err: unknown, consecutiveFailures: number) => {
				console.warn('ConfirmationScreen: update decision read failed, retrying:', errorClassName(err));
				vtDebug('registration', 'update-decision-read-retry', {failures: consecutiveFailures, class: errorClassName(err)});
			},
			now: () => decisionWaitClock.now(),
			sleep: ms =>
				new Promise<void>(resolve => {
					control.wake = resolve;
					decisionWaitClock.sleep(ms).then(resolve, resolve);
				}),
			shouldStop: isStopped,
			onStep: (event: RegistrationUpdateEvent) => {
				if (control.silenced) return;
				// The share-state key (`registration:<registrantId>`), once the request names its registrant.
				update(session, {registrantId: session.updateMemory.requestInit?.payload.registrant.id ?? null});
				if (event.type === 'step') {
					step = event.step;
					if (event.step === 'decision-wait') update(session, {waiting: true});
					return;
				}
				if (event.milestone === 'decision-received') update(session, {waiting: false});
			},
		});
		if (control.silenced) return;
		const outcome = result.outcome === 'approved' ? 'registered' : 'rejected';
		if (outcome === 'registered') deps.clearDraft?.();
		update(session, {answered: true, outcome, registrantId: result.registrantId});
		vtDebug('registration', 'update-outcome', {outcome});
		// The voter looking at this screen sees the outcome there; anywhere else gets the notice (Android).
		const shownHere = isAppInForeground() && attachedScreens > 0 && current.id === session.id;
		if (!shownHere) {
			try {
				await postAppNotice(registrationUpdateOutcomeNotice(outcome));
			} catch {
				// A refused notice permission never turns a decided update into a failure.
			}
		}
	} catch (err) {
		if (control.silenced) return;
		const name = err instanceof Error ? err.name : undefined;
		if (name === 'DecisionWaitStoppedError') {
			console.info('ConfirmationScreen: update decision wait: stopped');
			update(session, {failureClass: 'wait-stopped'});
			return;
		}
		console.error('ConfirmationScreen: registration update failed:', errorClassName(err));
		vtDebug('registration', 'update-failed', {step, class: errorClassName(err), code: errorCodeOf(err)});
		update(session, {failureClass: name === 'RegistrationUpdateUnavailableError' ? 'update-unavailable' : classifyAttestationFailure(err)});
	} finally {
		if (session.control === control) session.control = null;
		if (!control.silenced) update(session, {running: false, waiting: false});
	}
}

/** Auto-resume's draft: never read, since only an attempt whose registration request is staged resumes. */
const NO_DRAFT: RegistrationCeremonyDraft = {
	firstName: '',
	lastName: '',
	dob: '',
	email: '',
	phone: '',
	addressLine1: '',
	addressLine2: '',
	addressLine3: '',
	party: '',
};

/**
 * App launch: resumes the stored attempt's decision wait, without any prompt, when both of its
 * requests are on the strand. Once per process; never when a run is going. Resolves whether it started.
 */
export async function resumeStoredRegistrationOnLaunch(deps: Omit<RegistrationRunDeps, 'draft' | 'clearDraft'>): Promise<boolean> {
	if (autoResumeTried) return false;
	autoResumeTried = true;
	if (current.state.running) return false;
	const stored = await readRegistrationAttempt();
	if (stored === null || !stored.registrationStaged || stored.association === null) return false;
	// The voter pressed Stop on this attempt: only their own press resumes it (user decision 2026-12-08).
	if ((await readStoppedRegistrationAttempt()) === stored.registrantId) {
		vtDebug('registration', 'auto-resume-skipped', {reason: 'stopped'});
		return false;
	}
	if (current.state.running) return false;
	const session = freshSession();
	current = session;
	emit();
	vtDebug('registration', 'auto-resume', {});
	runningPromise = runSession(session, {...deps, draft: NO_DRAFT}, {autoResume: true});
	return true;
}

// ---- After the answer: the outcome check and its notices ----

interface OutcomeWatch {
	sessionId: number;
	getEngine: RegistrationRunDeps['getEngine'];
	electionId: string;
	authorityId: string;
	registrantId: string;
	associationRequestId: string;
	startedAt: number;
	timer: ReturnType<typeof setTimeout> | null;
	release: (() => void) | null;
	finished: boolean;
	lastScreenReadAt: number;
	cursors: {association?: string; registration?: string};
}

let watch: OutcomeWatch | null = null;

function startOutcomeWatch(init: Pick<OutcomeWatch, 'sessionId' | 'getEngine' | 'electionId' | 'authorityId' | 'registrantId' | 'associationRequestId'>): void {
	if (watch) endWatch(watch);
	const next: OutcomeWatch = {
		...init,
		startedAt: Date.now(),
		timer: null,
		// Android keeps checking with the app in the background (a foreground service says so); iOS gives seconds.
		release: holdBackground('registration-outcome'),
		finished: false,
		lastScreenReadAt: 0,
		cursors: {},
	};
	watch = next;
	schedule(next);
}

function schedule(w: OutcomeWatch): void {
	if (w.finished) return;
	w.timer = setTimeout(() => {
		w.timer = null;
		void tick(w);
	}, OUTCOME_WATCH_INTERVAL_MS);
}

function endWatch(w: OutcomeWatch): void {
	w.finished = true;
	if (w.timer !== null) clearTimeout(w.timer);
	w.timer = null;
	const release = w.release;
	w.release = null;
	release?.();
	if (watch === w) watch = null;
}

/** True once a decision notice refuses this answer ('r' on the association request, or on the registration request). */
async function readRefused(w: OutcomeWatch): Promise<boolean> {
	const transports = await resolveVoterRequestTransports({getEngine: w.getEngine, authorityId: w.authorityId});
	if (!transports) return false;
	let refused = false;
	for (const notice of await transports.associationTransport.pollDecisions(w.cursors.association)) {
		w.cursors.association = notice.cursor;
		if (notice.requestId === w.associationRequestId && notice.status === 'r') refused = true;
	}
	// The registration request's own decision, on the strand only (the REST bridge is not polled every 10 s).
	if (transports.registrationRoute === 'peer') {
		for (const notice of await transports.registrationTransport.pollDecisions(w.cursors.registration)) {
			w.cursors.registration = notice.cursor;
			if (notice.requestId === w.registrantId && notice.status === 'r') refused = true;
		}
	}
	return refused;
}

async function tick(w: OutcomeWatch): Promise<void> {
	if (w.finished) return;
	if (Date.now() - w.startedAt >= OUTCOME_WATCH_MAX_MS) {
		vtDebug('registration', 'outcome-watch-expired', {});
		endWatch(w);
		return;
	}
	try {
		// Registered first: it is the usual outcome, and the two decision polls below took 138 s and
		// 177 s on a 1,000-voter network (Redmi 8, 2026-12-22), which held a registered phone's notice
		// back by that much. A refused answer never reads as registered (no Association row for this key).
		// The Confirmation screen's own poll may have just read the status; then this one is skipped.
		if (Date.now() - w.lastScreenReadAt >= SCREEN_READ_FRESH_MS) {
			// The shared read (registration-status-reads.ts): joins the screen's reads, never piles on them.
			const result = await readRegistrationStatusShared({
				getEngine: w.getEngine,
				// Read-only device key (never provisionDeviceKey, which rotates the Android key).
				getCurrentDeviceKey: () => resolveAttestationProducer().getCurrentDeviceKey(),
				electionId: w.electionId,
			});
			if (w.finished) return;
			if (result.kind === 'registered') {
				await finishWatch(w, 'registered');
				return;
			}
		}
		if (await readRefused(w)) {
			await finishWatch(w, 'rejected');
			return;
		}
		if (w.finished) return;
	} catch (err) {
		// An unreadable status or decision keeps the check going; the next tick reads again.
		vtDebug('registration', 'outcome-read-failed', {class: errorClassName(err)});
	}
	schedule(w);
}

/** The election's display name for the notice, best-effort. */
async function electionTitle(w: OutcomeWatch): Promise<string | undefined> {
	try {
		const engine = await w.getEngine<{getElections(): Promise<ElectionSummary[]>}>('elections');
		const match = (await engine.getElections()).find(summary => summary.id === w.electionId);
		return match?.title || undefined;
	} catch {
		return undefined;
	}
}

async function finishWatch(w: OutcomeWatch, outcome: 'registered' | 'rejected'): Promise<void> {
	if (w.finished) return;
	w.finished = true;
	if (w.timer !== null) clearTimeout(w.timer);
	w.timer = null;
	if (current.id === w.sessionId) update(current, {outcome});
	vtDebug('registration', 'outcome', {outcome});
	try {
		// The voter looking at the Confirmation screen that shows this answer sees the outcome there; anywhere
		// else (another screen, a fresh registration, another app, a locked phone) gets the notice. iOS posts
		// nothing (postAppNotice).
		const shownHere = isAppInForeground() && attachedScreens > 0 && current.id === w.sessionId;
		if (!shownHere) {
			const name = await electionTitle(w);
			await postAppNotice(registrationOutcomeNotice(outcome, name));
		}
	} finally {
		// Posted first, then the hold goes: its ongoing notification leaves as this notice arrives.
		endWatch(w);
	}
}

/**
 * The Confirmation screen's own status read, reported here: it stands in for the watch's next read,
 * and a registered result finishes the watch (with a notice only if the app is not on screen).
 */
export function noteRegistrationStatusRead(kind: string): void {
	const w = watch;
	if (!w || w.finished) return;
	w.lastScreenReadAt = Date.now();
	if (kind === 'registered') void finishWatch(w, 'registered');
}

/** Diagnostics and test seam. */
export function registrationRunnerState(): {sessionId: number; attachedScreens: number; watching: boolean; autoResumeTried: boolean} {
	return {sessionId: current.id, attachedScreens, watching: watch !== null && !watch.finished, autoResumeTried};
}

/** Test seam: ends any run silently, drops the outcome check and starts over with a fresh session. */
export function __resetRegistrationRunnerForTests(): void {
	const control = current.control;
	if (control) {
		control.silenced = true;
		control.wake?.();
	}
	if (watch) endWatch(watch);
	watch = null;
	runningPromise = null;
	current = freshSession();
	attachedScreens = 0;
	autoResumeTried = false;
	setRegistrationIntent('new');
	setRegistrationAnswerAwaited(false);
	__resetRegistrationStatusReadsForTests();
}
