/**
 * One-shot reads that release their statement.
 *
 * Quereus keeps every prepared statement (its plan and compiled program) in `db.statements` until `finalize()`.
 * A bare `db.prepare(sql).get(params)` never finalizes, so each call left one statement behind for the life of
 * the database: about 250 statements and 7 MB of heap per voter in an in-process election (cli-scale-benchmarks F4).
 *
 * These helpers keep `prepare` as the only entry point, so database wrappers (committed-reads routing) and test
 * doubles that implement or intercept `prepare` keep working, and finalize the statement when the read ends,
 * on success, on error, and when an `allOnce` loop exits early (an `allOnce` that is never iterated is not finalized).
 */

/** The statement shape these helpers need: `finalize` is optional so minimal test doubles still fit. */
interface OneShotStatement {
	finalize?: () => Promise<void> | void
}

interface Prepares<S> {
	prepare(sql: string): S
}

type GetFn = (...args: any[]) => Promise<any>
type AllFn = (...args: any[]) => AsyncIterable<any>
type RowOf<F> = F extends (...args: any[]) => AsyncIterable<infer R> ? R : never

/** `db.prepare(sql).get(...args)`, then finalize. */
export async function getOnce<S extends OneShotStatement & { get: GetFn }>(
	db: Prepares<S>,
	sql: string,
	...args: Parameters<S['get']>
): Promise<Awaited<ReturnType<S['get']>>> {
	const stmt = db.prepare(sql)
	try {
		return await stmt.get(...args)
	} finally {
		await stmt.finalize?.()
	}
}

/**
 * `db.prepare(sql).all(...args)` as an async iterable; the statement is finalized when iteration ends or stops.
 * `prepare` runs at call time, as the bare call did, so a prepare error still throws where it used to.
 */
export function allOnce<S extends OneShotStatement & { all: AllFn }>(
	db: Prepares<S>,
	sql: string,
	...args: Parameters<S['all']>
): AsyncGenerator<RowOf<S['all']>, void, undefined> {
	const stmt = db.prepare(sql)
	return (async function* () {
		try {
			yield* stmt.all(...args)
		} finally {
			await stmt.finalize?.()
		}
	})()
}
