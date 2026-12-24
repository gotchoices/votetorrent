import type {
  Signature,
  ReassociationIntake,
  ReassociationOpener,
  ReassociationProcessingSummary,
  RegistrationDecisionPublication,
  RegistrationDecisionPublishPort,
  RegistrationDecisionPublishResult,
  RegistrationDuplicateClosureRepairReport,
} from '@votetorrent/vote-core'
import type {
  IKeyVault,
  P2pAssociationTransport,
  P2pStagedAssociationRequest,
  P2pStagedAttestation,
  P2pStagedRequest,
  StagingDecisionSigner,
  StagingOpener,
  StagingReadReport,
  StagingUnreadableRow,
} from '@votetorrent/vote-engine/rn'
import { runAssociationSync, type PeerSyncCounts, type SyncBindingContext, type TransportSyncReport } from './sync-report.js'
import type { PeerStagingTransports } from './peer-staging-transports.js'
import { withBackgroundWork } from '../common/background-work.js'
import { beginReads, newStreams, readInto, settle, type IntakeStreams } from './incremental-intake.js'

/**
 * attach-peer-sync-binding.ts — Phase 62 Plan 21 (D-28/D-31/D-32), extended by Phase 62 Plan 25
 * (D-28/D-44/D-46 — the 62-19/62-18/62-01 orchestrator assignments).
 *
 * Moved from `apps/VoteTorrentAuthority/src/screens/registration/attach-peer-sync-binding.ts` by
 * 67-09; that path is now a binding that supplies the app's vault and registers the handle in the
 * app's screen registry (the attach function and the registry stay in the app).
 *
 * The 'peer' sync binding: `syncNow` intakes this authority's staged registration and
 * association requests from the strand, publishes officer-signed registration decisions for
 * locally-decided peer requests through 62-19's closure-aware drain, drives first-association
 * processing AND 62-18's automatic re-association pass with the P2P transport AS the intake, both
 * legs. `readCounts` derives pending/synced/failed from the transport's own reports, signing
 * nothing.
 *
 * Automatic intake: `intakeOnly` runs only the intake half of a sync (registration requests, and
 * association requests and attestations) and never signs; the app runs it when a voter's staged row
 * arrives, so requests reach the inbox without a tap. `readSigningWork` lists what a full sync would
 * sign for (ids only), so the inbox can offer, or start, the one officer sync that signs it. Both
 * open their transports with a signer that throws.
 *
 * Already imported: when two officers' phones import the same staged row, the second insert fails.
 * A failed import whose row is present right after is skipped, not counted as failed.
 *
 * D-28: the app attaches this binding UNCONDITIONALLY from `AppProvider.tsx` — no dev-only
 * build gate, no configuration. P2P is the default intake path. As of 62-25, association has NO
 * REST or filesystem app binding at all (the dev-only association REST harness is deleted) — this
 * file's `processPending` step is the ONLY place association requests, first or re-association,
 * are ever processed by the Authority app.
 *
 * D-32: the transports come from the caller's `createTransports` (the factory's
 * `createPeerStagingTransports`, bound to `strandId = currentNetworkHash`); this file never opens a
 * strand itself.
 *
 * D-23: the peer leg is code-complete and unverified on devices (proof debt against P2P-11).
 *
 * D-44 (62-19 assignment): every registration decision this file publishes goes through
 * `RegistrationEngine.listUnpublishedRegistrationDecisions` -> `publishRegistrationDecision`
 * (automatic closure) plus one `completeDuplicateClosures` resume per sync — never the
 * registration transport's `publishDecision` directly. `createRegistrationDecisionPublisher` is
 * the ONE wrapper shape through which a decision may reach the strand (see that function's own
 * doc comment). The drain covers every decided request of this authority, including a request
 * intaken over the REST bridge (62-25's `attach-sync-bindings.ts`) — a decision row carries no
 * staging-row dependency (62-01), and the strand is the authoritative decision record regardless
 * of which transport intook the original request.
 *
 * D-46 (62-18 assignment): after `processPendingAssociationRequests`, this file ALWAYS also calls
 * `AssociationEngine.processPendingReassociations`, so an authority's configured automatic
 * re-association mode actually takes effect. Without this call every re-association would wait
 * for manual officer review regardless of the authority's saved `reassociationMode` — a fail-safe
 * default, but not what D-46 configures when an authority opts into automatic mode.
 *
 * Count semantics (D-31, planner discretion): `pending`/`synced` are derived from the transport's
 * own delivered reports against this authority's local read model — pending = delivered and not
 * yet locally present, synced = delivered and locally present. `failed` = the set of unreadable
 * row ids (excluding `'not-a-recipient'` — those rows are sealed to OTHER officers/authorities
 * sharing the strand, never a failure of this device) unioned with the ids this device's last run
 * itself failed to submit/publish.
 *
 * This file imports no filesystem or REST transport module, and contains no dev-only build gate.
 * `createSigner` is a REQUIRED injected dependency — this file never imports the injected signer
 * factory module directly, so it is not a new rollout invoker (see `officer-intake-key.ts`'s
 * identical discipline). `resolveVault` is required too (67-09): there is no default vault of any
 * kind here; the app binding supplies the native-wrapped vault and the CLI supplies its own.
 */

export interface PeerSyncBindingDeps {
  getEngine: <T>(engineName: string) => Promise<T>
  createTransports: (deps: { opener: StagingOpener; decisionSigner: StagingDecisionSigner }) => PeerStagingTransports
  /** REQUIRED — resolved once per `syncNow` and once per `readCounts`, never cached here. */
  resolveVault: () => IKeyVault
  createSigner: () => Promise<(digest: Uint8Array) => Promise<Signature>>
}

/** The handle `createPeerSyncBinding` returns; structurally assignable to the app's `SyncBindingHandle`. */
export interface PeerSyncBindingHandle {
  id: 'peer'
  syncNow(context?: SyncBindingContext): Promise<TransportSyncReport>
  readCounts(context: SyncBindingContext): Promise<PeerSyncCounts>
  /** The automatic intake: brings staged requests into the inbox and never signs. */
  intakeOnly(context: SyncBindingContext): Promise<TransportSyncReport>
  /** What a peer sync would sign for right now, as ids; never signs. */
  readSigningWork(context: SyncBindingContext): Promise<PeerSigningWork>
}

/** Work waiting for the officer's signature (`readSigningWork`). Ids only, never a payload value. */
export interface PeerSigningWork {
  /** Pending association requests, and challenged ones whose attestation has arrived. */
  associationRequestIds: string[]
  /** Decided registration requests whose decision is not on the strand yet. */
  unpublishedDecisionIds: string[]
}

/** The minimal local structural type this file needs from `IntakeEngine`. */
interface PeerIntakeEngine {
  createOpener(vault: IKeyVault): StagingOpener
}

/** The minimal local structural type this file needs from `RegistrationEngine`. Widened by 62-25
 * (D-44, the 62-19 assignment) with the closure-aware decision-publish drain. */
interface PeerRegistrationEngine {
  getRegistrationRequest(
    requestId: string,
  ): Promise<{ status: string; decidedAt?: string; rejectionReason?: string } | undefined>
  submitRegistrationRequest(init: unknown, requesterKey: string, signatureOrCallback: Signature): Promise<string>
  listUnpublishedRegistrationDecisions(authorityId: string): Promise<string[]>
  publishRegistrationDecision(
    publisher: RegistrationDecisionPublishPort,
    requestId: string,
  ): Promise<RegistrationDecisionPublishResult>
  completeDuplicateClosures(publisher: RegistrationDecisionPublishPort): Promise<RegistrationDuplicateClosureRepairReport>
}

/** The minimal local structural type this file needs from `AssociationEngine`. Widened by 62-25
 * (D-46, the 62-18 assignment) with the automatic re-association driver. */
interface PeerAssociationEngine {
  getAssociationRequest(requestId: string): Promise<{ status: string } | undefined>
  /** `route` is absent for a peer-route row (Route is null); 'rest' | 'filesystem' rows belong to a bridge pass. */
  listAssociationRequests(
    authorityId: string,
    status?: 'p' | 'c' | 'a' | 'r',
  ): Promise<Array<{ requestId: string; route?: string }>>
  submitAssociationRequest(init: unknown, requesterKey: string, signatureOrCallback: Signature): Promise<string>
  submitAssociationAttestation(answer: unknown, requesterKey: string, signatureOrCallback: Signature): Promise<void>
  processPendingAssociationRequests(
    authorityId: string,
    signatureOrCallback: Signature | ((digest: Uint8Array) => Promise<Signature>),
    intake: P2pAssociationTransport,
  ): Promise<{ challengesIssued: number; associated: number; rejected: number }>
  processPendingReassociations(
    authorityId: string,
    signatureOrCallback: Signature | ((digest: Uint8Array) => Promise<Signature>),
    intake: ReassociationIntake,
    opener: ReassociationOpener,
  ): Promise<ReassociationProcessingSummary>
}

/**
 * The ONLY shape through which a registration decision may reach the strand (D-44, 62-19
 * coordination) — the transport's own decision-publish method is called exactly once in this
 * file's comment-stripped source, right here. Wraps the registration transport so
 * `RegistrationEngine`'s closure-aware drain (`listUnpublishedRegistrationDecisions` /
 * `publishRegistrationDecision` / `completeDuplicateClosures`) can write through it. The publisher
 * writes into the SAME strand store the engine reads, because both come from the SAME
 * `createPeerStagingTransports` call over the established context (D-32) —
 * `RegistrationEngine.publishRegistrationDecision` probes the write back through its own store
 * and refuses `'publisher-db-mismatch'` if they ever diverge.
 */
export function createRegistrationDecisionPublisher(
  transport: { publishDecision: (decision: RegistrationDecisionPublication) => Promise<string> },
  authorityId: string,
): RegistrationDecisionPublishPort {
  return {
    authorityId,
    publishDecision: (decision) => transport.publishDecision(decision),
  }
}

/** Structural check (not `instanceof`) — `P2pStagingError` crosses from vote-engine's barrel. */
function isP2pStagingError(err: unknown, code?: string): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { name?: unknown; code?: unknown }
  if (e.name !== 'P2pStagingError') return false
  return code === undefined ? typeof e.code === 'string' : e.code === code
}

/** Memoizes the first `createSigner()` call; `sign` itself is invoked lazily, on its own first call. */
function lazySigner(
  createSigner: () => Promise<(digest: Uint8Array) => Promise<Signature>>,
): (digest: Uint8Array) => Promise<Signature> {
  let resolved: Promise<(digest: Uint8Array) => Promise<Signature>> | undefined
  return async (digest: Uint8Array): Promise<Signature> => {
    if (resolved === undefined) {
      resolved = createSigner()
    }
    const signer = await resolved
    return signer(digest)
  }
}

/** Drops `'not-a-recipient'` rows — sealed to other officers/authorities sharing the strand, not a
 * failure of this device (see the module header). */
function countableUnreadableIds<T>(report: StagingReadReport<T>): string[] {
  return report.unreadable
    .filter((row: StagingUnreadableRow) => row.reason !== 'not-a-recipient')
    .map((row) => row.requestId)
}

/** Closes each transport in its own try/catch: a transport's close() re-awaits its strand
 * promise, so a failed strand open rejects again here — that must neither skip the other close
 * nor replace the sync's own outcome (initial/G3 WR-04). Logs the error class name only. */
async function closeTransports(...transports: Array<{ close?: () => unknown }>): Promise<void> {
  for (const transport of transports) {
    try {
      await transport.close?.()
    } catch (err) {
      const name = err instanceof Error ? err.name : 'unknown'
      console.warn(`attach-peer-sync-binding: transport close failed (${name})`)
    }
  }
}

/** A signer for the passes that must never sign: calling it is a defect, so it fails loudly. */
function neverSign(pass: string): () => Promise<Signature> {
  return async (): Promise<Signature> => {
    throw new Error(`attach-peer-sync-binding: ${pass} must never sign`)
  }
}

/** True when `read` finds the row now. A failed read counts as absent. */
async function presentNow(read: () => Promise<unknown>): Promise<boolean> {
  try {
    return (await read()) !== undefined
  } catch {
    return false
  }
}

/** True when a challenged request's attestation is no longer this device's to import: the request is
 * gone or already moved past `'c'`. The same rule skips it before the import and, after a failed
 * import, tells another officer's import (a lost race) apart from a real failure. */
async function attestationSettled(assocEngine: PeerAssociationEngine, requestId: string): Promise<boolean> {
  const row = await assocEngine.getAssociationRequest(requestId)
  return row === undefined || row.status !== 'c'
}

export function createPeerSyncBinding(deps: PeerSyncBindingDeps): PeerSyncBindingHandle {
  if (typeof deps.resolveVault !== 'function') {
    throw new TypeError('attach-peer-sync-binding: resolveVault is required')
  }
  // Ids the last button sync failed (any step), and ids the last automatic intake failed. A button
  // sync redoes the intake, so it clears the second set.
  let lastRunRejected = new Set<string>()
  let lastIntakeRejected = new Set<string>()
  // Incremental intake state per authority (incremental-intake.ts): each sync reads only rows
  // staged since the last one, plus the documents still unsettled.
  type Streams = IntakeStreams<P2pStagedRequest, P2pStagedAssociationRequest, P2pStagedAttestation>
  const streamsByAuthority = new Map<string, Streams>()
  const streamsFor = (authorityId: string): Streams => {
    let streams = streamsByAuthority.get(authorityId)
    if (streams === undefined) {
      streams = newStreams()
      streamsByAuthority.set(authorityId, streams)
    }
    return streams
  }

  async function requireAuthorityId(context: SyncBindingContext | undefined): Promise<string> {
    const authorityId = context?.authorityId
    if (typeof authorityId !== 'string' || authorityId.length === 0) {
      throw new Error('peer sync requires an authority')
    }
    return authorityId
  }

  /** Opens this sync's transports. `sign` is the officer's signer, or a never-signing one. */
  async function openTransports(
    authorityId: string,
    sign: (digest: Uint8Array) => Promise<Signature>,
  ): Promise<PeerStagingTransports & { opener: StagingOpener }> {
    const intake = await deps.getEngine<PeerIntakeEngine>('intake')
    const vault = deps.resolveVault()
    const opener = intake.createOpener(vault)
    const decisionSigner: StagingDecisionSigner = { authorityId, sign }
    return { ...deps.createTransports({ opener, decisionSigner }), opener }
  }

  /**
   * (a) Registration intake: this authority's delivered requests that are not local yet. A request
   * whose insert fails but which is present right after (another officer's phone imported it first)
   * is skipped as already imported, not reported as failed. Never signs: the request carries the
   * voter's own signature.
   */
  async function importRegistrationRequests(
    regEngine: PeerRegistrationEngine,
    docs: readonly P2pStagedRequest[],
    errorItemIds: Set<string>,
    onLocal: (requestId: string) => void = () => undefined,
  ): Promise<number> {
    let imported = 0
    for (const doc of docs) {
      if (await regEngine.getRegistrationRequest(doc.requestId)) {
        onLocal(doc.requestId)
        continue
      }
      try {
        await regEngine.submitRegistrationRequest(doc.init, doc.requesterKey, doc.signature)
        imported += 1
        onLocal(doc.requestId)
      } catch {
        if (await presentNow(() => regEngine.getRegistrationRequest(doc.requestId))) {
          onLocal(doc.requestId)
        } else {
          errorItemIds.add(doc.requestId)
        }
      }
    }
    return imported
  }

  /** (a) Registration intake through the stream: new rows since the last sync, plus unsettled ones. */
  async function intakeRegistrations(
    regEngine: PeerRegistrationEngine,
    registration: PeerStagingTransports['registration'],
    streams: Streams,
    full: boolean,
    authorityId: string,
    errorItemIds: Set<string>,
  ): Promise<{ imported: number; docs: P2pStagedRequest[] }> {
    const read = await readInto(
      streams.registration,
      full,
      (since) => registration.readStagedRequestsReport(since),
      (doc) => doc.requestId,
      (doc) => doc.init.authorityId === authorityId,
    )
    for (const id of countableUnreadableIds({ delivered: [], unreadable: read.unreadable })) errorItemIds.add(id)
    const imported = await importRegistrationRequests(regEngine, read.docs, errorItemIds, (id) => settle(streams.registration, id))
    return { imported, docs: read.docs }
  }

  /**
   * (c) Association: imports delivered requests and attestations, then runs `processPending` (the
   * officer-signed drivers) when one is given. Without it nothing here signs. A failed import that
   * another officer's phone already covered is skipped as already imported, as in (a).
   */
  async function syncAssociations(
    assocEngine: PeerAssociationEngine,
    association: P2pAssociationTransport,
    authorityId: string,
    errorItemIds: Set<string>,
    processPending: (() => Promise<void>) | undefined,
    streams: Streams,
    full: boolean,
  ): Promise<{ imported: number; docs: P2pStagedAssociationRequest[] }> {
    const reqRead = await readInto(
      streams.associationRequests,
      full,
      (since) => association.readStagedRequestsReport(since),
      (doc) => doc.requestId,
      (doc) => doc.init.authorityId === authorityId,
    )
    const attRead = await readInto(
      streams.attestations,
      full,
      (since) => association.readStagedAttestationsReport(since),
      (doc) => doc.requestId,
    )
    for (const id of countableUnreadableIds({ delivered: [], unreadable: reqRead.unreadable })) errorItemIds.add(id)
    for (const id of countableUnreadableIds({ delivered: [], unreadable: attRead.unreadable })) errorItemIds.add(id)
    const docs = reqRead.docs
    const assocAttReport = { delivered: attRead.docs }

    // Ids whose failed import another officer covered; dropped from the errors below.
    const alreadyImported = new Set<string>()
    const result = await runAssociationSync<P2pStagedAssociationRequest, P2pStagedAttestation>({
      readStagedRequests: async () => docs,
      readStagedAttestations: async () => assocAttReport.delivered,
      requestIdOf: (doc) => doc.requestId,
      attestationIdOf: (doc) => doc.requestId,
      submitRequest: async (doc) => {
        try {
          const out = await assocEngine.submitAssociationRequest(doc.init, doc.requesterKey, doc.signature)
          settle(streams.associationRequests, doc.requestId)
          return out
        } catch (err) {
          if (await presentNow(() => assocEngine.getAssociationRequest(doc.requestId))) alreadyImported.add(doc.requestId)
          throw err
        }
      },
      submitAttestation: async (doc) => {
        try {
          const out = await assocEngine.submitAssociationAttestation(doc.answer, doc.requesterKey, doc.signature)
          settle(streams.attestations, doc.requestId)
          return out
        } catch (err) {
          let settled = false
          try {
            settled = await attestationSettled(assocEngine, doc.requestId)
          } catch {
            settled = false
          }
          if (settled) alreadyImported.add(doc.requestId)
          throw err
        }
      },
      alreadyImportedRequest: async (doc) => {
        const present = (await assocEngine.getAssociationRequest(doc.requestId)) !== undefined
        if (present) settle(streams.associationRequests, doc.requestId)
        return present
      },
      // Same answer as `attestationSettled`; an attestation leaves the stream only once its request
      // is local and past 'p'/'c', since one whose request is absent or not yet challenged must be
      // offered again on a later sync.
      alreadyImportedAttestation: async (doc) => {
        const row = await assocEngine.getAssociationRequest(doc.requestId)
        if (row !== undefined && row.status !== 'p' && row.status !== 'c') settle(streams.attestations, doc.requestId)
        return row === undefined || row.status !== 'c'
      },
      processPending: processPending ?? (async () => undefined),
    })
    for (const id of result.errorItemIds) {
      if (!alreadyImported.has(id)) errorItemIds.add(id)
    }
    return { imported: result.imported, docs }
  }

  /** (d) Delivered requests of this authority (registration + association) still not local. */
  async function countStillPending(
    regEngine: PeerRegistrationEngine,
    assocEngine: PeerAssociationEngine,
    regDocs: readonly P2pStagedRequest[],
    assocDocs: readonly P2pStagedAssociationRequest[],
    streams: Streams,
  ): Promise<number> {
    let pending = 0
    for (const doc of regDocs) {
      if (streams.registration.settled.has(doc.requestId)) continue
      if (!(await regEngine.getRegistrationRequest(doc.requestId))) pending += 1
      else settle(streams.registration, doc.requestId)
    }
    for (const doc of assocDocs) {
      if (streams.associationRequests.settled.has(doc.requestId)) continue
      if (!(await assocEngine.getAssociationRequest(doc.requestId))) pending += 1
      else settle(streams.associationRequests, doc.requestId)
    }
    return pending
  }

  /** One peer sync pass; it keeps running if the officer leaves the app (background-work.ts). */
  function syncNow(context?: SyncBindingContext): Promise<TransportSyncReport> {
    return withBackgroundWork('peer-sync', () => syncNowOnce(context))
  }

  async function syncNowOnce(context?: SyncBindingContext): Promise<TransportSyncReport> {
    const authorityId = await requireAuthorityId(context)
    const sign = lazySigner(deps.createSigner)
    const timings: Record<string, number> = {}
    let mark = Date.now()
    const lap = (phase: string): void => {
      const now = Date.now()
      timings[phase] = (timings[phase] ?? 0) + (now - mark)
      mark = now
    }
    const { registration, association, opener } = await openTransports(authorityId, sign)
    lap('open')

    const errorItemIds = new Set<string>()
    let imported = 0
    let pending = 0

    try {
      const regEngine = await deps.getEngine<PeerRegistrationEngine>('registration')
      const streams = streamsFor(authorityId)
      const full = beginReads(streams)
      if (full) timings.full = 1

      // (a) registration intake.
      const reg = await intakeRegistrations(regEngine, registration, streams, full, authorityId, errorItemIds)
      const authRegDocs = reg.docs
      imported += reg.imported
      lap('regIntake')

      // (b) registration decision drain (D-44, 62-19 coordination) — the ONLY Authority path
      // that publishes registration decisions to the strand, and the only caller of
      // `createRegistrationDecisionPublisher`. Runs on the officer's peer sync, never at
      // decide time (62-27 adds the decide-time publish). Covers EVERY decided request of
      // this authority with no decision row yet — including a request intaken over the REST
      // bridge (62-25's `attach-sync-bindings.ts`), because a decision row carries no
      // staging-row dependency (62-01) and the strand is the authoritative decision record.
      const publisher = createRegistrationDecisionPublisher(registration, authorityId)
      const unpublishedIds = await regEngine.listUnpublishedRegistrationDecisions(authorityId)
      for (const requestId of unpublishedIds) {
        try {
          // Options omitted: automatic closure (62-19 coordination) — the oldest flagged
          // pending duplicate candidate, if any, closes alongside this decision.
          await regEngine.publishRegistrationDecision(publisher, requestId)
        } catch (err) {
          if (!isP2pStagingError(err, 'duplicate-decision')) {
            errorItemIds.add(requestId)
          }
        }
      }
      // Resume any interrupted two-transaction duplicate close exactly once per sync. A
      // throw here is swallowed: the next sync resumes it (62-19 makes this idempotent).
      try {
        const repair = await regEngine.completeDuplicateClosures(publisher)
        for (const failure of repair.failed) errorItemIds.add(failure.requestId)
      } catch {
        // Swallowed — see comment above.
      }
      lap('decisions')

      // (c) association — the P2P transport IS the intake (D-06 via 62-15).
      const assocEngine = await deps.getEngine<PeerAssociationEngine>('association')
      const assoc = await syncAssociations(
        assocEngine,
        association,
        authorityId,
        errorItemIds,
        // D-46 (62-18 assignment): first-association processing, THEN the automatic
        // re-association pass — unconditionally, even when the first driver throws, so one
        // driver's failure can never starve the other (fail-safe: without this call every
        // re-association would silently wait for manual officer review regardless of the
        // authority's configured mode). `opener` is the SAME instance passed to
        // `createTransports` above. The first error wins the rethrow; the reassociation
        // error is reported only when the first driver succeeded.
        async () => {
          lap('assocImport')
          let firstError: unknown
          try {
            await assocEngine.processPendingAssociationRequests(authorityId, sign, association)
          } catch (err) {
            firstError = err
          }
          try {
            await assocEngine.processPendingReassociations(authorityId, sign, association, opener)
          } catch (err) {
            if (firstError === undefined) firstError = err
          }
          lap('assocProcess')
          if (firstError !== undefined) throw firstError
        },
        streams,
        full,
      )
      imported += assoc.imported

      // (d) pending — delivered authorityId requests (registration + association) still not
      // local after the run.
      pending = await countStillPending(regEngine, assocEngine, authRegDocs, assoc.docs, streams)
      lap('pending')
    } finally {
      lastRunRejected = new Set(errorItemIds)
      lastIntakeRejected = new Set()
      await closeTransports(registration, association)
      lap('close')
    }

    return {
      syncedAt: new Date().toISOString(),
      imported,
      pending,
      errorItemIds: [...errorItemIds],
      timings,
    }
  }

  /**
   * The automatic intake: steps (a) and the import half of (c) only. It brings voters' staged
   * registration and association requests (and attestations) into this phone's inbox and never
   * signs: no decision publish, no challenge, no association, no re-association. Those stay on the
   * officer's own sync. It takes no background hold, so it shows no notification.
   */
  async function intakeOnly(context: SyncBindingContext): Promise<TransportSyncReport> {
    const authorityId = await requireAuthorityId(context)
    const { registration, association } = await openTransports(authorityId, neverSign('intakeOnly'))

    const errorItemIds = new Set<string>()
    let imported = 0
    let pending = 0

    try {
      const regEngine = await deps.getEngine<PeerRegistrationEngine>('registration')
      const streams = streamsFor(authorityId)
      const full = beginReads(streams)
      const reg = await intakeRegistrations(regEngine, registration, streams, full, authorityId, errorItemIds)
      const authRegDocs = reg.docs
      imported += reg.imported

      const assocEngine = await deps.getEngine<PeerAssociationEngine>('association')
      const assoc = await syncAssociations(assocEngine, association, authorityId, errorItemIds, undefined, streams, full)
      imported += assoc.imported

      pending = await countStillPending(regEngine, assocEngine, authRegDocs, assoc.docs, streams)
    } finally {
      lastIntakeRejected = new Set(errorItemIds)
      await closeTransports(registration, association)
    }

    return {
      syncedAt: new Date().toISOString(),
      imported,
      pending,
      errorItemIds: [...errorItemIds],
    }
  }

  /**
   * What a peer sync would sign for this authority right now, as ids only; reads, never signs.
   * Association: pending requests (first association and device change), and challenged requests
   * whose attestation has arrived. Registration: decided requests whose decision is not on the
   * strand yet. A listed id is not a promise that the sync will sign for it (a pending request whose
   * registrant has not replicated yet is skipped), so callers key on the set, not on progress.
   */
  async function readSigningWork(context: SyncBindingContext): Promise<PeerSigningWork> {
    const authorityId = await requireAuthorityId(context)
    const regEngine = await deps.getEngine<PeerRegistrationEngine>('registration')
    const assocEngine = await deps.getEngine<PeerAssociationEngine>('association')

    const unpublishedDecisionIds = await regEngine.listUnpublishedRegistrationDecisions(authorityId)
    // Peer-route rows only: the peer pass processes `Route is null`; bridge rows are signed by their
    // own bridge pass, so counting them here would leave the card showing work Sign now never does.
    const peerRoute = (r: { route?: string }) => r.route === undefined
    const associationRequestIds = (await assocEngine.listAssociationRequests(authorityId, 'p'))
      .filter(peerRoute)
      .map((r) => r.requestId)

    const challenged = (await assocEngine.listAssociationRequests(authorityId, 'c')).filter(peerRoute)
    if (challenged.length > 0) {
      const { registration, association } = await openTransports(authorityId, neverSign('readSigningWork'))
      try {
        const answered = new Set(
          (await association.readStagedAttestationsReport()).delivered.map((doc: P2pStagedAttestation) => doc.requestId),
        )
        for (const row of challenged) {
          if (answered.has(row.requestId)) associationRequestIds.push(row.requestId)
        }
      } finally {
        await closeTransports(registration, association)
      }
    }

    return { associationRequestIds, unpublishedDecisionIds }
  }

  async function readCounts(context: SyncBindingContext): Promise<PeerSyncCounts> {
    const authorityId = await requireAuthorityId(context)

    // Read-only: this signer must never be invoked. readCounts never signs, submits, publishes
    // a decision, or drives processPending.
    const { registration, association } = await openTransports(authorityId, neverSign('readCounts'))

    const failed = new Set<string>([...lastRunRejected, ...lastIntakeRejected])
    let pending = 0
    let synced = 0

    try {
      const regEngine = await deps.getEngine<PeerRegistrationEngine>('registration')
      const assocEngine = await deps.getEngine<PeerAssociationEngine>('association')

      const regReport = await registration.readStagedRequestsReport()
      for (const id of countableUnreadableIds(regReport)) failed.add(id)
      for (const doc of regReport.delivered.filter((d: P2pStagedRequest) => d.init.authorityId === authorityId)) {
        if (await regEngine.getRegistrationRequest(doc.requestId)) synced += 1
        else pending += 1
      }

      const assocReqReport = await association.readStagedRequestsReport()
      for (const id of countableUnreadableIds(assocReqReport)) failed.add(id)
      for (const doc of assocReqReport.delivered.filter(
        (d: P2pStagedAssociationRequest) => d.init.authorityId === authorityId,
      )) {
        if (await assocEngine.getAssociationRequest(doc.requestId)) synced += 1
        else pending += 1
      }

      const assocAttReport = await association.readStagedAttestationsReport()
      for (const id of countableUnreadableIds(assocAttReport)) failed.add(id)
    } finally {
      await closeTransports(registration, association)
    }

    return { pending, synced, failed: failed.size }
  }

  return { id: 'peer', syncNow, readCounts, intakeOnly, readSigningWork }
}
