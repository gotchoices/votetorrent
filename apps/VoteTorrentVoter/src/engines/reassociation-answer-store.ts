/**
 * reassociation-answer-store.ts: the device-change request whose challenge this phone has already
 * answered, so a later visit to "Continue on another device" does not answer it again.
 *
 * Why (run 2026-12-08 finding 13): the screen kept "answered" only in a ref, so every re-open started
 * from `answered = false`, found the same challenge-issued notice, and answered it again. Answering
 * signs with the device key, so each re-open raised a fingerprint prompt, and the second answer could
 * never help: the first one is already staged on this phone, and a re-submit is refused as
 * 'duplicate-request-id'. A request moves `p -> c -> a/r` and gets exactly one challenge nonce, so the
 * request id alone says whether its challenge was answered.
 *
 * Only the latest answered request id is kept (no key, no nonce, no personal data). It is not a status
 * source: approval and rejection still come from the authority's decision notices. Every function is
 * best-effort and never throws; an unreadable store reads as "not answered", which costs one prompt.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {vtDebug} from './vt-debug';

export const REASSOCIATION_ANSWER_KEY = 'votetorrent.reassociationAnswered.v1';

/** True when this phone already answered the challenge of `requestId`. Never throws. */
export async function hasAnsweredReassociation(requestId: string): Promise<boolean> {
	try {
		const raw = await AsyncStorage.getItem(REASSOCIATION_ANSWER_KEY);
		if (raw === null) return false;
		const parsed = JSON.parse(raw) as {version?: unknown; requestId?: unknown} | null;
		return parsed !== null && typeof parsed === 'object' && parsed.version === 1 && parsed.requestId === requestId;
	} catch (err) {
		vtDebug('continuity', 'answer-read-failed', {class: err instanceof Error ? err.name : typeof err});
		return false;
	}
}

/** Records that this phone answered the challenge of `requestId`. Never throws. */
export async function recordAnsweredReassociation(requestId: string): Promise<void> {
	try {
		await AsyncStorage.setItem(REASSOCIATION_ANSWER_KEY, JSON.stringify({version: 1, requestId}));
	} catch (err) {
		vtDebug('continuity', 'answer-write-failed', {class: err instanceof Error ? err.name : typeof err});
	}
}
