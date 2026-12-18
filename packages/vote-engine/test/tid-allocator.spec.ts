import { expect } from 'chai'
import { Database } from '@quereus/quereus'
import { allocateTid, peekTid, TID_LEASE_SPAN } from '../src/database/tid-allocator.js'
import { prepareDb } from '../src/database/initialize.js'

// D-14 restart + clock-rollback scaffold for the shared allocator (Phase 999.1
// plan 02). Uses the exact `networks.spec.ts:844` fresh-engine-same-handle
// technique: "restart" = fresh module/call state against the SAME persisted
// Database handle, no real process boundary. Authored in the same task that
// implements tid-allocator.ts (not a later task) so this file's existence proves
// the module is genuinely exercised, not vacuously matched.

// D-14/R-01 (plan 10): the full in-scope namespace list — every engine's
// `allocateTid(ctx.db, '<ns>')` call site landed across plans 02-05, plus the
// folded `networks` namespace (R-01's `TidSequence` -> `TidHighWater`
// generalization). Cross-checked against a live grep of every
// `allocateTid(...)` call site in `packages/vote-engine/src` (excluding
// tests/dist): elections, authority, authority-config, registration,
// association, user, election, keys-tasks, onboarding-tasks, signature-tasks,
// networks — 11 namespaces total.
const ALL_NAMESPACES = [
  'elections',
  'authority',
  'authority-config',
  'registration',
  'association',
  'user',
  'election',
  'keys-tasks',
  'onboarding-tasks',
  'signature-tasks',
  'networks',
] as const

describe('tid-allocator', () => {
  describe('allocateTid — first allocation on a fresh namespace', () => {
    it('returns a value >= Date.now()+1 and upserts TidHighWater[ns] to the end of its lease (reserve-before-use)', async () => {
      const db = new Database()
      await prepareDb(db)
      const before = Date.now()
      const tid = await allocateTid(db, 'tid-allocator-fresh-1')
      expect(tid, 'first allocation must be >= Date.now()+1 at call time').to.be.a('number').greaterThanOrEqual(before + 1)

      const row = await db
        .prepare('select HighWater from TidHighWater where Namespace = :ns')
        .get({ ns: 'tid-allocator-fresh-1' })
      expect(row?.['HighWater'], 'HighWater must be upserted to the end of the lease that holds the returned tid (reserve-before-use)').to.equal(tid + TID_LEASE_SPAN)
    })
  })

  describe('allocateTid — count=2 block adjacency (elections T/T+1 pair, D-03 dependency)', () => {
    it('returns block start T and reserves T and T+1 in a single mutex hold', async () => {
      const db = new Database()
      await prepareDb(db)
      const t = await allocateTid(db, 'tid-allocator-pair', 2)

      const row = await db
        .prepare('select HighWater from TidHighWater where Namespace = :ns')
        .get({ ns: 'tid-allocator-pair' })
      expect(row?.['HighWater'], 'HighWater must reserve T+1 and the lease above it after a count=2 allocation').to.equal(t + 1 + TID_LEASE_SPAN)

      // The very next allocation on this namespace must not overlap the reserved pair.
      const next = await allocateTid(db, 'tid-allocator-pair')
      expect(next, 'next allocation must start above the reserved [T, T+1] block').to.be.greaterThan(t + 1)
    })
  })

  describe('allocateTid — D-10 concurrency: overlapping calls never collide', () => {
    it('two overlapping allocateTid(db, ns) promises resolve to strictly different values', async () => {
      const db = new Database()
      await prepareDb(db)
      const [a, b] = await Promise.all([
        allocateTid(db, 'tid-allocator-concurrent'),
        allocateTid(db, 'tid-allocator-concurrent'),
      ])
      expect(a, 'concurrent allocations for the same namespace must never duplicate').to.not.equal(b)

      const row = await db
        .prepare('select HighWater from TidHighWater where Namespace = :ns')
        .get({ ns: 'tid-allocator-concurrent' })
      expect(row?.['HighWater'], 'HighWater covers both serialized allocations').to.be.greaterThanOrEqual(Math.max(a, b))
    })
  })

  describe('allocateTid — per-namespace independence', () => {
    it('different namespaces allocate independently (each has its own stream)', async () => {
      const db = new Database()
      await prepareDb(db)
      const a = await allocateTid(db, 'tid-allocator-ns-a')
      const b = await allocateTid(db, 'tid-allocator-ns-b')

      const rowA = await db.prepare('select HighWater from TidHighWater where Namespace = :ns').get({ ns: 'tid-allocator-ns-a' })
      const rowB = await db.prepare('select HighWater from TidHighWater where Namespace = :ns').get({ ns: 'tid-allocator-ns-b' })
      expect(rowA?.['HighWater']).to.equal(a + TID_LEASE_SPAN)
      expect(rowB?.['HighWater']).to.equal(b + TID_LEASE_SPAN)
    })
  })

  // D-14/R-01 acceptance matrix: every in-scope namespace must prove BOTH
  // restart no-reissue AND backward-clock-rollback no-reissue (D-07: the
  // persisted table beats the wall clock). Table-driven so adding a namespace
  // to the allocator's caller set is a one-line addition here.
  for (const ns of ALL_NAMESPACES) {
    describe(`allocateTid — D-14 restart: never reissues a consumed Tid [ns=${ns}]`, () => {
      it('after a "restart" (fresh call state, same persisted Database handle) the next allocateTid resumes above the persisted HighWater', async () => {
        const db = new Database()
        await prepareDb(db)
        const namespace = `tid-allocator-restart-${ns}`
        // Persist a HighWater far beyond the current wall clock so "resumes above it"
        // is meaningfully proven by the persisted table, not incidentally true because
        // Date.now() alone would already exceed it.
        const futureHighWater = Date.now() + 10_000_000
        await db.exec(
          'insert into TidHighWater (Namespace, HighWater) values (:ns, :hw) on conflict (Namespace) do update set HighWater = :hw;',
          { ns: namespace, hw: futureHighWater },
        )

        // "Restart" = fresh module/call state against the SAME persisted Database
        // handle (networks.spec.ts:844 technique). The allocator's only cross-call
        // state is a lease per handle and namespace, and this namespace has none yet,
        // so this first allocateTid reads HighWater fresh from `db` and exercises the
        // restart contract: it must never reissue anything <= futureHighWater.
        const next = await allocateTid(db, namespace)
        expect(next, `[ns=${ns}] restart must resume strictly above the persisted HighWater`).to.be.greaterThan(futureHighWater)
      })

      if (ns === 'elections') {
        it('[ns=elections] restart also holds for the count=2 T/T+1 adjacency reservation', async () => {
          const db = new Database()
          await prepareDb(db)
          const namespace = `tid-allocator-restart-${ns}-pair`
          const futureHighWater = Date.now() + 10_000_000
          await db.exec(
            'insert into TidHighWater (Namespace, HighWater) values (:ns, :hw) on conflict (Namespace) do update set HighWater = :hw;',
            { ns: namespace, hw: futureHighWater },
          )

          const t = await allocateTid(db, namespace, 2)
          expect(t, '[ns=elections] restart count=2 block start must be strictly above the persisted HighWater').to.be.greaterThan(futureHighWater)

          const row = await db
            .prepare('select HighWater from TidHighWater where Namespace = :ns')
            .get({ ns: namespace })
          expect(row?.['HighWater'], '[ns=elections] restart count=2 must reserve the adjacent pair [t, t+1]').to.be.greaterThanOrEqual(t + 1)
        })
      }
    })

    describe(`allocateTid — D-14 clock-rollback: the table wins over the wall clock (D-07) [ns=${ns}]`, () => {
      it('a mocked Date.now below the persisted HighWater still advances past it', async () => {
        const db = new Database()
        await prepareDb(db)
        const namespace = `tid-allocator-clock-rollback-${ns}`
        const persistedHighWater = Date.now() + 5_000_000
        await db.exec(
          'insert into TidHighWater (Namespace, HighWater) values (:ns, :hw) on conflict (Namespace) do update set HighWater = :hw;',
          { ns: namespace, hw: persistedHighWater },
        )

        const realNow = Date.now
        Date.now = () => persistedHighWater - 1_000_000 // clock rolled back well below the persisted high-water
        try {
          const next = await allocateTid(db, namespace)
          expect(next, `[ns=${ns}] clock rollback must not let allocateTid reissue a value <= the persisted HighWater`).to.be.greaterThan(persistedHighWater)
        } finally {
          Date.now = realNow
        }
      })
    })
  }

  describe('allocateTid — lease: one persisted reservation serves many allocations', () => {
    async function highWater (db: Database, ns: string): Promise<number | undefined> {
      const row = await db.prepare('select HighWater from TidHighWater where Namespace = :ns').get({ ns })
      return row?.['HighWater'] as number | undefined
    }

    it('later allocations on the same handle write nothing, stay strictly increasing and stay inside the persisted reservation', async () => {
      const db = new Database()
      await prepareDb(db)
      const ns = 'tid-allocator-lease'
      const first = await allocateTid(db, ns)
      const reserved = await highWater(db, ns)
      const tids = [first]
      for (let i = 0; i < 20; i++) tids.push(await allocateTid(db, ns, i % 3 === 0 ? 2 : 1))
      expect(await highWater(db, ns), 'served from the lease: no new upsert').to.equal(reserved)
      for (let i = 1; i < tids.length; i++) expect(tids[i]!, 'strictly increasing').to.be.greaterThan(tids[i - 1]!)
      expect(Math.max(...tids) + 1, 'every Tid (and a pair\'s T+1) is inside the persisted reservation').to.be.at.most(reserved!)
    })

    it('renews with a new persisted reservation once the wall clock passes the lease end', async () => {
      const db = new Database()
      await prepareDb(db)
      const ns = 'tid-allocator-lease-renew'
      await allocateTid(db, ns)
      const reserved = (await highWater(db, ns))!
      const realNow = Date.now
      Date.now = () => reserved + 5
      try {
        const next = await allocateTid(db, ns)
        expect(next, 'above the spent lease').to.be.greaterThan(reserved)
        expect(await highWater(db, ns), 'a new lease is persisted before use').to.equal(next + TID_LEASE_SPAN)
      } finally {
        Date.now = realNow
      }
    })

    it('a second handle that reads the persisted row starts above everything the first lease can issue', async () => {
      const db = new Database()
      await prepareDb(db)
      const ns = 'tid-allocator-lease-handoff'
      await allocateTid(db, ns)
      const reserved = (await highWater(db, ns))!
      // Another device on the strand (or this one after a restart) sees only the persisted row.
      const other = new Database()
      await prepareDb(other)
      await other.exec('insert into TidHighWater (Namespace, HighWater) values (:ns, :hw)', { ns, hw: reserved })
      expect(await allocateTid(other, ns)).to.be.greaterThan(reserved)
    })

    it('peekTid on a handle holding a lease reads the lease, so the next allocation is >= the peek', async () => {
      const db = new Database()
      await prepareDb(db)
      const ns = 'tid-allocator-lease-peek'
      await allocateTid(db, ns)
      const peeked = await peekTid(db, ns)
      expect(await allocateTid(db, ns)).to.be.greaterThanOrEqual(peeked)
    })
  })

  describe('peekTid', () => {
    it('reads the next Tid without consuming it (no persist)', async () => {
      const db = new Database()
      await prepareDb(db)
      const ns = 'tid-allocator-peek'

      const peeked = await peekTid(db, ns)
      const rowBefore = await db.prepare('select HighWater from TidHighWater where Namespace = :ns').get({ ns })
      expect(rowBefore, 'peekTid must not persist a TidHighWater row').to.equal(undefined)

      const allocated = await allocateTid(db, ns)
      expect(allocated, 'the real allocation must be >= what was peeked').to.be.greaterThanOrEqual(peeked)
    })
  })
})
