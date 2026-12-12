/**
 * serving-phone-pass.ts — schema version 5: the pass a phone that serves an authority runs on its
 * own (doc/design/automatic-device-approvals.md, all recommended choices).
 *
 * One pass:
 *  1. imports the authority's staged device-change requests and attestation answers (each signed by
 *     the voter's device: no officer signature);
 *  2. runs the automatic re-association pass with the phone's peer signer, which also signs the
 *     'c' and 'a' notices the voter's phone reads.
 * It runs nothing else: first-device association, registration decisions and every manual route
 * stay with officers. The schema refuses the phone anywhere else, and refuses it outright under a
 * manual intake policy or a 'vrg' threshold above 1; the pass then simply changes nothing.
 *
 * Never logs: request ids, keys and registrant data are not log material.
 */
import type { ReassociationIntake, ReassociationOpener, ReassociationProcessingSummary, Signature } from '@votetorrent/vote-core'
import type {
  IKeyVault,
  P2pStagedAssociationRequest,
  P2pStagedAttestation,
  StagingDecisionSigner,
  StagingOpener,
} from '@votetorrent/vote-engine/rn'
import type { PeerStagingTransports } from './peer-staging-transports.js'
import { runAssociationSync, type TransportSyncReport } from './sync-report.js'

export interface ServingPhonePassDeps {
  getEngine: <T>(engineName: string) => Promise<T>
  createTransports: (deps: { opener: StagingOpener; decisionSigner: StagingDecisionSigner }) => PeerStagingTransports
  resolveVault: () => IKeyVault
  /** The phone's peer signer (vote-engine createPeerSigner); it signs only this route. */
  peerSign: (digest: Uint8Array) => Promise<Signature>
}

interface PassIntakeEngine {
  createOpener(vault: IKeyVault): StagingOpener
}

interface PassAssociationEngine {
  getAssociationRequest(requestId: string): Promise<{ status: string } | undefined>
  submitAssociationRequest(init: unknown, requesterKey: string, signatureOrCallback: Signature): Promise<string>
  submitAssociationAttestation(answer: unknown, requesterKey: string, signatureOrCallback: Signature): Promise<void>
  processPendingReassociations(
    authorityId: string,
    signatureOrCallback: (digest: Uint8Array) => Promise<Signature>,
    intake: ReassociationIntake,
    opener: ReassociationOpener,
  ): Promise<ReassociationProcessingSummary>
}

export interface ServingPhonePassResult extends TransportSyncReport {
  /** The automatic pass's own counts (absent when the pass itself failed). */
  summary?: ReassociationProcessingSummary
}

export async function runServingPhonePass(authorityId: string, deps: ServingPhonePassDeps): Promise<ServingPhonePassResult> {
  if (typeof authorityId !== 'string' || authorityId.length === 0) throw new Error('serving-phone pass requires an authority')
  const intake = await deps.getEngine<PassIntakeEngine>('intake')
  const opener = intake.createOpener(deps.resolveVault())
  const { association } = deps.createTransports({ opener, decisionSigner: { authorityId, sign: deps.peerSign } })
  const engine = await deps.getEngine<PassAssociationEngine>('association')
  let summary: ReassociationProcessingSummary | undefined
  let report: TransportSyncReport
  try {
  report = await runAssociationSync<P2pStagedAssociationRequest, P2pStagedAttestation>({
    readStagedRequests: async () => (await association.readStagedRequestsReport()).delivered.filter((doc) => doc.init.authorityId === authorityId),
    readStagedAttestations: async () => (await association.readStagedAttestationsReport()).delivered,
    requestIdOf: (doc) => doc.requestId,
    attestationIdOf: (doc) => doc.requestId,
    submitRequest: (doc) => engine.submitAssociationRequest(doc.init, doc.requesterKey, doc.signature),
    submitAttestation: (doc) => engine.submitAssociationAttestation(doc.answer, doc.requesterKey, doc.signature),
    alreadyImportedRequest: async (doc) => (await engine.getAssociationRequest(doc.requestId)) !== undefined,
    alreadyImportedAttestation: async (doc) => {
      const row = await engine.getAssociationRequest(doc.requestId)
      return row === undefined || row.status !== 'c'
    },
    processPending: async () => {
      summary = await engine.processPendingReassociations(authorityId, deps.peerSign, association, opener as unknown as ReassociationOpener)
    },
  })
  } finally {
    // Every pass opens its own transports; close them, as the officer peer sync does, so a phone that
    // runs this every few minutes never holds one session per pass.
    try {
      await (association as { close?: () => unknown }).close?.()
    } catch {
      // best effort: never logs
    }
  }
  return { ...report, ...(summary ? { summary } : {}) }
}
