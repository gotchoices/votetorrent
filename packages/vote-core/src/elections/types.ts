import type { Proposal } from '../common'
import type { Signature } from '../common/signature'
import type { ElectionCoreInit, ElectionInit, ElectionSummary } from '../election/models'
import type { IElectionEngine } from '../election/types'
import type { IBuilder } from '../common/builder.js'

export interface IElectionsEngine {
  adjustElection(election: ElectionInit): Promise<void>
  // DEBT-02: revisionSigningNonce added to options (was missing — screen used `as unknown as`)
  createElection(
    election: ElectionInit,
    options?: { signingNonce?: string; revisionSigningNonce?: string }
  ): Promise<void>
  getElectionHistory(): Promise<ElectionSummary[]>
  getElections(): Promise<ElectionSummary[]>
  getProposedElections(): Promise<Array<Proposal<ElectionInit>>>
  openElection(electionId: string): Promise<IElectionEngine>
  buildCreateElection(): IElectionsCreateElectionBuilder
  buildAdjustElection(): IElectionsAdjustElectionBuilder

  // DEBT-02: promote signing seam methods from concrete class onto interface
  seedElectionSigning(
    electionFields: Pick<ElectionCoreInit, 'id' | 'authorityId' | 'title' | 'date' | 'revisionDeadline' | 'ballotDeadline' | 'type'>,
    sign: (digest: Uint8Array) => Promise<Signature>
  ): Promise<string>

  seedElectionRevisionSigning(
    electionId: string,
    authorityId: string,
    revision: {
      revision: number
      revisionTimestamp: number
      tags: string[]
      instructions: string
      timeline: Record<string, number>
      keyholderThreshold: number
    },
    tid: number,
    sign: (digest: Uint8Array) => Promise<Signature>
  ): Promise<string>

  // 999.1 D-15 fix: expose the pending/peeked 'elections' Tid (the value
  // `seedElectionSigning` already peeked and `createElection` will consume as T)
  // so callers can compute `T + 1` for `seedElectionRevisionSigning` WITHOUT
  // needing direct access to the concrete engine's `Database` handle (the
  // interface boundary never leaked `db` to app-layer callers). Idempotent:
  // returns the SAME pending value seedElectionSigning already reserved/peeked
  // for this engine's context (see tid-allocator.ts `reserveOrPeekElectionTidPair`
  // caching), it does not allocate a new one.
  peekNextTid(): Promise<number>

  /**
   * Batched signing: the two digests an election create signs (the Election row at the next
   * election tid, Revision 0 at `revTid`), so the caller can sign both with ONE prompt and pass
   * that signer to both seeds. Reads only. Optional so mocks need not implement it.
   */
  getCreateElectionDigests?(
    electionFields: Pick<ElectionCoreInit, 'id' | 'authorityId' | 'title' | 'date' | 'revisionDeadline' | 'ballotDeadline' | 'type'>,
    revision: { revisionTimestamp: number; tags: string[]; instructions: string; timeline: Record<string, number>; keyholderThreshold: number },
    revTid: number,
  ): Promise<Uint8Array[]>
}

export interface IElectionsCreateElectionBuilder extends IBuilder<ElectionInit, void> {
  fromPayload(payload: ElectionInit): this
}

export interface IElectionsAdjustElectionBuilder extends IBuilder<ElectionInit, void> {
  fromPayload(payload: ElectionInit): this
}
