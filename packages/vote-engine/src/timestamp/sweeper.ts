// sweeper.ts: the block-timestamp sweeper an authority server runs. On a network that requires timestamps
// (`NumberRequiredTSAs >= 1`), a vote block counts only when enough timestamp authorities saw it before the
// voting close. Voter phones ask through each authority's proxy when they commit, but that is best effort;
// this loop stamps every block of every election whose voting is under way, calling each TSA directly
// (`stampElectionBlocks`), so a block is covered even when its phone got no token.
//
// Two hosts run it: the vote-cli officer daemon (always on) and the Authority app (only while the app
// runs). It only reads networks the host already has open; it never opens one itself. A tick never
// overlaps the previous one, and a failure is recorded, never thrown. The report carries counts only.
//
// Each failed request to a TSA is recorded too, at `timestamp-sweep.tsa.<index>` as a
// `TimestampRequestError` whose code is a closed word (`http-503`, `timeout`, `network`,
// `invalid-token:<check>`, ...). The running sweeper records a failure once and then not again until a
// tick passes without it, so a TSA that stays down does not write a record every few seconds.
//
// Platform-neutral: no Node or React Native import, no clock or timer read except through `deps.now`
// and the global setTimeout. A Node timer is unref'd so it never holds a process open; a React Native
// timer id is a number with no unref, and is left as it is.

import type { Database } from '@quereus/quereus'
import { readNetworkTimestampPolicy, stampElectionBlocks } from './block-stamp-store.js'
import { timelineMs } from './block-stamps.js'
import type { FetchLike } from './client.js'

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
  fetch: FetchLike
  now: () => number
  record: (where: string, err: unknown) => void
  timeoutMs?: number
}

export interface TimestampSweepReport {
  networks: number
  elections: number
  blocks: number
  tokens: number
  failures: number
}

/**
 * One failed request to a timestamp authority, as the sweeper records it. The message and the code are
 * closed: never the TSA's url, its reply text, a block cid or a network hash.
 */
export class TimestampRequestError extends Error {
  override readonly name = 'TimestampRequestError'
  readonly code: string
  readonly authorityIndex: number
  constructor (authorityIndex: number, code: string) {
    super(`timestamp authority ${authorityIndex}: ${code}`)
    this.code = code
    this.authorityIndex = authorityIndex
  }
}

/** Per network: the required count read at `at`. Kept by the caller across ticks. */
export type TimestampPolicyCache = Map<string, { at: number, required: number }>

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

/** One pass over every open network that requires timestamps. */
export async function sweepTimestampsOnce (deps: TimestampSweeperDeps, cache: TimestampPolicyCache = new Map()): Promise<TimestampSweepReport> {
  const report: TimestampSweepReport = { networks: 0, elections: 0, blocks: 0, tokens: 0, failures: 0 }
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
        for (const f of r.failed) deps.record(`timestamp-sweep.tsa.${f.index}`, new TimestampRequestError(f.index, f.code))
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

/** What makes two failures the same for the once-until-clear rule: the error's name and string code. */
function failureKey (err: unknown): string {
  if (err === null || typeof err !== 'object') return typeof err
  const { name, code } = err as { name?: unknown, code?: unknown }
  return `${typeof name === 'string' ? name : 'Error'}:${typeof code === 'string' ? code : ''}`
}

/** Unref a Node timer so it never keeps the process alive. React Native timer ids are numbers with no unref. */
function unrefTimer (timer: unknown): void {
  if (timer === null || typeof timer !== 'object') return
  const unref = (timer as { unref?: unknown }).unref
  if (typeof unref === 'function') unref.call(timer)
}

/** Sweep every `intervalMs` until stopped. `onTick` sees each tick's counts. */
export function startTimestampSweeper (
  deps: TimestampSweeperDeps,
  opts: { intervalMs?: number, onTick?: (r: TimestampSweepReport) => void } = {}
): TimestampSweeper {
  const intervalMs = opts.intervalMs ?? TIMESTAMP_SWEEP_INTERVAL_MS
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let running: Promise<void> = Promise.resolve()
  const cache: TimestampPolicyCache = new Map()
  // A failure is recorded once, then again only after a tick that did not have it.
  let lastTick = new Set<string>()
  let thisTick = new Set<string>()
  const record = (where: string, err: unknown): void => {
    const key = `${where} ${failureKey(err)}`
    if (!lastTick.has(key) && !thisTick.has(key)) deps.record(where, err)
    thisTick.add(key)
  }
  const tickDeps: TimestampSweeperDeps = { ...deps, record }
  const endTick = (): void => {
    lastTick = thisTick
    thisTick = new Set()
  }
  const schedule = (): void => {
    timer = setTimeout(tick, intervalMs)
    unrefTimer(timer)
  }
  const tick = (): void => {
    timer = undefined
    running = sweepTimestampsOnce(tickDeps, cache).then(
      (r) => {
        endTick()
        opts.onTick?.(r)
      },
      (e: unknown) => {
        record('timestamp-sweep', e)
        endTick()
      }
    ).finally(() => {
      if (!stopped) schedule()
    })
  }
  schedule()
  return {
    stop: async () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
      await running
    }
  }
}
