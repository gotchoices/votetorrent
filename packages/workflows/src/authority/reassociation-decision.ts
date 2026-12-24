/**
 * reassociation-decision.ts: an officer's decision on a pending re-association request, moved from
 * `apps/VoteTorrentAuthority/src/screens/registration/AssociationRequestApprovalScreen.tsx` (`decide`,
 * `approvable`), so the screen and the vt CLI make the same engine calls on the same session.
 *
 * Approve is offered only on evidence the officer can stand behind (`code-matched` or `identity`) and
 * needs the resolved registrant. Above a 'vrg' threshold of 1 the decision is recorded and the outcome is
 * `awaiting-co-signers`; the co-signers complete it through their `association` signature tasks.
 */
import type { IReassociationEngine, ReassociationReview } from '@votetorrent/vote-core'
import type { SignCallback } from '../platform/signer.js'
import { classifyReassociationEvidence, type PeerReviewSession } from './continuity-review.js'

/** Approve is offered only on code-matched or identity evidence. */
export function isReassociationApprovable(review: ReassociationReview): boolean {
  const view = classifyReassociationEvidence(review)
  return view === 'code-matched' || view === 'identity'
}

export interface DecideReassociationParams {
  engine: Pick<IReassociationEngine, 'approveReassociation' | 'rejectReassociation'>
  session: Pick<PeerReviewSession, 'association' | 'opener'>
  requestId: string
  kind: 'approve' | 'reject'
  /** The review's resolved registrant; required to approve. */
  registrantId: string | undefined
  sign: SignCallback
}

/** Approve (as the resolved registrant) or reject. Returns the engine's outcome string, if any. */
export async function decideReassociation(p: DecideReassociationParams): Promise<string | undefined> {
  if (p.kind === 'approve') {
    if (!p.registrantId) throw Object.assign(new Error('no registrant resolved'), { code: 'registrant-unresolved' })
    const result = await p.engine.approveReassociation(p.requestId, { registrantId: p.registrantId }, p.sign, p.session.association, p.session.opener)
    return (result as { outcome?: string } | undefined)?.outcome
  }
  const result = await p.engine.rejectReassociation(p.requestId, p.sign, p.session.association)
  return (result as { outcome?: string } | undefined)?.outcome
}
