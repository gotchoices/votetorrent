// The officer daemon's block-timestamp sweeper. On a network that requires timestamps
// (`NumberRequiredTSAs >= 1`), a vote block counts only when enough timestamp authorities saw it before the
// voting close. Voter phones ask through each authority's proxy when they commit, but that is best effort;
// this loop stamps every block of every election whose voting is under way, calling each TSA directly
// (`stampElectionBlocks`, vote-engine), so a block is covered even when its phone got no token.
//
// It only reads networks this peer already has open (the boot reopen opens every joined one); it never
// opens one itself. A tick never overlaps the previous one, and a failure is recorded, never thrown.
// The status line carries counts only.

import type { Database } from '@quereus/quereus'
import { readNetworkTimestampPolicy, stampElectionBlocks, timelineMs, type TimestampFetch } from '@votetorrent/vote-engine/rn'

export const TIMESTAMP_SWEEP_INTERVAL_MS = 5000
export const TIMESTAMP_SWEEP_TIMEOUT_MS = 8000
/** How long a network's `NumberRequiredTSAs` is trusted before it is read again. */
export const TIMESTAMP_POLICY_RECHECK_MS = 60_000
const NETWORK_HASH_RE = /^[A-Za-z0-9_-]{8,128}$/

export interface TimestampSweeperDeps {
  /** The hashes of the networks this peer joined. */
  networkHashes: () => Promise<string[]>
  /** The open strand database of a network, or null when it is not open here. */
  dbOf: (hash: string) => Database | null
  fetch: TimestampFetch
  now: () => number
  record: (where: string, err: unknown) => void
  timeoutMs?: number
}

export interface SweepTickReport {
  networks: number
  elections: number
  blocks: number
  tokens: number
  failures: number
}

/** The elections whose latest revision's voting window holds `nowMs`. */
async function votingElections (db: Database, nowMs: number): Promise<string[]> {
  const latest = new Map<string, { revision: number, timeline: unknown }>()
  for await (const row of db.eval('select ElectionId, Revision, Timeline from ElectionRevision')) {
    const r = row as { ElectionId?: unknown, Revision?: unknown, Timeline?: unknown }
    if (typeof r.ElectionId !== 'string') continue
    const revision = Number(r.Revision)
    const seen = latest.get(r.ElectionId)
    if (seen === undefined || revision > seen.revision) latest.set(r.ElectionId, { revision, timeline: r.Timeline })
  }
  const open: string[] = []
  for (const [id, { timeline }] of latest) {
    const starts = timelineMs(timeline, 'votingStarts')
    const closes = timelineMs(timeline, 'accruingVotes')
    if (starts !== null && closes !== null && nowMs >= starts && nowMs < closes) open.push(id)
  }
  return open
}

/** Per network: the required count read at `at`. Kept by the caller across ticks. */
export type PolicyCache = Map<string, { at: number, required: number }>

/** One pass over every open network that requires timestamps. */
export async function sweepTimestampsOnce (deps: TimestampSweeperDeps, cache: PolicyCache = new Map()): Promise<SweepTickReport> {
  const report: SweepTickReport = { networks: 0, elections: 0, blocks: 0, tokens: 0, failures: 0 }
  let hashes: string[]
  try {
    hashes = [...new Set((await deps.networkHashes()).filter((h) => NETWORK_HASH_RE.test(h)))]
  } catch (e) {
    deps.record('timestamp-sweep.networks', e)
    return report
  }
  for (const hash of hashes) {
    const db = deps.dbOf(hash)
    if (db === null) continue
    try {
      const known = cache.get(hash)
      let required = known?.required ?? 0
      if (known === undefined || deps.now() - known.at >= TIMESTAMP_POLICY_RECHECK_MS) {
        required = (await readNetworkTimestampPolicy(db)).required
        cache.set(hash, { at: deps.now(), required })
      }
      if (required === 0) continue
      report.networks++
      for (const electionId of await votingElections(db, deps.now())) {
        const r = await stampElectionBlocks(db, electionId, { fetch: deps.fetch, nowMs: deps.now(), timeoutMs: deps.timeoutMs ?? TIMESTAMP_SWEEP_TIMEOUT_MS })
        if (r.status === 'policy-invalid') {
          deps.record('timestamp-sweep.policy', new Error(r.detail))
          break
        }
        if (r.status !== 'swept') continue
        report.elections++
        report.blocks += r.stamped
        report.tokens += r.tokens
        report.failures += r.failures
      }
    } catch (e) {
      deps.record('timestamp-sweep.network', e)
    }
  }
  return report
}

export interface TimestampSweeper {
  stop: () => Promise<void>
}

/** Sweep every `intervalMs` until stopped. `onTick` sees each tick's counts. */
export function startTimestampSweeper (
  deps: TimestampSweeperDeps,
  opts: { intervalMs?: number, onTick?: (r: SweepTickReport) => void } = {}
): TimestampSweeper {
  const intervalMs = opts.intervalMs ?? TIMESTAMP_SWEEP_INTERVAL_MS
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> = Promise.resolve()
  const cache: PolicyCache = new Map()
  const tick = (): void => {
    running = sweepTimestampsOnce(deps, cache).then(
      (r) => {
        opts.onTick?.(r)
      },
      (e: unknown) => {
        deps.record('timestamp-sweep', e)
      }
    ).finally(() => {
      if (stopped) return
      timer = setTimeout(tick, intervalMs)
      timer.unref?.()
    })
  }
  timer = setTimeout(tick, intervalMs)
  timer.unref?.()
  return {
    stop: async () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      await running
    }
  }
}
