/**
 * diagnosticTrace — one line of refresh diagnostics (`[strand-changes]`, `[elections-load]`, …) in the
 * device log, in every build: tester APKs are release builds, and these lines are how a missed refresh is
 * traced on a phone (`adb logcat -s ReactNativeJS`). Callers pass closed tokens and counts only, never a
 * strand id, a network hash or row data.
 *
 * Silent under Jest: screen tests assert that a render writes nothing to the console.
 */
// Jest sets JEST_WORKER_ID in every worker. React Native's `process` carries only NODE_ENV, so on a phone this is false.
const UNDER_JEST = typeof process !== 'undefined' && process.env?.JEST_WORKER_ID !== undefined;

export function diagnosticTrace(line: string): void {
	if (UNDER_JEST) return;
	console.info(line);
}
