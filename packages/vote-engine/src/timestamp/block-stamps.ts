// block-stamps.ts: witnessed times for vote blocks (doc/election.md, "Timestamping: External
// timestamping of received blocks is required to prevent retroactive exclusion").
//
// The schema's WithinVotingWindow CHECK compares the insert with the WRITER's clock, which the writer
// chooses. A timestamp token over the block proves the block existed no later than the TSA's genTime
// plus its stated accuracy, a time no writer chooses. When the network requires timestamps
// (NumberRequiredTSAs = k >= 1), a block counts only when k distinct TSAs vouch for it and the k-th
// earliest of their times is before the voting close (Timeline.accruingVotes). A block one of them
// shows existing before votingStarts is refused too. With k = 0 nothing changes: blocks are judged
// as before, on the writer's clock.
//
// Tokens are evidence anyone can add (VoteBlockTimestamp rows): a late token cannot help a late
// block, because no TSA dates a token before the moment it signs it, and an invalid one is ignored.
//
// The imprint binds the token to one block of one ballot of one election revision.

import { sha256 } from '@noble/hashes/sha2.js'
import { fromBase64url } from '../pool/pool-codec.js'
import { verifyTimeStampToken, type TimestampAnchor } from './rfc3161.js'
import type { TimestampPolicy } from './policy.js'

export interface VoteBlockStampScope {
  electionId: string
  electionRevision: number
  ballotId: string
  cid: string
}

/** SHA-256 over `vt-vote-block/1`, the election, its revision, the ballot and the block Cid, newline separated. */
export function voteBlockImprint (scope: VoteBlockStampScope): Uint8Array {
  const text = ['vt-vote-block/1', scope.electionId, String(scope.electionRevision), scope.ballotId, scope.cid].join('\n')
  return sha256(new TextEncoder().encode(text))
}

export type BlockTimeVerdict =
  | { status: 'not-required' }
  | {
    status: 'witnessed'
    /** the k-th earliest of the TSAs' latest possible times: the block existed by then */
    witnessedAt: number
    /** distinct TSAs with a valid token */
    authorities: number
  }
  | { status: 'missing', valid: number, required: number }
  | { status: 'after-close', witnessedAt: number, closesAt: number }
  | { status: 'before-voting', existedBy: number, votingStarts: number }

export interface BlockTimeInput {
  scope: VoteBlockStampScope
  /** base64url DER tokens stored for the block, any order, junk included */
  tokens: readonly string[]
  policy: TimestampPolicy
  votingStarts: number
  /** Timeline.accruingVotes: no vote is accepted from then on */
  votingCloses: number
}

/** The anchors a policy can verify with, and which authority each belongs to. */
export function policyAnchors (policy: TimestampPolicy): { anchors: TimestampAnchor[], authorityOf: number[] } {
  const anchors: TimestampAnchor[] = []
  const authorityOf: number[] = []
  policy.authorities.forEach((a, i) => {
    if (a.anchor !== null) {
      anchors.push(a.anchor)
      authorityOf.push(i)
    }
  })
  return { anchors, authorityOf }
}

/**
 * Token verdicts already reached, by token, imprint and anchor set. A verdict is a pure function of
 * those three (the signer certificate is judged at the token's own genTime, never at the clock), and
 * tokens are never deleted, so the sweeper re-reading every block's tokens every few seconds and every
 * tally read re-judging every block no longer re-run an RSA verify per token each time. Bounded; an
 * evicted verdict is simply recomputed.
 */
type TokenOutcome = { ok: false } | { ok: true, anchorIndex: number, genTime: number, accuracyMs: number }
const TOKEN_VERDICT_LIMIT = 32768
const tokenVerdicts = new Map<string, TokenOutcome>()
const anchorSetKeys = new WeakMap<TimestampPolicy, string>()

function hex (bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += (bytes[i]! < 16 ? '0' : '') + bytes[i]!.toString(16)
  return s
}

/** The anchors' certificates, in order, as one digest (computed once per policy object). */
function anchorSetKey (policy: TimestampPolicy, anchors: readonly TimestampAnchor[]): string {
  const known = anchorSetKeys.get(policy)
  if (known !== undefined) return known
  const h = sha256.create()
  for (const a of anchors) {
    const len = new Uint8Array(4)
    new DataView(len.buffer).setUint32(0, a.certificate.der.length, false)
    h.update(len)
    h.update(a.certificate.der)
  }
  const key = hex(h.digest())
  anchorSetKeys.set(policy, key)
  return key
}

function verifyTokenMemo (der: Uint8Array, imprint: Uint8Array, imprintHex: string, anchors: readonly TimestampAnchor[], anchorsKey: string): TokenOutcome {
  const key = `${anchorsKey}|${imprintHex}|${hex(sha256(der))}`
  const known = tokenVerdicts.get(key)
  if (known !== undefined) return known
  const v = verifyTimeStampToken(der, { imprint, anchors })
  const outcome: TokenOutcome = v.ok ? { ok: true, anchorIndex: v.anchorIndex, genTime: v.genTime, accuracyMs: v.accuracyMs } : { ok: false }
  if (tokenVerdicts.size >= TOKEN_VERDICT_LIMIT) {
    const oldest = tokenVerdicts.keys().next()
    if (oldest.done !== true) tokenVerdicts.delete(oldest.value)
  }
  tokenVerdicts.set(key, outcome)
  return outcome
}

/** For each authority, the earliest time its valid tokens show the block existing. */
export function blockExistedBy (scope: VoteBlockStampScope, tokens: readonly string[], policy: TimestampPolicy): Map<number, number> {
  const { anchors, authorityOf } = policyAnchors(policy)
  const imprint = voteBlockImprint(scope)
  const best = new Map<number, number>()
  if (anchors.length === 0) return best
  const imprintHex = hex(imprint)
  const anchorsKey = anchorSetKey(policy, anchors)
  for (const text of new Set(tokens)) {
    const der = fromBase64url(text)
    if (der === null) continue
    const v = verifyTokenMemo(der, imprint, imprintHex, anchors, anchorsKey)
    if (!v.ok) continue
    const authority = authorityOf[v.anchorIndex]!
    const by = v.genTime + v.accuracyMs
    const prev = best.get(authority)
    if (prev === undefined || by < prev) best.set(authority, by)
  }
  return best
}

/** The verdict on one block's witnessed time. Pure; never throws for bad tokens. */
export function judgeBlockTime (input: BlockTimeInput): BlockTimeVerdict {
  const k = input.policy.required
  if (k === 0) return { status: 'not-required' }
  const times = [...blockExistedBy(input.scope, input.tokens, input.policy).values()].sort((a, b) => a - b)
  if (times.length < k) return { status: 'missing', valid: times.length, required: k }
  if (times[0]! < input.votingStarts) return { status: 'before-voting', existedBy: times[0]!, votingStarts: input.votingStarts }
  const witnessedAt = times[k - 1]!
  if (witnessedAt >= input.votingCloses) return { status: 'after-close', witnessedAt, closesAt: input.votingCloses }
  return { status: 'witnessed', witnessedAt, authorities: times.length }
}

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/

/** One Timeline field as epoch ms (number or ISO-Z text), else null. */
export function timelineMs (timelineText: unknown, field: string): number | null {
  let timeline: unknown = timelineText
  if (typeof timelineText === 'string') {
    try { timeline = JSON.parse(timelineText) } catch { return null }
  }
  if (timeline === null || typeof timeline !== 'object' || Array.isArray(timeline)) return null
  const raw = (timeline as Record<string, unknown>)[field]
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : null
  if (typeof raw === 'string' && ISO_Z.test(raw)) {
    const ms = Date.parse(raw)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}
