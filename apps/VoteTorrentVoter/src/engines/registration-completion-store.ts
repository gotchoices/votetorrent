/**
 * registration-completion-store.ts: remembers that this phone finished a registration ceremony for an
 * election, so starting registration again for that election is never silent.
 *
 * Why (run 2026-12-08, finding 11): the emulator voter finished registration and association, but its
 * home screen still read "You are not registered" because its strand was a sync behind. Register now
 * was run again. The finished ceremony had cleared its attempt (registration-attempt-store.ts), so the
 * new run started from nothing: the DeviceAttestation probe and the ceremony each called
 * `provisionDeviceKey()`, which on Android deletes and regenerates the voting key. The association the
 * officer had already approved named the old key, so the voter could no longer vote ("voting key has
 * changed"), and the officer's one-device-per-registrant rule (D-06) refused the second registrant.
 *
 * This record is written when a ceremony on this phone ends with the attestation answer submitted,
 * and is removed only when the voter explicitly chooses "Register again", which replaces the key.
 * `findCompletedRegistrationAtRisk` says whether a fresh registration would undo it: the record exists,
 * its voting key is still this phone's current key, and the joined network's current election is the
 * record's election (or cannot be read right now, which keeps the guard up rather than risk the key).
 *
 * This is NOT a status source. "Registered / pending" still comes only from the authority-signed rows
 * (registration-status.ts, D-23); the record only says what this phone already did. It holds no
 * personal data: election, authority and registrant ids, the P-256 PUBLIC key, and a timestamp.
 *
 * Every function is best-effort and never throws: an unreadable store reads as "no record", and a
 * failed write only loses the guard.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {resolveCurrentElectionId} from './election-read';
import {vtDebug} from './vt-debug';

export const REGISTRATION_COMPLETION_KEY = 'votetorrent.registrationCompleted.v1';

export interface RegistrationCompletionRecord {
	version: 1;
	electionId: string;
	authorityId: string;
	/** Also the registration request's id. */
	registrantId: string;
	/** The P-256 PUBLIC key the completed association request named: the phone's voting key. */
	deviceKey: string;
	/** ISO time this phone sent its attestation answer. */
	completedAt: string;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function isRecord(v: unknown): v is RegistrationCompletionRecord {
	const r = v as RegistrationCompletionRecord;
	return (
		r !== null &&
		typeof r === 'object' &&
		r.version === 1 &&
		isNonEmptyString(r.electionId) &&
		isNonEmptyString(r.authorityId) &&
		isNonEmptyString(r.registrantId) &&
		isNonEmptyString(r.deviceKey) &&
		isNonEmptyString(r.completedAt) &&
		!Number.isNaN(Date.parse(r.completedAt))
	);
}

/** The stored record, or null when there is none or it is unreadable or malformed. Never throws. */
export async function readRegistrationCompletion(): Promise<RegistrationCompletionRecord | null> {
	try {
		const raw = await AsyncStorage.getItem(REGISTRATION_COMPLETION_KEY);
		if (raw === null) return null;
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : null;
	} catch (err) {
		vtDebug('registration', 'completion-read-failed', {class: err instanceof Error ? err.name : typeof err});
		return null;
	}
}

/** Replaces the stored record with only its known fields. Never throws. */
export async function writeRegistrationCompletion(record: RegistrationCompletionRecord): Promise<void> {
	try {
		const stripped: RegistrationCompletionRecord = {
			version: 1,
			electionId: record.electionId,
			authorityId: record.authorityId,
			registrantId: record.registrantId,
			deviceKey: record.deviceKey,
			completedAt: record.completedAt,
		};
		await AsyncStorage.setItem(REGISTRATION_COMPLETION_KEY, JSON.stringify(stripped));
	} catch (err) {
		vtDebug('registration', 'completion-write-failed', {class: err instanceof Error ? err.name : typeof err});
	}
}

/** Removes the stored record (the voter chose to register again). Never throws. */
export async function clearRegistrationCompletion(): Promise<void> {
	try {
		await AsyncStorage.removeItem(REGISTRATION_COMPLETION_KEY);
	} catch (err) {
		vtDebug('registration', 'completion-clear-failed', {class: err instanceof Error ? err.name : typeof err});
	}
}

/** The producer's "no usable key" reject codes: there is then no voting key left to protect. */
function isDeviceKeyGone(err: unknown): boolean {
	const code = (err as {code?: unknown} | null | undefined)?.code;
	return code === 'DEVICE_KEY_ABSENT' || code === 'DEVICE_KEY_INVALIDATED';
}

export interface CompletedRegistrationDeps {
	getEngine: <T>(engineName: string, initParams?: unknown) => Promise<T>;
	/** READ-ONLY current key lookup (the producer's `getCurrentDeviceKey`), never `provisionDeviceKey`. */
	getCurrentDeviceKey: () => Promise<{publicKey: string}>;
	/** The dev seed's election, used only when the list is empty in a dev build (as the ceremony does). */
	fallbackElectionId?: string;
}

/**
 * The registration this phone completed that a fresh ceremony would undo, or null. Never throws.
 *
 * Null when: there is no record; the phone has no voting key (absent or invalidated); the phone's key
 * differs from the record's (it was already replaced); or the network's current election is known and
 * is another election. A key or election read that fails for any other reason keeps the record, so the
 * voter is asked before the key is replaced rather than after.
 */
export async function findCompletedRegistrationAtRisk(deps: CompletedRegistrationDeps): Promise<RegistrationCompletionRecord | null> {
	const record = await readRegistrationCompletion();
	if (record === null) return null;
	try {
		const {publicKey} = await deps.getCurrentDeviceKey();
		if (publicKey !== record.deviceKey) return null;
	} catch (err) {
		if (isDeviceKeyGone(err)) return null;
		vtDebug('registration', 'completion-key-read-failed', {class: err instanceof Error ? err.name : typeof err});
	}
	try {
		const electionId = await resolveCurrentElectionId({
			getEngine: deps.getEngine as Parameters<typeof resolveCurrentElectionId>[0]['getEngine'],
			fallbackElectionId: deps.fallbackElectionId,
		});
		if (electionId !== undefined && electionId !== record.electionId) return null;
	} catch (err) {
		vtDebug('registration', 'completion-election-read-failed', {class: err instanceof Error ? err.name : typeof err});
	}
	return record;
}
