/**
 * attach-peer-sync-binding.ts — Authority binding (67-09). The peer sync binding's logic moved to
 * `packages/workflows/src/authority/attach-peer-sync-binding.ts`; this path stays so existing imports,
 * `jest.mock` paths and screens keep working. It is where the app supplies its native-wrapped vault
 * (`resolveAuthorityKeyVault`), passed by FUNCTION REFERENCE so the vault is still resolved lazily,
 * once per sync, never at boot-time attach. The registry write stays here (D-28).
 *
 * Officer prompt batching: with `createActionSigner`, one Peer Sync is one officer action
 * (`engines/signing-action.ts`): every signature of that sync (decision publishes, challenges,
 * associations) shares one biometric authorization where the platform allows it, and the action ends
 * when the sync settles. Such syncs run one at a time, so a sync never signs under another sync's
 * action. A sync that signs nothing never prompts (the shared binding resolves its signer lazily).
 *
 * Automatic intake: `intakeOnly` (never signs) waits its turn in the same queue as the officer's
 * syncs, so it never overlaps one, and a sync started while it runs starts right after it.
 * `readSigningWork` only reads, so it does not queue (like `readCounts`).
 */
import type { Signature } from '@votetorrent/vote-core';
import type { IKeyVault } from '@votetorrent/vote-engine/rn';
import {
	createPeerSyncBinding as createSharedPeerSyncBinding,
	createRegistrationDecisionPublisher,
	type PeerSyncBindingDeps as SharedPeerSyncBindingDeps,
} from '@votetorrent/workflows/authority';
import { registerSyncBinding, type SyncBindingHandle } from './bulk-import-sync-model';
import { resolveAuthorityKeyVault } from '../../engines/key-vault';
import { runSigningAction, type SigningAction } from '../../engines/signing-action';
import { profileStep } from '../../profiler/profile-hooks';

export { createRegistrationDecisionPublisher };

/** The old shape: `resolveVault` is optional here and defaults to the app vault. */
export interface PeerSyncBindingDeps extends Omit<SharedPeerSyncBindingDeps, 'resolveVault'> {
	resolveVault?: () => IKeyVault;
	/** A device signer bound to one sync's signing action. Absent: every signature prompts on its own, as before. */
	createActionSigner?: (action: SigningAction) => Promise<(digest: Uint8Array) => Promise<Signature>>;
}

export function createPeerSyncBinding(deps: PeerSyncBindingDeps): SyncBindingHandle {
	// The signing action of the sync now running; syncs with an action run one at a time (below).
	let currentAction: SigningAction | undefined;
	let queue: Promise<unknown> = Promise.resolve();
	// A live view of `deps`, as the old closure was: every member is read at sync time, so a caller
	// that swaps `getEngine` after attach is honoured, and the app vault is resolved per sync.
	const shared = createSharedPeerSyncBinding({
		get getEngine() {
			return deps.getEngine;
		},
		get createTransports() {
			return deps.createTransports;
		},
		get createSigner() {
			const action = currentAction;
			const createActionSigner = deps.createActionSigner;
			return action && createActionSigner ? () => createActionSigner(action) : deps.createSigner;
		},
		resolveVault: () => (deps.resolveVault ?? resolveAuthorityKeyVault)(),
	});
	// passes queued or running, so a profiled build times the wait behind an earlier pass (below)
	let inFlight = 0;
	/** Runs `work` after every earlier queued pass has settled; the queue survives a failure. */
	function enqueue<T>(work: () => Promise<T>): Promise<T> {
		// Profiled builds: the time this pass waits behind an earlier one is its own `sync queue wait`
		// step (the steps inside `work` start only once it is over). Identity in a normal build, and
		// skipped when nothing is ahead, so an idle queue records nothing.
		const ahead = inFlight > 0 ? profileStep('sync queue wait', () => queue) : queue;
		inFlight++;
		const run = ahead.then(work);
		// registered before the caller's own handlers, so a pass queued right after this one settles
		// already sees it gone
		const settled = () => {
			inFlight--;
		};
		run.then(settled, settled);
		queue = run.catch(() => undefined);
		return run;
	}
	return {
		id: shared.id,
		readCounts: (context) => shared.readCounts(context),
		readSigningWork: (context) => shared.readSigningWork(context),
		intakeOnly: (context) => enqueue(() => profileStep('registration intake', () => shared.intakeOnly(context))),
		syncNow: (context) => {
			if (!deps.createActionSigner) return enqueue(() => profileStep('sync now', () => shared.syncNow(context)));
			return enqueue(() =>
				profileStep('sync now', () => runSigningAction(async (action) => {
					currentAction = action;
					try {
						return await shared.syncNow(context);
					} finally {
						if (currentAction === action) currentAction = undefined;
					}
				})),
			);
		},
	};
}

/** Registers the 'peer' binding unconditionally (D-28 — no dev-only build gate). */
export function attachPeerSyncBinding(deps: PeerSyncBindingDeps): void {
	registerSyncBinding(createPeerSyncBinding(deps));
}
