/**
 * paired-browsers.ts — the browsers this officer's phone paired: list them, remove one (D-07, D-08,
 * D-25, D-27).
 *
 * Data sources (D-25):
 *  - the LOCAL store (`paired-browsers-store.ts`): nonce, label, paired-at, the invitation's public
 *    key, and what this phone did about removing it. None of it is ever a strand row;
 *  - the replicated CONTROL database: `CadreInviteUsage` maps the stored invitation key to the
 *    IDENTITY peer id of the machine that redeemed it, and `listMachines()` lists the live cadre
 *    machines with `lastPublishedAt`. Only identity peer ids are used here, never a strand node's
 *    own transport peer id.
 * "Last seen" is the browser machine's self-record stamp (`lastPublishedAt`), which a running
 * machine re-publishes about every 7.5 minutes; it is null until the machine first publishes.
 *
 * States: `waiting` (code not redeemed yet), `paired` (a live cadre machine nobody revoked),
 * `removal-pending` (revoked here, machine still in the cadre), `removed` (the machine left the
 * cadre, or the unused code can no longer admit anyone). A pairing leaves `paired` only through a
 * revocation or an owner removing the machine from the network, never by age (D-07). The list never
 * infers a state from a partial read: if the usage or machine read fails, it rejects
 * `PairedBrowsersNetworkUnavailableError` instead of guessing.
 *
 * Remove (ruling R-D) is ONE signed insert and ONE biometric prompt: the officer-signed
 * `DashboardPairingRevocation (UserId, Nonce)` row, through `revokeDashboardPairing`. The row comes
 * first because the browser watches for its own nonce and unpairs itself on it, even when no owner
 * is online. The row stores only `(UserId, Nonce)`: its signature is checked by every applying peer
 * at write time against a current key of that officer, but it is NOT kept in the row. The row is
 * enforced by VoteTorrent's dashboard code; network access is taken by the MINTING OWNER's phone,
 * which watches the replicated revocation rows and calls `removeMachine` for the matching machine.
 * So `removal-pending` becomes `removed` once that owner's phone is next online with the app open;
 * this phone sends no request of any kind and re-derives the state on every read (there is no retry
 * loop). Limitation: only the minting owner finishes a removal; if that phone is gone for good, the
 * browser still unpairs itself through the row, but its machine entry stays until another owner
 * removes it from the cadre machine list. A code that is still unredeemed cannot be withdrawn from
 * here: it reads `removal-pending` until it expires (plus a grace) or the browser redeems it, reads
 * the row and unpairs.
 *
 * Removing a browser takes away its network access; it cannot erase data the browser already
 * received (D-25), and nothing here claims otherwise.
 *
 * No console calls. Errors carry a closed `reason` and a fixed message, never a peer id, nonce,
 * invitation key, row value or database text. The signer is injected by the caller: nothing here
 * creates, rotates or looks up a key.
 */
//
// The bodies live in @votetorrent/workflows/authority (paired-browsers.ts). This file keeps the exported
// names and the default arguments the screens use: the AsyncStorage store and the lazily required
// vote-engine `revokeDashboardPairing` (screen suites stub vote-core, so it must stay lazy).
import type { PairingRevocationSigner } from '@votetorrent/vote-engine/rn';
import {
	__resetPairedBrowsersStateForTests,
	derivePairedBrowserState,
	listPairedBrowsers as listPairedBrowsersShared,
	PAIRED_BROWSER_UNUSED_GRACE_MS,
	PairedBrowserRemoveError,
	PairedBrowsersNetworkUnavailableError,
	removePairedBrowser as removePairedBrowserShared,
	type PairedBrowserRemoveReason,
	type PairedBrowserRow,
	type PairedBrowsersNode,
	type PairedBrowsersStorePort,
	type PairedBrowserState,
	type RemovePairedBrowserStore,
} from '@votetorrent/workflows/authority';
import {
	markPairedBrowserRemovalDone,
	markPairedBrowserRevoked,
	readPairedBrowsers,
	type PairedBrowserEntry,
} from './paired-browsers-store';

export {
	__resetPairedBrowsersStateForTests,
	derivePairedBrowserState,
	PAIRED_BROWSER_UNUSED_GRACE_MS,
	PairedBrowserRemoveError,
	PairedBrowsersNetworkUnavailableError,
};
export type {
	PairedBrowserRemoveReason,
	PairedBrowserRow,
	PairedBrowsersNode,
	PairedBrowsersStorePort,
	PairedBrowserState,
	RemovePairedBrowserStore,
};

const DEFAULT_STORE: PairedBrowsersStorePort = { read: readPairedBrowsers, markDone: markPairedBrowserRemovalDone };

export function listPairedBrowsers(
	node: PairedBrowsersNode,
	store: PairedBrowsersStorePort = DEFAULT_STORE,
	filter: { userId?: string; networkHash?: string; nowMs?: number } = {},
): Promise<PairedBrowserRow[]> {
	return listPairedBrowsersShared(node, store, filter);
}

type VoteEngineRn = typeof import('@votetorrent/vote-engine/rn');
type RevokeFn = VoteEngineRn['revokeDashboardPairing'];
type RevokeContext = Parameters<RevokeFn>[0];

/** Required lazily: screens import this module and several screen suites stub vote-core. */
function voteEngine(): VoteEngineRn {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	return require('@votetorrent/vote-engine/rn') as VoteEngineRn;
}

export interface RemovePairedBrowserDeps {
	revoke?: (ctx: { db: unknown }, args: { userId: string; nonce: string; signer: PairingRevocationSigner }) => Promise<void>;
	nowMs?: () => number;
	store?: RemovePairedBrowserStore;
}

const DEFAULT_REMOVE_STORE: RemovePairedBrowserStore = {
	read: (filter) => readPairedBrowsers(filter),
	markRevoked: (nonce, revokedAt) => markPairedBrowserRevoked(nonce, revokedAt),
	markDone: (nonce) => markPairedBrowserRemovalDone(nonce),
};

/** The real revocation insert: vote-engine's `revokeDashboardPairing` with `{ db }` as the engine context. */
async function revokeWithVoteEngine(
	ctx: { db: unknown },
	args: { userId: string; nonce: string; signer: PairingRevocationSigner },
): Promise<void> {
	await voteEngine().revokeDashboardPairing(ctx as RevokeContext, args);
}

export function removePairedBrowser(args: {
	node: PairedBrowsersNode;
	db: unknown;
	signer: PairingRevocationSigner;
	entry: Pick<PairedBrowserEntry, 'nonce'>;
	networkHash?: string;
	deps?: RemovePairedBrowserDeps;
}): Promise<'removed' | 'removal-pending'> {
	const deps = args.deps ?? {};
	return removePairedBrowserShared({
		...args,
		deps: { revoke: deps.revoke ?? revokeWithVoteEngine, nowMs: deps.nowMs, store: deps.store ?? DEFAULT_REMOVE_STORE },
	});
}
