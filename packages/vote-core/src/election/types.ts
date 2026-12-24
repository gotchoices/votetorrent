import type { Signature } from '../common/signature.js'
import type {
  Ballot,
  BallotDetails,
  BallotSummary,
  CertifyElectionInput,
  ElectionCertificationView,
  ElectionDetails,
  ElectionRevisionInit,
  KeyholderInvite
} from './models.js'
import type { IBuilder } from '../common/builder.js'

export interface IElectionEngine {
  getBallotDetails(id: string): Promise<BallotDetails>
  getBallots(): Promise<BallotSummary[]>
  getElectionDetails(): Promise<ElectionDetails>
  /** Schema version 3: every authority's certification of this election, and pending proposals. */
  getCertifications?(): Promise<ElectionCertificationView[]>
  /**
   * Schema version 3: certify this election's latest tally for `input.authorityId`, signed under
   * 'mel' (one prompt). Takes effect at once at a 'mel' threshold of 1; above it, the other 'mel'
   * holders get a 'certification' signature task and it takes effect at the threshold.
   */
  certify?(input: CertifyElectionInput, sign: (digest: Uint8Array) => Promise<Signature>): Promise<ElectionCertificationView>
  /**
   * second-keyholder-invite-unique fix: INSERTs a signed `InviteSlot`
   * (Type='k') mirroring `AuthorityEngine.saveAuthorityInvite`/
   * `saveOfficerInvite` — it no longer writes the `Keyholder` table directly
   * at send-time (that row is minted at ACCEPT time, see
   * `InvitationEngine.respondToInvite`). `signatureOrCallback` mirrors
   * `AuthorityEngine.saveInviteWithSigning`: either a completed `Signature`
   * (test fixtures) or a device-signer callback receiving the
   * engine-computed digest bytes (the caller's private key never crosses
   * into the engine).
   */
  inviteKeyholder(
    keyholder: KeyholderInvite,
    electionId: string,
    signatureOrCallback: Signature | ((digest: Uint8Array) => Promise<Signature>)
  ): Promise<void>
  proposeBallot(ballot: Ballot): Promise<void>
  proposeRevision(revision: ElectionRevisionInit): Promise<void>
  revokeKeyholder(
    keyholder: KeyholderInvite,
    electionId: string
  ): Promise<void>
  /**
   * D-03/D-08: Creates the ballot SignatureTask (+ BallotSignatureTaskExtension + unsigned
   * AdminSigning) so officers can sign the proposed ballot.
   *
   * `sign` is OPTIONAL and is invoked ONLY when the authority's `ceb` threshold is above 1 — to
   * record the submitting officer's own signature at submit time (D-08), before any sibling Task
   * is created. At threshold 1 the callback is never invoked, matching the pre-62-11 behavior
   * byte-for-byte (no signature collected at submit, self-confirm via D-06).
   */
  submitBallotForConfirmation(ballotId: string, sign?: (digest: Uint8Array) => Promise<Signature>): Promise<void>
  /** D-05: Deletes the pending Task + BallotSignatureTaskExtension, unlocking the proposed ballot for editing. */
  withdrawBallotConfirmation(ballotId: string): Promise<void>
  /**
   * D-05 / D-09: Returns the edit-lock state (locked = pending Task exists) and confirmation state
   * (confirmed = finalized Ballot exists). `canWithdraw` = an unreached open session whose
   * AdminSigning.UserId is the caller (the same rule withdrawBallotConfirmation enforces).
   * `ownTaskOpen` = an open ballot Task for this ballot whose UserId is the caller.
   */
  getBallotConfirmationState(ballotId: string): Promise<{ locked: boolean; confirmed: boolean; canWithdraw: boolean; ownTaskOpen: boolean }>
  buildProposeBallot(): IElectionProposeBallotBuilder
  buildProposeRevision(): IElectionProposeRevisionBuilder
  buildInviteKeyholder(): IElectionInviteKeyholderBuilder
  buildRevokeKeyholder(): IElectionRevokeKeyholderBuilder
}

export interface IElectionProposeBallotBuilder extends IBuilder<Ballot, void> {
  fromPayload(payload: Ballot): this
}

export interface IElectionProposeRevisionBuilder extends IBuilder<ElectionRevisionInit, void> {
  fromPayload(payload: ElectionRevisionInit): this
}

export interface IElectionInviteKeyholderBuilder extends IBuilder<{ keyholder: KeyholderInvite; electionId: string; signatureOrCallback: Signature | ((digest: Uint8Array) => Promise<Signature>) }, void> {
  fromPayload(payload: { keyholder: KeyholderInvite; electionId: string; signatureOrCallback: Signature | ((digest: Uint8Array) => Promise<Signature>) }): this
}

export interface IElectionRevokeKeyholderBuilder extends IBuilder<{ keyholder: KeyholderInvite; electionId: string }, void> {
  fromPayload(payload: { keyholder: KeyholderInvite; electionId: string }): this
}
