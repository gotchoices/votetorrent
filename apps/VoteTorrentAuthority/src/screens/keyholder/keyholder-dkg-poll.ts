/**
 * keyholder-dkg-poll.ts — when the open Keyholder screen keeps driving key generation by itself.
 *
 * Key generation runs in rounds, and each round needs the other keyholders' previous round. The
 * screen drives a round on focus; while it stays focused it now re-checks every
 * `DKG_POLL_INTERVAL_MS`, so a keyholder opens their seat once and stays on it instead of leaving
 * and reopening it for every round. A check with nothing due never prompts (the driver's own
 * gate), so prompts still appear only while the keyholder is looking at this screen.
 *
 * Pure: no React, no timers. The screen owns the interval.
 */
import type { KeyholderDkgRowState } from './keyholder-dkg-driver';

/** How often the focused screen re-checks for a due round. */
export const DKG_POLL_INTERVAL_MS = 10_000;

/**
 * Whether the focused screen keeps re-checking after a drive.
 * Stops on a terminal state (complete, failed, a threshold that can never run), and after the
 * keyholder declined a prompt (`authDenied`): re-prompting every few seconds would be a nag, so it
 * waits for the keyholder to reopen the screen. A failed read (`loading`) or a peer that is not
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

/** Whether to tell the keyholder to keep the screen on and stay on this page: a round is running. */
export function keyholderDkgShowsStayNotice(state: KeyholderDkgRowState | null): boolean {
	return state === 'inProgress' || state === 'complaint';
}
