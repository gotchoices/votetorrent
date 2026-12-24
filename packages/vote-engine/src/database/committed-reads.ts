import type { Database, SqlParameters, SqlValue, StatementOptions } from '@quereus/quereus'

/**
 * Reads that answer while a write is parked (device run 2026-12-10, `officer-reads-block-on-dead-voter`).
 *
 * Quereus runs every statement on a database one at a time (`Database.execMutex`). A strand write
 * commits against the cohort, and when a cohort member is dead that commit can retry for minutes
 * while it still holds the mutex. Every read queued behind it waits the whole time. On the
 * 2026-12-10 run one dead Voter froze the iPhone officer's election reads for ~11 min, and the
 * queued reads drained in start order once the Voter came back.
 *
 * Quereus already has the remedy, per call: `readConcurrency: 'committed'` runs an eligible read
 * off the mutex against each table's last committed state, and the optimystic module declares
 * `readCommittedSnapshot`. It is NOT asked for on every read. A committed read is served from a
 * pinned snapshot that does not refresh from the network, so using it always would stop reads from
 * seeing rows other devices wrote (cadre-core measured exactly that for its control database, see
 * `ControlDatabase.readRowsOnce`). So, as cadre-core does there: a read asks for it only while a
 * write is in flight on this database.
 *
 * "A write is in flight" = a non-read `exec`/`eval`/`run` issued through this database is running,
 * or an implicit (autocommit) transaction is open. The counter covers a write that is still waiting
 * for the mutex, which `getAutocommit()` cannot see. While an EXPLICIT transaction is open nothing is
 * routed (see below).
 *
 * Where it cannot help: an EXPLICIT transaction (`BEGIN ... COMMIT`) that parks in its COMMIT.
 * Quereus refuses the committed path while one is open, because a read inside it must see its own
 * writes and Quereus cannot tell whose read it is; those reads still wait. Routing is best effort and
 * never an error: an ineligible read falls back to the serialized path.
 *
 * What a routed read gives up: seeing a write that has not finished committing, and rows other
 * devices wrote since the table last refreshed. An awaited write is committed by the time it
 * returns, so a flow that writes and then reads still sees its own write.
 */

const ROUTED = Symbol.for('votetorrent.committedReadsRouted')

export interface CommittedReadRouting {
  /** Writes issued through this database that have not settled. */
  writesInFlight: () => number
  /** Reads sent to the committed path so far. */
  routedReads: () => number
}

/** Strip leading whitespace and SQL comments, so the first keyword can be read. */
function leadingSql (sql: string): string {
  let s = sql
  for (;;) {
    const t = s.trimStart()
    if (t.startsWith('--')) {
      const nl = t.indexOf('\n')
      s = nl < 0 ? '' : t.slice(nl + 1)
    } else if (t.startsWith('/*')) {
      const end = t.indexOf('*/')
      s = end < 0 ? '' : t.slice(end + 2)
    } else {
      return t
    }
  }
}

/**
 * True for a statement that only reads: `select`/`values`, or a `with` that contains no DML.
 * Exported for tests. A misread write is still safe: Quereus refuses the committed path for any
 * side-effecting statement and runs it serialized; it just is not counted as a write.
 */
export function isReadOnlySql (sql: string): boolean {
  const head = leadingSql(sql)
  if (/^(select|values)\b/i.test(head)) return true
  if (/^with\b/i.test(head)) return !/\b(insert|update|delete|replace)\b/i.test(head)
  return false
}

/**
 * Make reads on `db` answer from committed state while a write on it is in flight. Patches the
 * instance in place (so its identity, prototype and plugin registrations are unchanged) and is
 * idempotent. Returns counters for diagnostics and tests.
 */
export function routeReadsPastParkedWrites (db: Database): CommittedReadRouting {
  const anyDb = db as any
  if (anyDb[ROUTED] !== undefined) return anyDb[ROUTED] as CommittedReadRouting

  let writes = 0
  let routed = 0
  // An EXPLICIT transaction disqualifies the committed path in Quereus itself (a read inside it must see
  // its own writes), and asking anyway costs a second prepare when Quereus falls back. So: never ask then.
  const explicitTransactionOpen = (): boolean => !db.getAutocommit() && anyDb._isImplicitTransaction?.() !== true
  const inFlight = (): boolean => !explicitTransactionOpen() && (writes > 0 || !db.getAutocommit())
  const withRouting = (options: StatementOptions | undefined): StatementOptions | undefined => {
    if (options?.readConcurrency !== undefined || !inFlight()) return options
    routed++
    return { ...(options ?? {}), readConcurrency: 'committed' }
  }
  async function countWrite<T> (run: () => Promise<T>): Promise<T> {
    writes++
    try {
      return await run()
    } finally {
      writes--
    }
  }
  async function * countWriteRows<T> (rows: () => AsyncIterableIterator<T>): AsyncIterableIterator<T> {
    writes++
    try {
      yield * rows()
    } finally {
      writes--
    }
  }

  // The originals, UNBOUND: each patched method calls them with the `this` it was called with, so a
  // caller that wraps this database (a Proxy whose methods run with `this` = the proxy) still sees the
  // `this.prepare(...)` that Quereus's own get/eval/exec issue internally.
  // Read through property descriptors, not `db.x`: when `db` is a Proxy, its get trap may hand back a
  // function already bound to the proxy, and calling that with another `this` would not take.
  const original = (name: string): (...a: unknown[]) => any => {
    for (let o: object | null = db; o !== null; o = Object.getPrototypeOf(o)) {
      const d = Object.getOwnPropertyDescriptor(o, name)
      if (d !== undefined && typeof d.value === 'function') return d.value
    }
    throw new Error(`routeReadsPastParkedWrites: Database has no ${name}()`)
  }
  const exec = original('exec') as (...a: unknown[]) => Promise<void>
  const evalRows = original('eval') as (...a: unknown[]) => AsyncIterableIterator<Record<string, SqlValue>>
  const getRow = original('get') as (...a: unknown[]) => Promise<Record<string, SqlValue> | undefined>
  const prepare = original('prepare')

  anyDb.exec = async function (this: unknown, sql: string, params?: SqlParameters, options?: unknown): Promise<void> {
    if (isReadOnlySql(sql)) return await exec.call(this, sql, params, options)
    return await countWrite(async () => await exec.call(this, sql, params, options))
  }
  anyDb.eval = function (this: unknown, sql: string, params?: SqlParameters | SqlValue[], options?: StatementOptions): AsyncIterableIterator<Record<string, SqlValue>> {
    if (isReadOnlySql(sql)) return evalRows.call(this, sql, params, withRouting(options))
    return countWriteRows(() => evalRows.call(this, sql, params, options))
  }
  anyDb.get = async function (this: unknown, sql: string, params?: SqlParameters | SqlValue[], options?: StatementOptions): Promise<Record<string, SqlValue> | undefined> {
    if (isReadOnlySql(sql)) return await getRow.call(this, sql, params, withRouting(options))
    return await countWrite(async () => await getRow.call(this, sql, params, options))
  }
  anyDb.prepare = function (this: unknown, sql: string, ...rest: unknown[]): any {
    const stmt: any = prepare.call(this, sql, ...rest)
    const read = isReadOnlySql(sql)
    const run = stmt.run as (...a: unknown[]) => Promise<void>
    const get = stmt.get as (...a: unknown[]) => Promise<unknown>
    const all = stmt.all as (...a: unknown[]) => AsyncIterableIterator<unknown>
    if (read) {
      stmt.get = async function (this: unknown, params?: unknown, options?: StatementOptions) { return await get.call(this, params, withRouting(options)) }
      stmt.all = function (this: unknown, params?: unknown, options?: StatementOptions) { return all.call(this, params, withRouting(options)) }
    } else {
      stmt.run = async function (this: unknown, params?: unknown, options?: StatementOptions) { return await countWrite(async () => await run.call(this, params, options)) }
      stmt.get = async function (this: unknown, params?: unknown, options?: StatementOptions) { return await countWrite(async () => await get.call(this, params, options)) }
      stmt.all = function (this: unknown, params?: unknown, options?: StatementOptions) { return countWriteRows(() => all.call(this, params, options)) }
    }
    return stmt
  }

  const routing: CommittedReadRouting = { writesInFlight: () => writes, routedReads: () => routed }
  Object.defineProperty(anyDb, ROUTED, { value: routing, enumerable: false })
  return routing
}
