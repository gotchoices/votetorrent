/**
 * committed-reads.spec.ts — `routeReadsPastParkedWrites` (device run 2026-12-10: one dead Voter froze the
 * officer's reads because they queued behind a write parked in its commit).
 *
 * The parked commit is simulated without a network: a serialized read that is never finished holds Quereus's
 * exec mutex, a write queues behind it, and a third read is timed. Without routing that read waits for both;
 * with routing it answers from committed state at once. Memory tables declare `readCommittedSnapshot`, as the
 * optimystic module does.
 */

import { expect } from 'chai'
import { Database } from '@quereus/quereus'
import { isReadOnlySql, routeReadsPastParkedWrites } from '../src/database/committed-reads.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

const sleep = async (n: number): Promise<void> => { await new Promise<void>((resolve) => setTimeout(resolve, n)) }

async function settlesWithin<T> (p: Promise<T>, ms: number): Promise<{ settled: boolean, value?: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<{ settled: false }>((resolve) => { timer = setTimeout(() => resolve({ settled: false }), ms) })
  try {
    return await Promise.race([p.then((value) => ({ settled: true, value })), timeout])
  } finally {
    clearTimeout(timer)
  }
}

async function freshDb (): Promise<Database> {
  const db = new Database()
  await db.exec('create table T (Id integer primary key, V text)')
  await db.exec("insert into T (Id, V) values (1, 'a'), (2, 'b')")
  return db
}

/** Holds the exec mutex: a serialized read, first row taken, never finished. */
async function holdMutex (db: Database): Promise<() => Promise<void>> {
  const it = db.eval('select Id from T')
  await it.next()
  return async () => { await it.return?.(undefined) }
}

async function readCount (db: Database): Promise<number> {
  const row = await db.get('select count(*) as n from T')
  return Number(row?.n)
}

describe('routeReadsPastParkedWrites (reads answer while a write is parked)', function () {
  it('control: without routing, a read queues behind a write that is waiting for the database', async function () {
    const db = await freshDb()
    const release = await holdMutex(db)
    const write = db.exec("insert into T (Id, V) values (3, 'c')")
    await sleep(20)
    const read = readCount(db)
    const early = await settlesWithin(read, 300)
    expect(early.settled, 'the plain read waits for the mutex').to.equal(false)
    await release()
    await write
    expect(await read, 'and, once it runs, sees the write it waited for').to.equal(3)
    await db.close()
  })

  it('with routing, the same read answers at once from committed state, then sees the write once it lands', async function () {
    const db = await freshDb()
    const routing = routeReadsPastParkedWrites(db)
    const release = await holdMutex(db)
    const write = db.exec("insert into T (Id, V) values (3, 'c')")
    await sleep(20)
    expect(routing.writesInFlight(), 'the queued write is counted before it holds the mutex').to.equal(1)
    const early = await settlesWithin(readCount(db), 300)
    expect(early.settled, 'the routed read does not wait').to.equal(true)
    expect(early.value, 'it serves the last committed state').to.equal(2)
    // The other read shapes route too.
    const viaEval: unknown[] = []
    for await (const row of db.eval('select Id from T order by Id')) viaEval.push(row.Id)
    expect(viaEval).to.deep.equal([1, 2])
    const viaPrepare = await settlesWithin(db.prepare('select V from T where Id = :id').get({ id: 2 }), 300)
    expect(viaPrepare.settled, 'a prepared read routes as well').to.equal(true)
    expect(viaPrepare.value?.V).to.equal('b')
    expect(routing.routedReads()).to.be.greaterThan(2)

    await release()
    await write
    expect(routing.writesInFlight(), 'the counter drops once the write settles').to.equal(0)
    const before = routing.routedReads()
    expect(await readCount(db), 'with no write in flight the read is the ordinary one and sees the write').to.equal(3)
    expect(routing.routedReads(), 'no routing with nothing in flight').to.equal(before)
    await db.close()
  })

  it('a failed write still drops the counter', async function () {
    const db = await freshDb()
    const routing = routeReadsPastParkedWrites(db)
    let failed = false
    try {
      await db.exec("insert into T (Id, V) values (1, 'dup')")
    } catch {
      failed = true
    }
    expect(failed, 'a duplicate key is refused').to.equal(true)
    expect(routing.writesInFlight()).to.equal(0)
    await db.close()
  })

  it('inside an explicit transaction a read still sees its own uncommitted write (Quereus keeps it serialized)', async function () {
    const db = await freshDb()
    routeReadsPastParkedWrites(db)
    await db.exec('begin')
    await db.exec("insert into T (Id, V) values (3, 'c')")
    expect(await readCount(db), 'the transaction sees its own row').to.equal(3)
    await db.exec('rollback')
    expect(await readCount(db)).to.equal(2)
    await db.close()
  })

  it('asks for nothing while an explicit transaction is open (Quereus would refuse and prepare twice)', async function () {
    const db = await freshDb()
    const routing = routeReadsPastParkedWrites(db)
    await db.exec('begin')
    await db.exec("insert into T (Id, V) values (3, 'c')")
    const before = routing.routedReads()
    expect(await readCount(db)).to.equal(3)
    expect(routing.routedReads(), 'no committed read asked inside BEGIN').to.equal(before)
    await db.exec('rollback')
    await db.close()
  })

  it('a Proxy around the database still sees the prepare that Quereus issues inside get/eval', async function () {
    const raw = await freshDb()
    const prepared: string[] = []
    const proxy: Database = new Proxy(raw, {
      get (target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown
        if (prop === 'prepare') {
          return (sql: string, ...rest: unknown[]) => { prepared.push(sql); return (value as (...a: unknown[]) => unknown).call(receiver, sql, ...rest) }
        }
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(receiver) : value
      }
    })
    routeReadsPastParkedWrites(proxy)
    await proxy.get('select count(*) as n from T')
    for await (const _ of proxy.eval('select Id from T')) { /* drain */ }
    expect(prepared, 'each read prepared once, through the proxy').to.deep.equal(['select count(*) as n from T', 'select Id from T'])
    prepared.length = 0
    for await (const _ of raw.eval('select Id from T')) { /* drain */ }
    expect(prepared, 'a read on the raw database does not pass through the proxy').to.deep.equal([])
    await raw.close()
  })

  // Phone run p3 (2026-12-17): the holder was a READ (the 30 s schema-version check, waiting on a sleeping
  // phone), so no write was in flight and the rule above never fired.
  it('control: without routing, a read waits as long as another read holds the database', async function () {
    const db = await freshDb()
    const release = await holdMutex(db)
    const read = readCount(db)
    expect((await settlesWithin(read, 300)).settled, 'the plain read waits for the holder').to.equal(false)
    await release()
    expect(await read).to.equal(2)
    await db.close()
  })

  it('a read stops waiting once another READ has held the database too long, and answers from committed state', async function () {
    const db = await freshDb()
    const routing = routeReadsPastParkedWrites(db, { heldLockReadWaitMs: 100 })
    expect(routing.timesLockHolder, 'this Quereus still has takeExecMutex to time the holder').to.equal(true)
    const release = await holdMutex(db)
    expect(routing.writesInFlight(), 'no write is in flight').to.equal(0)

    const t0 = Date.now()
    const viaGet = await settlesWithin(readCount(db), 1000)
    expect(viaGet.settled, 'the read does not wait for the holder').to.equal(true)
    expect(viaGet.value).to.equal(2)
    expect(Date.now() - t0, 'it gave the holder its 100 ms first').to.be.at.least(90)
    expect(routing.heldLockReads()).to.equal(1)

    // The holder is now past its limit: later reads go at once, in every read shape.
    const t1 = Date.now()
    const viaEval: unknown[] = []
    for await (const row of db.eval('select Id from T order by Id')) viaEval.push(row.Id)
    expect(viaEval).to.deep.equal([1, 2])
    const viaPrepare = await db.prepare('select V from T where Id = :id').get({ id: 2 })
    expect((viaPrepare as any)?.V).to.equal('b')
    const viaAll: unknown[] = []
    for await (const row of db.prepare('select Id from T order by Id').all()) viaAll.push(row)
    expect(viaAll.length).to.equal(2)
    expect(Date.now() - t1, 'no second wait').to.be.below(90)
    expect(routing.heldLockReads()).to.equal(4)

    await release()
    const before = routing.routedReads()
    expect(await readCount(db)).to.equal(2)
    expect(routing.routedReads(), 'with the database free again the read is the ordinary one').to.equal(before)
    await db.close()
  })

  it('a read behind a short hold waits for it and stays an ordinary read', async function () {
    const db = await freshDb()
    const routing = routeReadsPastParkedWrites(db, { heldLockReadWaitMs: 500 })
    const release = await holdMutex(db)
    const read = readCount(db)
    await sleep(40)
    await release()
    expect(await read).to.equal(2)
    expect(routing.routedReads(), 'nothing was routed').to.equal(0)
    await db.close()
  })

  it('a read that waited for the holder is still routed if a write queues meanwhile', async function () {
    const db = await freshDb()
    const routing = routeReadsPastParkedWrites(db, { heldLockReadWaitMs: 5000 })
    const release = await holdMutex(db)
    const read = readCount(db)
    await sleep(20)
    const write = db.exec("insert into T (Id, V) values (3, 'c')")
    await sleep(20)
    // The waiting read wakes at the next lock change or its own limit; a new read routes at once.
    expect((await settlesWithin(readCount(db), 300)).value, 'a new read is routed by the write rule').to.equal(2)
    await release()
    await write
    expect([2, 3]).to.include(await read)
    expect(routing.heldLockReads(), 'the held-lock rule never fired').to.equal(0)
    await db.close()
  })

  it('is idempotent on the same database', async function () {
    const db = await freshDb()
    const a = routeReadsPastParkedWrites(db)
    const b = routeReadsPastParkedWrites(db)
    expect(b).to.equal(a)
    expect(db).to.be.instanceOf(Database)
    await db.close()
  })

  it('classifies statements by their first keyword, past comments', function () {
    expect(isReadOnlySql('select 1')).to.equal(true)
    expect(isReadOnlySql('  \n -- note\n /* x */ SELECT * from T')).to.equal(true)
    expect(isReadOnlySql('values (1)')).to.equal(true)
    expect(isReadOnlySql('with x as (select 1) select * from x')).to.equal(true)
    expect(isReadOnlySql('with x as (select 1) insert into T select * from x')).to.equal(false)
    expect(isReadOnlySql('insert into T values (1)')).to.equal(false)
    expect(isReadOnlySql('insert or replace into T values (1)')).to.equal(false)
    expect(isReadOnlySql('update T set V = 1')).to.equal(false)
    expect(isReadOnlySql('delete from T')).to.equal(false)
    expect(isReadOnlySql('BEGIN')).to.equal(false)
    expect(isReadOnlySql('selected')).to.equal(false)
  })
})
