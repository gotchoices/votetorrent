/**
 * keyholder-dkg-poll.ts — when the key-generation runner keeps driving a seat, and when the Keyholder
 * page shows its "keeps going by itself" notice.
 *
 * Key generation runs in rounds, and each round needs the other keyholders' previous round. The
 * app-level runner (engines/keyholder-dkg-runner.ts) re-checks every `DKG_POLL_INTERVAL_MS` on every
 * page and in the background, so each round that becomes due runs without the keyholder reopening
 * anything. A check with nothing due never prompts (the driver's own gate).
 *
 * Pure: no React, no timers. The runner owns the interval.
 */
import type { KeyholderDkgRowState } from './keyholder-dkg-driver';

/** How often the runner re-checks for a due round. */
export const DKG_POLL_INTERVAL_MS = 10_000;

/**
 * How often the runner re-checks while every seat it drives is waiting on other people ('pending': the
 * other keyholders have not accepted or bound yet, an invitation is still open, or nothing is due here).
 * Nothing this phone does can move such a seat, and each check is a full key-generation status read: on a
 * Redmi 8 that is seconds of JS every 10 s, which slowed every screen (2026-12-07). A change to a
 * key-generation table re-checks at once (KeyholderDkgRunnerHost), so this is only the fallback.
 */
export const DKG_IDLE_POLL_INTERVAL_MS = 60_000;

/**
 * Whether the runner keeps re-checking a seat after a drive.
 * Stops on a terminal state (complete, failed, a threshold that can never run), and after the
 * keyholder declined a prompt (`authDenied`): re-prompting every few seconds would be a nag, so it
 * waits for the keyholder to reopen the Keyholder page or the Tasks tab. A failed read (`loading`) or a peer that is not
 * reachable yet keeps checking.
 */
export function keyholderDkgKeepsPolling(state: KeyholderDkgRowState | null, authDenied: boolean): boolean {
	if (authDenied) return false;
	switch (state) {
		case 'complete':
		case 'failed':
		case 'thresholdTooLow':
			return false;
		default:
			return true;
	}
}

/** Whether to tell the keyholder that key generation keeps going by itself: a round is running. */
export function keyholderDkgShowsStayNotice(state: KeyholderDkgRowState | null): boolean {
	return state === 'inProgress' || state === 'complaint';
}
