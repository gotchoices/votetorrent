/**
 * useBallot (42-REVIEW IN-01) — centralizes the identical "live-guarded fetch-on-mount" effect
 * that was duplicated verbatim across BallotScreen/IndividualQuestionScreen/ReviewSubmitScreen:
 * `let live = true; getBallot().then(result => { if (live) setBallot(result); }); return () => {
 * live = false; };`.
 *
 * Takes `getBallot` as a PARAMETER rather than calling `useVoterApp()` internally, so each
 * screen still makes its own literal `useVoterApp()` call — preserving SHELL-03/D-06's
 * source-scan-enforced "every screen calls useVoterApp(" convention
 * (`__tests__/no-inline-mock-imports.test.ts`). A screen-invisible `useVoterApp()` call buried
 * inside this hook would silently fail that gate.
 *
 * `getBallot` is a real engine read and rejects when there is no election to read, so the hook
 * also reports `failed` — screens render an unavailable state instead of an empty ballot that
 * looks like a loading one forever.
 */
import {useCallback, useEffect, useState} from 'react';
import type {VoterBallot} from '../providers/types';
import {vtDebug} from '../engines/vt-debug';

/** The ballot the app last loaded, for the ballot screens' loading placeholders. Display data only. */
let lastLoadedBallot: VoterBallot | null = null;
export function getLastLoadedBallot(): VoterBallot | null {
	return lastLoadedBallot;
}

/** After a failed or empty read the hook reads again by itself this often, this many times. */
export const BALLOT_RETRY_MS = 5_000;
export const BALLOT_RETRY_LIMIT = 6;

export function useBallot(getBallot: () => Promise<VoterBallot>): {ballot: VoterBallot | null; failed: boolean; retry: () => void} {
	const [ballot, setBallot] = useState<VoterBallot | null>(null);
	const [failed, setFailed] = useState(false);
	const [attempt, setAttempt] = useState(0);
	const retry = useCallback(() => setAttempt(n => n + 1), []);

	useEffect(() => {
		let live = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let tries = 0;
		// Device run 2026-12-30: just after voting opened the first reads failed and the page stayed on
		// "not available" until the voter went back and tried again. A failed read, or one that finds
		// no question yet, is now read again in the background, and the screen shows the ballot once it lands.
		const again = (): void => {
			if (live && tries < BALLOT_RETRY_LIMIT) {
				tries++;
				timer = setTimeout(read, BALLOT_RETRY_MS);
			}
		};
		const read = (): void => {
			getBallot().then(
				result => {
					if (!live) {
						return;
					}
					lastLoadedBallot = result;
					setBallot(result);
					setFailed(false);
					if (result.offices.length === 0) {
						again();
					}
				},
				(error: unknown) => {
					// The ballot screens never write to the console; debug builds can show the error's type only.
					vtDebug('ballot', 'read-failed', {error: error instanceof Error ? error.name : typeof error});
					if (live) {
						setFailed(true);
						again();
					}
				},
			);
		};
		setFailed(false);
		read();
		return () => {
			live = false;
			if (timer !== undefined) {
				clearTimeout(timer);
			}
		};
	}, [getBallot, attempt]);

	return {ballot, failed, retry};
}
