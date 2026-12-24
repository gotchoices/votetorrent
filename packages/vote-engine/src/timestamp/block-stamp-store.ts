// block-stamp-store.ts: storing VoteBlockTimestamp rows, and the sweeper authority servers run.
//
// The sweeper stamps every block of an election that still lacks enough valid tokens, calling each
// TSA directly (an authority server, so no voter's address reaches a TSA). It runs only while a stamp
// can still count: before the voting close. Run it often during voting (every few seconds): a block
// committed just before the close is only counted if a TSA witnesses it before the close.

import type { Database, SqlValue } from '@quereus/quereus'
import { digestFields, resolveHasher, resolveOutputEncoder } from '@optimystic/quereus-plugin-crypto'
import { blockExistedBy, timelineMs, voteBlockImprint } from './block-stamps.js'
import { requestTimestampTokens, type FetchLike } from './client.js'
import { readTimestampPolicy, timestampPolicyProblem, type TimestampPolicy } from './policy.js'

const hasher = resolveHasher('sha256')
const encode = resolveOutputEncoder('base64url')

/** VoteBlockTimestamp.TokenDigest: the JS twin of SQL `Digest(Token)`. */
export const tokenDigest = (token: string): string => digestFields([token], hasher, encode) as string

async function all (db: Database, sql: string, params: Record<string, SqlValue> = {}): Promise<Array<Record<string, SqlValue>>> {
  const out: Array<Record<string, SqlValue>> = []
  for await (const row of db.eval(sql, params)) out.push(row as Record<string, SqlValue>)
  return out
}

/** The insert statement; run inside the caller's transaction when there is one. */
export async function insertBlockTimestamp (db: Database, electionId: string, blockCid: string, token: string): Promise<void> {
  await db.exec(
    'insert into VoteBlockTimestamp (ElectionId, BlockCid, TokenDigest, Token) values (:e, :c, :d, :t)',
    { e: electionId, c: blockCid, d: tokenDigest(token), t: token } as never
  )
}

/** Store tokens one statement each; a token already stored, or refused, is skipped. Returns how many landed. */
export async function storeBlockTimestamps (db: Database, electionId: string, blockCid: string, tokens: readonly string[]): Promise<number> {
  let stored = 0
  for (const token of new Set(tokens)) {
    try {
      await insertBlockTimestamp(db, electionId, blockCid, token)
      stored++
    } catch { /* duplicate or refused: the tally ignores what is not there */ }
  }
  return stored
}

/** The network's timestamp policy from the strand's Network row. */
export async function readNetworkTimestampPolicy (db: Database): Promise<TimestampPolicy> {
  const [row] = await all(db, 'select TimestampAuthorities, NumberRequiredTSAs from Network')
  return readTimestampPolicy(row?.TimestampAuthorities, row?.NumberRequiredTSAs)
}

export type SweepResult =
  | { status: 'not-required' | 'closed' | 'not-open' | 'no-election' }
  | { status: 'policy-invalid', detail: string }
  | {
    status: 'swept'
    blocks: number
    stamped: number
    tokens: number
    failures: number
    /** One entry per failed request: the authority's index and the closed code (client.ts). Never a url or a cid. */
    failed: Array<{ index: number, code: string }>
  }

/**
 * Stamp every block of the election's current revision that fewer than k TSAs vouch for. Asks only the
 * TSAs that have not vouched yet. Never throws for a TSA or storage failure; counts it.
 */
export async function stampElectionBlocks (
  db: Database, electionId: string, opts: { fetch: FetchLike, nowMs: number, timeoutMs?: number }
): Promise<SweepResult> {
  const policy = await readNetworkTimestampPolicy(db)
  if (policy.required === 0) return { status: 'not-required' }
  const problem = timestampPolicyProblem(policy)
  if (problem !== null) return { status: 'policy-invalid', detail: problem }
  const [rev] = await all(db, 'select Revision, Timeline from ElectionRevision where ElectionId = :e order by Revision desc limit 1', { e: electionId })
  if (rev === undefined) return { status: 'no-election' }
  const starts = timelineMs(rev.Timeline, 'votingStarts')
  const closes = timelineMs(rev.Timeline, 'accruingVotes')
  if (starts === null || closes === null) return { status: 'no-election' }
  if (opts.nowMs < starts) return { status: 'not-open' }
  if (opts.nowMs >= closes) return { status: 'closed' }
  const revision = Number(rev.Revision)
  const blocks = await all(db, 'select Cid, BallotId from VoteBlock where ElectionId = :e and ElectionRevision = :r', { e: electionId, r: revision })
  const stored = await all(db, 'select BlockCid, Token from VoteBlockTimestamp where ElectionId = :e', { e: electionId })
  const tokensOf = new Map<string, string[]>()
  for (const t of stored) {
    if (typeof t.BlockCid !== 'string' || typeof t.Token !== 'string') continue
    const list = tokensOf.get(t.BlockCid)
    if (list === undefined) tokensOf.set(t.BlockCid, [t.Token])
    else list.push(t.Token)
  }
  let stamped = 0
  let tokens = 0
  const failed: Array<{ index: number, code: string }> = []
  for (const b of blocks) {
    if (typeof b.Cid !== 'string' || typeof b.BallotId !== 'string') continue
    const scope = { electionId, electionRevision: revision, ballotId: b.BallotId, cid: b.Cid }
    const vouched = blockExistedBy(scope, tokensOf.get(b.Cid) ?? [], policy)
    if (vouched.size >= policy.required) continue
    const missing = new Set(policy.authorities.map((_, i) => i).filter(i => policy.authorities[i]!.anchor !== null && !vouched.has(i)))
    const got = await requestTimestampTokens(policy, voteBlockImprint(scope), { fetch: opts.fetch, via: 'direct', timeoutMs: opts.timeoutMs, only: missing })
    for (const f of got.failures) failed.push({ index: f.index, code: f.code })
    const n = await storeBlockTimestamps(db, electionId, b.Cid, got.tokens)
    tokens += n
    if (n > 0) stamped++
  }
  return { status: 'swept', blocks: blocks.length, stamped, tokens, failures: failed.length, failed }
}
