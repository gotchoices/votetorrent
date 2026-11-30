/**
 * certification.ts — an authority certifies an election's outcome (election.md "Certification"),
 * shared by the Authority app's Election details and the vt CLI's `certify-election`.
 *
 * Refusals come back before any signer is created (no fingerprint prompt): certification has not
 * started yet, the outcome or statement is invalid, or the engine cannot certify. The engine's own
 * refusals (no published tally, already certified, a certification pending co-signers) come back
 * typed. Nothing here logs.
 */
import type { CertificationOutcome, ElectionCertificationView, IElectionEngine } from '@votetorrent/vote-core'
import type { SignCallback } from '../platform/signer.js'

export const CERTIFICATION_STATEMENT_MAX = 2000

export type CertifyRefusalCode =
  | 'not-supported'
  | 'before-certification'
  | 'invalid-outcome'
  | 'statement-too-long'
  | 'no-tally'
  | 'already-certified'
  | 'certification-pending'

export type CertifyResult =
  | { ok: true, certification: ElectionCertificationView }
  | { ok: false, refusal: CertifyRefusalCode }

const ENGINE_CODES: readonly CertifyRefusalCode[] = ['no-tally', 'already-certified', 'certification-pending', 'invalid-outcome', 'statement-too-long']

export interface CertifyElectionParams {
  electionEngine: Pick<IElectionEngine, 'certify'>
  authorityId: string
  outcome: CertificationOutcome
  statement: string
  /** The election's Certification Starts instant (its timeline); certification opens then. */
  certificationStartsMs: number | undefined
  now: number
  createSigner: () => Promise<SignCallback>
}

/** Whether certification is open at `now` (true when the timeline has no certification instant). */
export function certificationOpen (certificationStartsMs: number | undefined, now: number): boolean {
  return certificationStartsMs === undefined || !Number.isFinite(certificationStartsMs) || now >= certificationStartsMs
}

export async function certifyElection (p: CertifyElectionParams): Promise<CertifyResult> {
  if (typeof p.electionEngine.certify !== 'function') return { ok: false, refusal: 'not-supported' }
  if (p.outcome !== 'positive' && p.outcome !== 'negative') return { ok: false, refusal: 'invalid-outcome' }
  if (p.statement.trim().length > CERTIFICATION_STATEMENT_MAX) return { ok: false, refusal: 'statement-too-long' }
  if (!certificationOpen(p.certificationStartsMs, p.now)) return { ok: false, refusal: 'before-certification' }
  const sign = await p.createSigner()
  try {
    const certification = await p.electionEngine.certify({ authorityId: p.authorityId, outcome: p.outcome, statement: p.statement }, sign)
    return { ok: true, certification }
  } catch (err) {
    const code = (err as { name?: unknown, code?: unknown } | null)
    if (code?.name === 'CertificationError' && ENGINE_CODES.includes(code.code as CertifyRefusalCode)) {
      return { ok: false, refusal: code.code as CertifyRefusalCode }
    }
    throw err
  }
}

/** This authority's certification of the election, if any (certified or pending). */
export function certificationOf (certifications: readonly ElectionCertificationView[], authorityId: string): ElectionCertificationView | undefined {
  return certifications.find((c) => c.authorityId === authorityId)
}
