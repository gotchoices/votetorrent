import type { StagingReadReport, StagingUnreadableRow } from '@votetorrent/vote-engine/rn'

/**
 * incremental-intake.ts — the officer sync reads staged rows from where the last sync stopped.
 *
 * Before this, every peer sync re-read and re-opened every staged registration request,
 * association request and attestation on the strand, then looked each one up locally, twice. Each
 * sync therefore cost more with every voter that had ever staged a row, so an election's total
 * intake work grew with the square of its voters (16 Dec benchmark: an officer's sync work per
 * voter ceremony doubled between the first and the twelfth voter).
 *
 * A stream keeps, per staging table:
 * - `cursor`: the transport's `highWaterCursor` from the last read, passed back as `sinceCursor`;
 * - `open`: delivered documents not yet settled, retried on every sync (an attestation can arrive
 *   before its request is challenged, and a failed import must be tried again);
 * - `settled`: ids known to be done (imported or present locally), never looked up again;
 * - `unreadable`: rows that could not be opened, still reported on every sync as before.
 *
 * Every `FULL_EVERY`-th read is a full re-read that forgets `settled` and `unreadable`, so the
 * incremental state can never drift far from the strand: a row deleted locally, a transient open
 * failure, or a row above an in-sequence gap is picked up again within that many syncs.
 */

export const FULL_EVERY = 8

export interface IntakeStream<T> {
  cursor?: string
  readonly open: Map<string, T>
  readonly settled: Set<string>
  readonly unreadable: Map<string, StagingUnreadableRow>
}

export function newStream<T>(): IntakeStream<T> {
  return { open: new Map(), settled: new Set(), unreadable: new Map() }
}

export interface IntakeStreams<R, A, T> {
  readonly registration: IntakeStream<R>
  readonly associationRequests: IntakeStream<A>
  readonly attestations: IntakeStream<T>
  /** Reads since the last full re-read; 0 forces the next read to be full. */
  reads: number
}

export function newStreams<R, A, T>(): IntakeStreams<R, A, T> {
  return { registration: newStream(), associationRequests: newStream(), attestations: newStream(), reads: 0 }
}

/** Starts one sync's reads: true when this sync must re-read everything. */
export function beginReads(streams: IntakeStreams<unknown, unknown, unknown>): boolean {
  const full = streams.reads % FULL_EVERY === 0
  streams.reads += 1
  return full
}

/**
 * Reads one staging table into its stream and returns what this sync must work on: the stream's
 * open documents (new ones plus any still unsettled) and its unreadable rows. `keep` filters
 * delivered documents before they enter the stream (e.g. another authority's requests).
 */
export async function readInto<T>(
  stream: IntakeStream<T>,
  full: boolean,
  read: (sinceCursor?: string) => Promise<StagingReadReport<T>>,
  idOf: (doc: T) => string,
  keep: (doc: T) => boolean = () => true,
): Promise<{ docs: T[]; unreadable: StagingUnreadableRow[] }> {
  if (full) {
    stream.cursor = undefined
    stream.settled.clear()
    stream.unreadable.clear()
  }
  const report = await read(stream.cursor)
  for (const row of report.unreadable) stream.unreadable.set(row.requestId, row)
  for (const doc of report.delivered) {
    if (!keep(doc)) continue
    const id = idOf(doc)
    if (stream.settled.has(id)) continue
    stream.open.set(id, doc)
    stream.unreadable.delete(id)
  }
  if (report.highWaterCursor !== undefined && (stream.cursor === undefined || report.highWaterCursor > stream.cursor)) {
    stream.cursor = report.highWaterCursor
  }
  return { docs: [...stream.open.values()], unreadable: [...stream.unreadable.values()] }
}

/** Marks a document done: it leaves `open` and is never looked up again until the next full read. */
export function settle(stream: IntakeStream<unknown>, id: string): void {
  stream.open.delete(id)
  stream.settled.add(id)
}
