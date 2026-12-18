/**
 * certification.ts — an authority's certification of an election's outcome (election.md
 * "Certification": "a positive or negative certification record is generated and signed by the
 * administrator(s)"). Schema version 3: ElectionCertificationProposal / ElectionCertification.
 *
 * A certification names the tally it certifies: the election's latest ElectionTally (its revision
 * and TallyRoot). The officer who certifies signs it under 'mel'. At a 'mel' threshold of 1 the
 * certification takes effect at once. Above it, the officer's signature is a proposal: every other
 * current 'mel' holder gets a 'certification' signature Task, and the certification takes effect
 * when a co-signer's signature reaches the threshold (`applyReachedCertificationProposal`, called
 * from SignatureTasksEngine.completeSignature). Both rows bind the same digest, so co-signers sign
 * exactly what takes effect. One certification per authority per election, never changed.
 *
 * Never logs: user ids, nonces and statements are not log material.
 */
import type { Database, SqlValue } from '@quereus/quereus'
import type { CertificationOutcome, ElectionCertificationView, Scope, Signature } from '@votetorrent/vote-core'

export type { CertificationOutcome, ElectionCertificationView }
import type { EngineContext } from '../types.js'
import { allocateTid } from '../database/tid-allocator.js'
import { drainDeferredChecks } from '../database/drain-deferred-checks.js'
import { seedSignedMutation } from '../signing/signed-mutation.js'
import { fanOutSignatureTasks } from '../signing/fan-out.js'
import { readAuthorityThreshold } from '../signing/threshold.js'
import { electionNow } from '../clock/election-clock.js'

export type CertificationErrorCode =
  | 'no-tally'
  | 'already-certified'
  | 'certification-pending'
  | 'invalid-outcome'
  | 'statement-too-long'
  | 'not-signed-in'

export class CertificationError extends Error {
  readonly code: CertificationErrorCode
  constructor (code: CertificationErrorCode, message?: string) {
    super(message ?? `certification: ${code}`)
    this.name = 'CertificationError'
    this.code = code
  }
}

export const CERTIFICATION_STATEMENT_MAX = 2000

const DIGEST_EXPR =
  "select Digest(:tid, 'ElectionCertification', :electionId, :authorityId, :electionRevision, :tallyRoot, :outcome, :statement, :certifiedAt) as d"

const OUTCOME_CODE: Record<CertificationOutcome, 'p' | 'n'> = { positive: 'p', negative: 'n' }

function outcomeOf (code: unknown): CertificationOutcome {
  return code === 'n' ? 'negative' : 'positive'
}

async function rows (db: Database, sql: string, params: Record<string, SqlValue> = {}): Promise<Array<Record<string, SqlValue>>> {
  const out: Array<Record<string, SqlValue>> = []
  for await (const row of db.eval(sql, params)) out.push(row as Record<string, SqlValue>)
  return out
}

/** The election's latest tally (greatest revision), or undefined before one is published. */
export async function readLatestTally (db: Database, electionId: string): Promise<{ electionRevision: number, tallyRoot: string } | undefined> {
  const found = await rows(
    db,
    'select ElectionRevision, TallyRoot from ElectionTally where ElectionId = :electionId order by ElectionRevision desc limit 1',
    { electionId }
  )
  const row = found[0]
  return row ? { electionRevision: Number(row.ElectionRevision), tallyRoot: String(row.TallyRoot) } : undefined
}

/** Every authority's certification of the election, and every pending proposal not yet in effect. */
export async function readCertifications (db: Database, electionId: string): Promise<ElectionCertificationView[]> {
  const effective = await rows(
    db,
    `select ElectionId, AuthorityId, ElectionRevision, TallyRoot, Outcome, Statement, CertifiedAt
       from ElectionCertification where ElectionId = :electionId order by AuthorityId`,
    { electionId }
  )
  const out: ElectionCertificationView[] = effective.map((r) => ({
    electionId: String(r.ElectionId),
    authorityId: String(r.AuthorityId),
    electionRevision: Number(r.ElectionRevision),
    tallyRoot: String(r.TallyRoot),
    outcome: outcomeOf(r.Outcome),
    statement: String(r.Statement ?? ''),
    certifiedAt: String(r.CertifiedAt),
    status: 'certified'
  }))
  const certified = new Set(out.map((c) => c.authorityId))
  const proposals = await rows(
    db,
    `select SigningNonce, ElectionId, AuthorityId, ElectionRevision, TallyRoot, Outcome, Statement, CertifiedAt
       from ElectionCertificationProposal where ElectionId = :electionId order by CertifiedAt`,
    { electionId }
  )
  for (const r of proposals) {
    const authorityId = String(r.AuthorityId)
    if (certified.has(authorityId)) continue
    out.push({
      electionId: String(r.ElectionId),
      authorityId,
      electionRevision: Number(r.ElectionRevision),
      tallyRoot: String(r.TallyRoot),
      outcome: outcomeOf(r.Outcome),
      statement: String(r.Statement ?? ''),
      certifiedAt: String(r.CertifiedAt),
      status: 'pending',
      signingNonce: String(r.SigningNonce)
    })
  }
  return out
}

export interface CertifyInput {
  electionId: string
  authorityId: string
  outcome: CertificationOutcome
  statement: string
}

/**
 * Certify the election's latest tally for `authorityId`, signed under 'mel'. Refuses before any
 * signature when there is no tally, the authority already certified, or a proposal is pending.
 */
export async function certifyElection (
  ctx: EngineContext,
  input: CertifyInput,
  sign: (digest: Uint8Array) => Promise<Signature>
): Promise<ElectionCertificationView> {
  const userId = ctx.user?.id
  if (!userId) throw new CertificationError('not-signed-in')
  if (input.outcome !== 'positive' && input.outcome !== 'negative') throw new CertificationError('invalid-outcome')
  const statement = (input.statement ?? '').trim()
  if (statement.length > CERTIFICATION_STATEMENT_MAX) throw new CertificationError('statement-too-long')

  const tally = await readLatestTally(ctx.db, input.electionId)
  if (!tally) throw new CertificationError('no-tally')
  const existing = (await readCertifications(ctx.db, input.electionId)).find((c) => c.authorityId === input.authorityId)
  if (existing?.status === 'certified') throw new CertificationError('already-certified')
  if (existing?.status === 'pending') throw new CertificationError('certification-pending')

  const threshold = await readAuthorityThreshold(ctx.db, input.authorityId, 'mel' as Scope)
  const certifiedAt = new Date(electionNow()).toISOString()
  const tid = await allocateTid(ctx.db, 'certification')
  const values = {
    electionId: input.electionId,
    authorityId: input.authorityId,
    electionRevision: tally.electionRevision,
    tallyRoot: tally.tallyRoot,
    outcome: OUTCOME_CODE[input.outcome],
    statement,
    certifiedAt
  }
  const digestParams = { tid, ...values }

  if (threshold <= 1) {
    const nonce = await seedSignedMutation(ctx, input.authorityId, 'mel' as Scope, tid, DIGEST_EXPR, digestParams, sign)
    await ctx.db.exec(
      `insert into ElectionCertification (ElectionId, AuthorityId, ElectionRevision, TallyRoot, Outcome, Statement, CertifiedAt)
       with context SigningNonce = :signingNonce, Tid = ${tid}
       values (:electionId, :authorityId, :electionRevision, :tallyRoot, :outcome, :statement, :certifiedAt)`,
      { ...values, signingNonce: nonce }
    )
  } else {
    await ctx.db.exec('BEGIN')
    try {
      const nonce = await seedSignedMutation(ctx, input.authorityId, 'mel' as Scope, tid, DIGEST_EXPR, digestParams, sign, { ownsTransaction: false })
      await ctx.db.exec(
        `insert into ElectionCertificationProposal
           (SigningNonce, SigningTid, ElectionId, AuthorityId, ElectionRevision, TallyRoot, Outcome, Statement, CertifiedAt)
         values (:signingNonce, :signingTid, :electionId, :authorityId, :electionRevision, :tallyRoot, :outcome, :statement, :certifiedAt)`,
        { ...values, signingNonce: nonce, signingTid: tid }
      )
      await drainDeferredChecks(ctx.db)
      await fanOutSignatureTasks(ctx, {
        authorityId: input.authorityId,
        scope: 'mel' as Scope,
        nonce,
        initiatorUserId: userId,
        signatureType: 'certification',
        taskTid: tid,
        // The proposal row IS the extension (Task.ExtensionExists joins it by SigningNonce).
        insertExtension: async () => {}
      }, { ownsTransaction: false })
      await ctx.db.exec('COMMIT')
    } catch (err) {
      try {
        await ctx.db.exec('ROLLBACK')
      } catch {
        // the original error is what the caller needs
      }
      throw err
    }
  }

  const after = (await readCertifications(ctx.db, input.electionId)).find((c) => c.authorityId === input.authorityId)
  if (!after) throw new Error('certifyElection: the certification was not readable after writing it')
  return after
}

/** The proposal behind a certification signing session, if any. */
export async function readCertificationProposalByNonce (db: Database, signingNonce: string): Promise<ElectionCertificationView | undefined> {
  const found = await rows(
    db,
    `select SigningNonce, ElectionId, AuthorityId, ElectionRevision, TallyRoot, Outcome, Statement, CertifiedAt
       from ElectionCertificationProposal where SigningNonce = :signingNonce limit 1`,
    { signingNonce }
  )
  const r = found[0]
  if (!r) return undefined
  return {
    electionId: String(r.ElectionId),
    authorityId: String(r.AuthorityId),
    electionRevision: Number(r.ElectionRevision),
    tallyRoot: String(r.TallyRoot),
    outcome: outcomeOf(r.Outcome),
    statement: String(r.Statement ?? ''),
    certifiedAt: String(r.CertifiedAt),
    status: 'pending',
    signingNonce: String(r.SigningNonce)
  }
}

/**
 * Inserts the effective certification for the proposal behind `signingNonce` once its session has
 * reached the threshold. Idempotent, like applyReachedIntakePolicyProposal.
 */
export async function applyReachedCertificationProposal (
  db: Database,
  signingNonce: string
): Promise<'applied' | 'already-applied' | 'not-reached' | 'no-proposal'> {
  const found = await rows(
    db,
    `select SigningTid, ElectionId, AuthorityId, ElectionRevision, TallyRoot, Outcome, Statement, CertifiedAt
       from ElectionCertificationProposal where SigningNonce = :signingNonce limit 1`,
    { signingNonce }
  )
  const row = found[0]
  if (!row) return 'no-proposal'
  const key = { electionId: row.ElectionId as SqlValue, authorityId: row.AuthorityId as SqlValue }
  const present = async () =>
    (await rows(db, 'select 1 as x from ElectionCertification where ElectionId = :electionId and AuthorityId = :authorityId', key)).length > 0
  if (await present()) return 'already-applied'
  if ((await rows(db, 'select 1 as x from AdminSignature where SigningNonce = :signingNonce', { signingNonce })).length === 0) return 'not-reached'
  const tid = Number(row.SigningTid)
  if (!Number.isSafeInteger(tid)) throw new Error('applyReachedCertificationProposal: the proposal carries no usable SigningTid')
  try {
    await db.exec(
      `insert into ElectionCertification (ElectionId, AuthorityId, ElectionRevision, TallyRoot, Outcome, Statement, CertifiedAt)
       with context SigningNonce = :signingNonce, Tid = ${tid}
       values (:electionId, :authorityId, :electionRevision, :tallyRoot, :outcome, :statement, :certifiedAt)`,
      {
        signingNonce,
        electionId: row.ElectionId as SqlValue,
        authorityId: row.AuthorityId as SqlValue,
        electionRevision: row.ElectionRevision as SqlValue,
        tallyRoot: row.TallyRoot as SqlValue,
        outcome: row.Outcome as SqlValue,
        statement: row.Statement as SqlValue,
        certifiedAt: row.CertifiedAt as SqlValue
      }
    )
  } catch (err) {
    if (await present()) return 'already-applied'
    throw err
  }
  return 'applied'
}
