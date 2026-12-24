/**
 * key-release-failure-log.ts — the log line for a key release failure (run 2026-12-08: both first releases said
 * "couldn't release the share", one had in fact written it, and nothing was logged). The shared ceremony reports
 * each failure with its step; KeyReleaseScreen passes `logKeyReleaseFailure` as the ceremony's `onFailure`, which
 * writes one log-safe line per report: the step, what the ceremony did about it (retrying, recorded, failed) and the
 * error's class, code and scrubbed message (errorLogSummary: no hex runs, no ids, no quoted text, no JSON), so never
 * any share material.
 *
 * It lives here, not in the `key-release-ceremony.ts` binding, because that binding's value imports are pinned to
 * AsyncStorage and the shared package (keyholder-session-leaf.guard.test.ts).
 */
import { errorLogSummary } from '../../utils/errorLogSummary';
import { diagnosticTrace } from '../../utils/diagnosticTrace';

/** The shared ceremony's failure report (`KeyReleaseFailureReport`), read structurally. */
export interface KeyReleaseFailureLogReport {
	step: string;
	error: unknown;
	disposition: string;
}

const LOG_TOKEN = /^[a-z-]{1,32}$/;

/** One log-safe line for a release failure. */
export function formatKeyReleaseFailure(report: KeyReleaseFailureLogReport): string {
	const step = LOG_TOKEN.test(report.step) ? report.step : 'unknown';
	const outcome = LOG_TOKEN.test(report.disposition) ? report.disposition : 'unknown';
	return `[key-release] step=${step} outcome=${outcome} ${errorLogSummary(report.error)}`;
}

/** The `onFailure` reporter KeyReleaseScreen hands the ceremony. */
export function logKeyReleaseFailure(report: KeyReleaseFailureLogReport): void {
	diagnosticTrace(formatKeyReleaseFailure(report));
}
