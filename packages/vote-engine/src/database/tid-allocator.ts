import type { Database } from '@quereus/quereus';
import { getOnce } from './one-shot.js'

/**
 * Shared durable, peer-safe Tid allocator (Phase 999.1 D-02/D-05/D-07/D-09/D-10).
 *
 * Generalizes the proven `NetworksEngine`/`TidSequence` reserve-before-use mechanism
 * (the retired `ensureTidSequence`/`readTidCounter`/`incrementTidCounter` trio in
 * `initialize.ts`, keyed by a fixed `Id = 1` PK) into a namespace-keyed high-water
 * table — `TidHighWater { Namespace text primary key, HighWater integer not null }`
 * (declared in `votetorrent.qsql`, Phase 999.1 plan 01) — with:
 *
 *  - D-07 hybrid seed: `max(persisted HighWater, Date.now())`. The persisted table
 *    wins over a rolled-back wall clock; `Date.now()` is only the backstop used the
 *    very first time a namespace allocates (no row yet).
 *  - D-09 reserve-before-use: the `TidHighWater` upsert is persisted BEFORE this
 *    module returns the allocated Tid to the caller — this upsert IS the
 *    reservation. A crash between the persist and the caller's own consuming
 *    `db.exec(insert ...)` burns a Tid; this is an accepted, harmless residual
 *    (Tid is never a PK/unique/index — see the phase's threat register T-999.1-05).
 *  - D-10 per-namespace serialization: a module-level promise-chain mutex keyed by
 *    namespace. Two overlapping `allocateTid()` calls for the SAME namespace are
 *    chained (never interleaved); different namespaces proceed independently.
 *  - Block reservation (`count > 1`): `allocateTid(db, ns, 2)` reserves `[T, T+1]`
 *    atomically under ONE mutex hold, guaranteeing adjacency for callers such as the
 *    elections engine's `Election`/`ElectionRevision` T/T+1 pair (D-03 dependency).
 *
 * PK-point-lookup discipline (LevelDB vtab safety — load-bearing, mirrors the
 * legacy `TidSequence` comments verbatim): every `TidHighWater` access is scoped
 * `where Namespace = :ns` (read) or a single-row upsert keyed on the `Namespace`
 * PK (write). NEVER scan the table — the Optimystic/LevelDB vtab aborts full table
 * scans under concurrent mutation.
 *
 * Note on restart-safety: the only cross-call state is a lease per `Database` handle
 * (`TID_LEASE_SPAN`, below), and every lease is persisted as the namespace's `HighWater`
 * before any Tid in it is returned. A restart or re-attach gets a fresh handle with no
 * lease, reads the persisted `HighWater` and resumes above everything the old lease could
 * have issued: there is no stale cache to invalidate or reseed.
 */

// D-10: one promise-chain mutex per namespace, shared across every `Database`
// handle in this process. Independent namespaces never wait on each other.
const namespaceLocks = new Map<string, Promise<unknown>>();

// Per-`Database`-instance guard so the defensive `create table if not exists` DDL
// runs at most once per handle (not module-wide — tests construct many separate
// `Database()` instances and each needs its own guard).
const ensuredDbs = new WeakSet<Database>();

/**
 * Defensive idempotent DDL guard (mirrors the legacy `ensureTidSequence` pattern).
 * `TidHighWater` is declared in `votetorrent.qsql` (Phase 999.1 plan 01), so this is
 * a no-op on any handle with the schema already applied — it exists only so a bare
 * `new Database()` handle without the schema applied (some unit tests construct
 * `TidHighWater` reads/writes directly against a minimal handle) stays safe.
 */
async function ensureTidHighWaterTable(db: Database): Promise<void> {
	if (ensuredDbs.has(db)) return;
	await db.exec(
		'create table if not exists TidHighWater (Namespace text primary key, HighWater integer not null);',
	);
	ensuredDbs.add(db);
}

/** PK point lookup (`where Namespace = :ns`) — never a full scan. */
async function readHighWater(db: Database, namespace: string): Promise<number | undefined> {
	const row = await getOnce(db, 'select HighWater from TidHighWater where Namespace = :ns', { ns: namespace });
	return (row?.['HighWater'] as number | null | undefined) ?? undefined;
}

/**
 * How far past the block it returns one persisted reservation reaches, in Tid units (Tids are
 * wall-clock-millisecond scaled). One `TidHighWater` upsert reserves `[start, start + count - 1 +
 * TID_LEASE_SPAN]`; later allocations on the same `Database` handle and namespace are served from
 * that lease in memory, with no read and no write, until the wall clock passes its end.
 *
 * Why: on a strand every `TidHighWater` read and upsert is a cohort round-trip, and an approve used
 * to pay two or three of them before its own rows. A lease turns that into about one upsert per
 * namespace per ten minutes per process. The reservation is still persisted BEFORE any Tid of the
 * lease is handed out (D-09), so a restart, a second handle or another peer that reads the persisted
 * row starts above every Tid this lease can issue (D-07/D-14 hold unchanged).
 */
export const TID_LEASE_SPAN = 600_000;

interface TidLease {
	/** The last Tid handed out from this lease. */
	last: number;
	/** The persisted HighWater: no Tid above it may be handed out without a new reservation. */
	end: number;
}

// Leases per Database handle, then per namespace. A fresh handle (re-attach, restart) has none and
// reads the persisted row on its first allocation, exactly as before.
const leases = new WeakMap<Database, Map<string, TidLease>>();

function leaseOf(db: Database, namespace: string): TidLease | undefined {
	return leases.get(db)?.get(namespace);
}

/**
 * Allocate `count` durable, peer-safe Tids for `namespace`, returning the block's
 * start value. A caller consuming a block of `count > 1` uses
 * `start, start + 1, ..., start + count - 1` (e.g. the elections engine's
 * `Election`/`ElectionRevision` T/T+1 pair uses `count = 2`).
 *
 * D-09: reserve-before-use — every returned Tid lies inside a `TidHighWater`
 * reservation that was persisted before this promise resolved (the lease above), so the
 * returned Tid(s) are durably reserved even if the process crashes immediately after this
 * call returns (before the caller's own consuming `db.exec(insert ...)`).
 *
 * D-10: calls for the same `namespace` are serialized via a per-namespace
 * promise-chain mutex — concurrent callers never observe/persist the same value.
 */
export async function allocateTid(db: Database, namespace: string, count = 1): Promise<number> {
	// D-10: chain onto any allocation already in flight for this namespace.
	const prior = namespaceLocks.get(namespace) ?? Promise.resolve();
	const next = prior.then(async () => {
		const held = leaseOf(db, namespace);
		if (held) {
			// Served from the lease: strictly above the last Tid it gave, and never behind the wall
			// clock (the same `Date.now()` backstop a fresh allocation uses).
			const start = Math.max(held.last, Date.now()) + 1;
			if (start + count - 1 <= held.end) {
				held.last = start + count - 1;
				return start;
			}
		}
		await ensureTidHighWaterTable(db);
		const persisted = await readHighWater(db, namespace);
		// D-07 hybrid seed: the persisted high-water wins over a rolled-back wall
		// clock; Date.now() is only the backstop for a namespace's first-ever
		// allocation (no persisted row yet). A spent lease's last Tid also counts, in case the
		// persisted row is behind it (another handle rewrote it lower).
		const seed = Math.max(persisted ?? 0, held?.last ?? 0, Date.now());
		const start = seed + 1;
		const last = start + count - 1;
		const end = last + TID_LEASE_SPAN;
		// D-09: PERSIST before returning — this upsert IS the reservation, for the whole lease.
		// Runs BEFORE any caller-side db.exec(insert ...) that actually consumes the
		// Tid (reserve-before-use ordering, non-negotiable — see networks-engine.ts
		// for the proven production precedent this generalizes).
		await db.exec(
			'insert into TidHighWater (Namespace, HighWater) values (:ns, :hw) ' +
				'on conflict (Namespace) do update set HighWater = :hw;',
			{ ns: namespace, hw: end },
		);
		let perDb = leases.get(db);
		if (!perDb) leases.set(db, (perDb = new Map()));
		perDb.set(namespace, { last, end });
		return start;
	});
	// Swallow rejections in the chain so a failed allocation cannot wedge the
	// namespace's mutex for subsequent callers (D-10).
	namespaceLocks.set(namespace, next.catch(() => {}));
	return next;
}

/**
 * The last Tid this process handed out for `namespace` on `db`, or `undefined` when this
 * handle holds no lease for it. With leasing, the persisted `TidHighWater.HighWater` is the
 * END of the reserved block, not the last Tid used, so a caller that needs the exact Tid an
 * earlier `allocateTid` returned (tests recomputing a signed digest) reads it here.
 * Introspection only, like `peekTid`.
 */
export function lastAllocatedTid(db: Database, namespace: string): number | undefined {
	return leases.get(db)?.get(namespace)?.last;
}

/**
 * Peek the Tid the next `allocateTid(db, namespace)` call would return, WITHOUT
 * consuming it (no persist). Mirrors the existing `peekNextElectionTid()` test
 * hook (`elections-engine.ts`).
 *
 * Not mutex-serialized against concurrent `allocateTid` calls — a peeked value can
 * be stale by the time a caller acts on it. Intended for test/introspection use,
 * not as a substitute for `allocateTid`'s reservation guarantee.
 */
export async function peekTid(db: Database, namespace: string): Promise<number> {
	const held = leaseOf(db, namespace);
	if (held && Math.max(held.last, Date.now()) + 1 <= held.end) return Math.max(held.last, Date.now()) + 1;
	await ensureTidHighWaterTable(db);
	const persisted = await readHighWater(db, namespace);
	return Math.max(persisted ?? 0, Date.now()) + 1;
}
