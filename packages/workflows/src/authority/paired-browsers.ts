/**
 * paired-browsers.ts: the owner phone's list of the dashboard browsers it paired, and their removal.
 * Moved from `apps/VoteTorrentAuthority/src/engines/paired-browsers.ts`, which keeps thin wrappers that
 * pass its AsyncStorage store and its lazily required `revokeDashboardPairing` in; the vt CLI passes its
 * file-backed kv store and the same engine function.
 *
 * No logging. Errors carry a closed `reason` and a fixed message, never a peer id, nonce, invitation
 * key, row value or database text. The signer is injected: nothing here creates or looks up a key.
 */
import type { PairingRevocationSigner } from '@votetorrent/vote-engine/rn'

/** What this phone has done about removing a pairing; it only moves forward. */
export type PairedBrowserRemoval = 'none' | 'pending' | 'done'

/** The 7 fields recorded at pairing time. */
export interface PairedBrowserRecord {
  readonly nonce: string
  readonly userId: string
  readonly networkHash: string
  /** The invitation's public key, not a secret. */
  readonly inviteKey: string
  /** Epoch ms, this phone's clock. */
  readonly mintedAt: number
  /** The statement's 19-char canonical datetime. */
  readonly expiresAt: string
  /** null = not named. */
  readonly label: string | null
}

/** A stored pairing. `removal` absent means `'none'`; `revokedAt` is present once revoked. */
export interface PairedBrowserEntry extends PairedBrowserRecord {
  readonly revokedAt?: number
  readonly removal?: PairedBrowserRemoval
}

/** The removal state of an entry; an entry without the field is `'none'`. */
export function pairedBrowserRemoval(entry: Pick<PairedBrowserEntry, 'removal'>): PairedBrowserRemoval {
  return entry.removal ?? 'none'
}

/** Replication-lag allowance after an unused code's expiry, before it stops being listed. */
export const PAIRED_BROWSER_UNUSED_GRACE_MS = 10 * 60_000;

export type PairedBrowserState = 'waiting' | 'paired' | 'removal-pending' | 'removed';

export interface PairedBrowserRow {
  nonce: string;
  label: string | null;
  mintedAt: number;
  state: PairedBrowserState;
  lastSeenAt: number | null;
}

/** The slice of a `CadreNode` this module reads (the real node satisfies it). */
export interface PairedBrowsersNode {
  getControlDatabase(): {
    queryCadreInviteUsages(retry?: boolean): Promise<ReadonlyArray<{ inviteKey: string; peerId: string }>>;
  } | null;
  listMachines(): Promise<ReadonlyArray<{ peerId: string; lastPublishedAt: number | null; isSelf?: boolean }>>;
}

export interface PairedBrowsersStorePort {
  read(filter?: { networkHash?: string; userId?: string }): Promise<PairedBrowserEntry[]>;
  markDone?(nonce: string): Promise<unknown>;
}

export class PairedBrowsersNetworkUnavailableError extends Error {
  constructor() {
    super('paired browsers: the network membership could not be read');
    this.name = 'PairedBrowsersNetworkUnavailableError';
  }
}

export type PairedBrowserRemoveReason =
  | 'signer-mismatch'
  | 'key-not-current'
  | 'refused'
  | 'not-saved'
  | 'unknown-entry'
  | 'wrong-network';

const REMOVE_MESSAGES: Record<PairedBrowserRemoveReason, string> = {
  'signer-mismatch': 'paired browsers: the signer is not the officer who paired this browser',
  'key-not-current': 'paired browsers: the signing key is not a current key of the officer',
  refused: 'paired browsers: the network refused the revocation',
  'not-saved': 'paired browsers: the revocation could not be saved',
  'unknown-entry': 'paired browsers: no such pairing on this phone',
  'wrong-network': 'paired browsers: the pairing belongs to another network',
};

export class PairedBrowserRemoveError extends Error {
  readonly reason: PairedBrowserRemoveReason;
  constructor(reason: PairedBrowserRemoveReason) {
    super(REMOVE_MESSAGES[reason]);
    this.name = 'PairedBrowserRemoveError';
    this.reason = reason;
  }
}

/** Epoch ms of the statement's 19-char canonical (UTC) expiry; NaN when unparseable. */
function expiryMs(expiresAt: string): number {
  return Date.parse(expiresAt + 'Z');
}

/**
 * The state of one stored pairing, or null for "do not list" (an unrevoked code that expired
 * unused more than the grace ago; the stored entry is kept, so a late usage row brings it back).
 * `usagePeerId` is the identity peer id that redeemed the code (null when none yet); `machine` is
 * that peer's live cadre machine (null when it is not a live machine). Pure.
 */
export function derivePairedBrowserState(
  entry: PairedBrowserEntry,
  usagePeerId: string | null,
  machine: { lastPublishedAt: number | null } | null,
  nowMs: number,
): PairedBrowserState | null {
  const removal = pairedBrowserRemoval(entry);
  if (removal === 'done') return 'removed';
  const exp = expiryMs(entry.expiresAt);
  const unusedOver = Number.isFinite(exp) && nowMs > exp + PAIRED_BROWSER_UNUSED_GRACE_MS;
  if (removal === 'pending') {
    // The minting owner acted on the row, or the single-use code can no longer admit anyone.
    if (usagePeerId !== null && machine === null) return 'removed';
    if (usagePeerId === null && unusedOver) return 'removed';
    return 'removal-pending';
  }
  if (usagePeerId !== null) return machine !== null ? 'paired' : 'removed';
  return unusedOver ? null : 'waiting';
}

interface Membership {
  usage: Map<string, string>;
  machines: Map<string, { lastPublishedAt: number | null }>;
}

/** Usage (inviteKey -> identity peer id) and live machines (peer id -> machine); rejects on any failure. */
async function readMembership(node: PairedBrowsersNode): Promise<Membership> {
  let control: ReturnType<PairedBrowsersNode['getControlDatabase']>;
  try {
    control = node.getControlDatabase();
  } catch {
    throw new PairedBrowsersNetworkUnavailableError();
  }
  if (!control) throw new PairedBrowsersNetworkUnavailableError();
  let usages: ReadonlyArray<{ inviteKey: string; peerId: string }>;
  let live: ReadonlyArray<{ peerId: string; lastPublishedAt: number | null; isSelf?: boolean }>;
  try {
    [usages, live] = await Promise.all([control.queryCadreInviteUsages(), node.listMachines()]);
  } catch {
    throw new PairedBrowsersNetworkUnavailableError();
  }
  if (!Array.isArray(usages) || !Array.isArray(live)) throw new PairedBrowsersNetworkUnavailableError();
  const usage = new Map<string, string>();
  for (const u of usages) {
    if (u && typeof u.inviteKey === 'string' && typeof u.peerId === 'string' && !usage.has(u.inviteKey)) {
      usage.set(u.inviteKey, u.peerId);
    }
  }
  const machines = new Map<string, { lastPublishedAt: number | null }>();
  for (const m of live) {
    if (!m || m.isSelf === true || typeof m.peerId !== 'string') continue;
    const at = typeof m.lastPublishedAt === 'number' && Number.isFinite(m.lastPublishedAt) ? m.lastPublishedAt : null;
    machines.set(m.peerId, { lastPublishedAt: at });
  }
  return { usage, machines };
}

function resolve(entry: PairedBrowserEntry, membership: Membership, nowMs: number) {
  const usagePeerId = membership.usage.get(entry.inviteKey) ?? null;
  const machine = usagePeerId !== null ? membership.machines.get(usagePeerId) ?? null : null;
  return { state: derivePairedBrowserState(entry, usagePeerId, machine, nowMs), machine };
}

/**
 * The pairings this phone made, newest first, filtered by officer and network when given. Rejects
 * `PairedBrowsersUnreadableError` (local store) or `PairedBrowsersNetworkUnavailableError` (no
 * control database, or the usage or machine read failed). An entry stored as removal-pending that
 * now derives `removed` is marked done in the store, best effort (a failure never fails the list;
 * the next read derives the same state).
 */
export async function listPairedBrowsers(
  node: PairedBrowsersNode,
  store: PairedBrowsersStorePort,
  filter: { userId?: string; networkHash?: string; nowMs?: number } = {},
): Promise<PairedBrowserRow[]> {
  const entries = await store.read({ userId: filter.userId, networkHash: filter.networkHash });
  const membership = await readMembership(node);
  const nowMs = filter.nowMs ?? Date.now();
  const rows: PairedBrowserRow[] = [];
  const finished: string[] = [];
  for (const entry of entries) {
    if (filter.userId !== undefined && entry.userId !== filter.userId) continue;
    if (filter.networkHash !== undefined && entry.networkHash !== filter.networkHash) continue;
    const { state, machine } = resolve(entry, membership, nowMs);
    if (state === null) continue;
    if (state === 'removed' && pairedBrowserRemoval(entry) === 'pending') finished.push(entry.nonce);
    rows.push({
      nonce: entry.nonce,
      label: entry.label,
      mintedAt: entry.mintedAt,
      state,
      lastSeenAt: machine ? machine.lastPublishedAt : null,
    });
  }
  if (store.markDone) {
    for (const nonce of finished) {
      try {
        await store.markDone(nonce);
      } catch {
        // Best effort: the next read derives the same state.
      }
    }
  }
  return rows.sort((a, b) => b.mintedAt - a.mintedAt);
}

export interface RemovePairedBrowserStore {
  read(filter?: { networkHash?: string; userId?: string }): Promise<PairedBrowserEntry[]>;
  markRevoked(nonce: string, revokedAt: number): Promise<unknown>;
  markDone(nonce: string): Promise<unknown>;
}

export interface RemovePairedBrowserDeps {
  /** vote-engine's `revokeDashboardPairing` with `{ db }` as the engine context. */
  revoke: (ctx: { db: unknown }, args: { userId: string; nonce: string; signer: PairingRevocationSigner }) => Promise<void>;
  nowMs?: () => number;
  store: RemovePairedBrowserStore;
}

const REVOCATION_REASONS = new Set<PairedBrowserRemoveReason>(['signer-mismatch', 'key-not-current', 'refused']);

// In-flight removals by nonce (memory only, never logged).
const inFlight = new Map<string, Promise<'removed' | 'removal-pending'>>();

/** Test-only: forget in-flight removals. Never called from app code. */
export function __resetPairedBrowsersStateForTests(): void {
  inFlight.clear();
}

function mapRevokeError(err: unknown): unknown {
  const e = err as { name?: unknown; reason?: unknown; code?: unknown } | null;
  if (e && e.name === 'PairingRevocationError') {
    const reason = e.reason as PairedBrowserRemoveReason;
    return new PairedBrowserRemoveError(REVOCATION_REASONS.has(reason) ? reason : 'not-saved');
  }
  // A signer error (cancel, lockout, no key, prompt busy, invalidated key) reaches the screen's handler unchanged.
  if (e && typeof e.code === 'string') return err;
  return new PairedBrowserRemoveError('not-saved');
}

async function removeOnce(args: {
  node: PairedBrowsersNode;
  db: unknown;
  signer: PairingRevocationSigner;
  nonce: string;
  networkHash?: string;
  deps: RemovePairedBrowserDeps;
}): Promise<'removed' | 'removal-pending'> {
  const store = args.deps.store;
  const nowMs = args.deps.nowMs ?? Date.now;

  // Checks before any prompt; the store is the source of truth.
  const entry = (await store.read()).find((e) => e.nonce === args.nonce);
  if (!entry) throw new PairedBrowserRemoveError('unknown-entry');
  if (args.networkHash !== undefined && args.networkHash !== entry.networkHash) {
    throw new PairedBrowserRemoveError('wrong-network');
  }
  if (args.signer.userId !== entry.userId) throw new PairedBrowserRemoveError('signer-mismatch');
  if (pairedBrowserRemoval(entry) === 'done') return 'removed';

  // The only signing step. An existing row returns without signing, so a re-run raises no prompt.
  const revoke = args.deps.revoke;
  try {
    await revoke({ db: args.db }, { userId: entry.userId, nonce: entry.nonce, signer: args.signer });
  } catch (err) {
    throw mapRevokeError(err);
  }

  // The row stands; a store failure here propagates, and a re-run will not prompt for it again.
  await store.markRevoked(entry.nonce, nowMs());

  // Quick finish check, never failing: the machine may already be gone.
  try {
    const membership = await readMembership(args.node);
    const usagePeerId = membership.usage.get(entry.inviteKey);
    if (usagePeerId !== undefined && !membership.machines.has(usagePeerId)) {
      try {
        await store.markDone(entry.nonce);
      } catch {
        // The next list read derives `removed` and marks it again.
      }
      return 'removed';
    }
  } catch {
    // Unknown for now: the row stands, the list re-derives later.
  }
  return 'removal-pending';
}

/**
 * Remove one paired browser: ONE signed revocation insert (one biometric prompt on a first Remove,
 * none on a re-run), then the local entry is marked revoked with removal pending. Resolves
 * `'removed'` when the browser's machine is already gone from the cadre, else `'removal-pending'`.
 * Rejects only before or during the revocation insert (`PairedBrowserRemoveError`, or a signer
 * error carrying a string `code`, passed through unchanged) or with `PairedBrowsersUnreadableError`
 * from the local store. Concurrent calls for one nonce share one execution. Sends nothing over the
 * wire.
 */
export function removePairedBrowser(args: {
  node: PairedBrowsersNode;
  db: unknown;
  signer: PairingRevocationSigner;
  entry: Pick<PairedBrowserEntry, 'nonce'>;
  networkHash?: string;
  deps: RemovePairedBrowserDeps;
}): Promise<'removed' | 'removal-pending'> {
  const nonce = args.entry.nonce;
  const existing = inFlight.get(nonce);
  if (existing) return existing;
  const run = removeOnce({
    node: args.node,
    db: args.db,
    signer: args.signer,
    nonce,
    networkHash: args.networkHash,
    deps: args.deps,
  }).finally(() => {
    inFlight.delete(nonce);
  });
  inFlight.set(nonce, run);
  return run;
}
