/**
 * strand-changes.ts — the app binding of the process's one strand change hub, which now lives in
 * @votetorrent/workflows common/strand-changes.ts. This path stays so `useStrandChanges`, `pair-mint-host`
 * and the tests import it unchanged, and it re-exports the SAME `strandChanges` object (never a wrapper:
 * pair-mint-host.test spies on its `subscribe`).
 *
 * The shared module reads no build-mode global, so this binding installs the dev-only reporter at module
 * load: in development builds a hub error is logged by label and error class, never with row data; release
 * builds stay silent exactly as before.
 */
import { strandChanges, setStrandChangeErrorReporter, setStrandChangeTraceReporter } from '@votetorrent/workflows';
import { diagnosticTrace } from '../utils/diagnosticTrace';

setStrandChangeErrorReporter((label, err) => {
	if (__DEV__) {
		console.warn(`[strand-changes] ${label}: ${err instanceof Error ? err.name : typeof err}`);
	}
});

// Diagnostic trace, in every build (tester APKs are release builds): one `[strand-changes]` line per
// attach, subscribe, unsubscribe and listener run. Labels and counts only, never a strand id or row data.
// Read it with `adb logcat -s ReactNativeJS | grep strand-changes` (utils/diagnosticTrace.ts).
setStrandChangeTraceReporter((event) => {
	switch (event.kind) {
		case 'attach':
			diagnosticTrace(`[strand-changes] attach same=${event.same} subs=${event.subscriptions}`);
			return;
		case 'detach':
			diagnosticTrace(`[strand-changes] detach subs=${event.subscriptions}`);
			return;
		case 'subscribe':
			diagnosticTrace(`[strand-changes] subscribe ${event.label} tables=${event.tables} bound=${event.bound}`);
			return;
		case 'unsubscribe':
			diagnosticTrace(`[strand-changes] unsubscribe ${event.label}`);
			return;
		case 'run':
			diagnosticTrace(`[strand-changes] run ${event.label} ms=${event.ms} ok=${event.ok}`);
			return;
	}
});

export { strandChanges };
