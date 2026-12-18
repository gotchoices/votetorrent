/**
 * bridge-intake.ts — the authority's off-strand bridge importers, shared by the Authority app and
 * the vt CLI.
 *
 * Three importers sit beside the REST registration pass in `registration-bridge.ts`:
 *   - filesystem registration: staged registration requests from a drop folder (CLI) or from
 *     files a phone officer picked;
 *   - REST association: the registrar's `GET /staged-association-requests`,
 *     `GET /staged-association-attestations` and `POST /association-decisions` (the contract
 *     `scripts/device-proof/association-rest-bridge.mjs` serves);
 *   - filesystem association: the drop folder's `association/` requests and attestations.
 *
 * ONE ROUTE PER PASS. Each request is imported with the route of the bridge that delivered it
 * (`Registration.*Request.Route`). The association driver then runs scoped to that route, so a
 * challenge and its decision always go back the way the request came; the peer pass (no route)
 * never touches a bridge request, and a bridge pass never touches a peer one. Registration
 * decisions still reach the strand through the peer pass's drain, as they always have; a bridge
 * pass posts them to its bridge as well.
 *
 * DECISIONS ARE DERIVED FROM LOCAL STATE. After importing and processing, a pass reads each of its
 * bridge's requests back from the engine and posts the current decision the bridge does not yet
 * hold (`readKnownDecisions`). A post that failed last time is therefore retried, and a phone
 * export (which cannot see the registrar's folder) can rebuild every decision from the engine.
 *
 * Verifies nothing itself: the requester signatures are checked by the schema at INSERT, and the
 * association answers by the driver. Error reports carry request ids only, never content
 * (`sync-report.ts`'s PII rule). No logging.
 */
import { REASSOCIATION_REJECTION_NONCE_PREFIX, REASSOCIATION_UNRESOLVED_REGISTRANT_ID } from '@votetorrent/vote-core'
import type { Signature } from '@votetorrent/vote-core'
import {
  REGISTRATION_DUPLICATE_CLOSED_REASON,
  formatDecisionBundle,
  isValidRestBridgeUrl,
  parseBridgeStagedFile,
  type BridgeAssociationDecision,
  type BridgeFileRefusal,
  type BridgeRegistrationDecision
} from '@votetorrent/vote-engine/rn'
import { runAssociationSync, type SyncBindingContext, type TransportSyncReport } from './sync-report.js'
import { withBackgroundWork } from '../common/background-work.js'

export type BridgeRoute = 'rest' | 'filesystem'
type SignCallback = (digest: Uint8Array) => Promise<Signature>

// ---------------------------------------------------------------------------------------------
// Structural engine types (the app and the CLI hand in their own engines through `getEngine`).
// ---------------------------------------------------------------------------------------------

interface BridgeRegistrationEngine {
  getRegistrationRequest(requestId: string): Promise<{ status: string, decidedAt?: string, rejectionReason?: string } | undefined>
  submitRegistrationRequest(init: unknown, requesterKey: string, signature: unknown, options?: { route?: BridgeRoute }): Promise<string>
  getDuplicateClosure(requestId: string): Promise<{ state: 'closed' | 'closing', closedAt?: string } | undefined>
  listRequestIdsByRoute(authorityId: string, route: BridgeRoute): Promise<string[]>
}

interface BridgeAssociationEngine {
  getAssociationRequest(requestId: string): Promise<{
    status: string
    challengeNonce?: string
    receivedAt?: string
    decidedAt?: string
    rejectionReason?: string
    route?: string
  } | undefined>
  submitAssociationRequest(init: unknown, requesterKey: string, signature: Signature, options?: { route?: BridgeRoute }): Promise<string>
  submitAssociationAttestation(answer: unknown, requesterKey: string, signature: Signature): Promise<void>
  processPendingAssociationRequests(
    authorityId: string,
    signatureOrCallback: SignCallback,
    intake: BridgeAssociationIntake,
    options?: { route?: BridgeRoute }
  ): Promise<{ challengesIssued: number, associated: number, rejected: number }>
  listRequestIdsByRoute(authorityId: string, route: BridgeRoute): Promise<string[]>
}

export interface BridgeEngineDeps {
  getEngine: <T>(engineName: string) => Promise<T>
}

// ---------------------------------------------------------------------------------------------
// Document shapes (structurally the transports' staged documents).
// ---------------------------------------------------------------------------------------------

export interface BridgeStagedRegistrationRequest {
  requestId: string
  init: { id: string, authorityId?: string }
  requesterKey: string
  signature: Signature
}

export interface BridgeStagedAssociationRequest {
  version: 1
  requestId: string
  init: { id: string, authorityId: string, registrantId: string }
  requesterKey: string
  signature: Signature
  stagedAt: string
  cursor: string
}

export interface BridgeStagedAttestation {
  version: 1
  requestId: string
  answer: { requestId: string }
  requesterKey: string
  signature: Signature
  stagedAt: string
  cursor: string
}

/** What the association driver reads from and publishes to during one bridge pass. */
export interface BridgeAssociationIntake {
  readStagedRequests(): Promise<BridgeStagedAssociationRequest[]>
  readStagedAttestations(): Promise<BridgeStagedAttestation[]>
  publishDecision(decision: BridgeAssociationDecision): Promise<string>
}

/** A decision the bridge already holds, as its own decision listing reports it. */
export interface KnownBridgeDecision {
  requestId: string
  status: string
}

export interface RegistrationBridgeSource {
  readStagedRequests(): Promise<readonly unknown[]>
  /** The bridge's own decision listing. A throw means "unknown": decisions are counted, never posted. */
  readKnownDecisions(): Promise<readonly KnownBridgeDecision[]>
  publishDecision(decision: BridgeRegistrationDecision): Promise<unknown>
}

export interface AssociationBridgeSource {
  readStagedRequests(): Promise<readonly unknown[]>
  readStagedAttestations(): Promise<readonly unknown[]>
  publishDecision(decision: BridgeAssociationDecision): Promise<unknown>
  /** Absent: the pass publishes only what the driver decides now (a phone's file import). */
  readKnownDecisions?(): Promise<readonly KnownBridgeDecision[]>
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

function isRecord (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSignature (value: unknown): value is Signature {
  return isRecord(value) && typeof value.signature === 'string' && typeof value.signerKey === 'string'
}

function asStagedRegistration (doc: unknown): BridgeStagedRegistrationRequest | undefined {
  if (!isRecord(doc) || typeof doc.requestId !== 'string' || !REQUEST_ID_PATTERN.test(doc.requestId)) return undefined
  if (!isRecord(doc.init) || doc.init.id !== doc.requestId) return undefined
  if (typeof doc.requesterKey !== 'string' || !isSignature(doc.signature)) return undefined
  return doc as unknown as BridgeStagedRegistrationRequest
}

function asStagedAssociationRequest (doc: unknown): BridgeStagedAssociationRequest | undefined {
  if (!isRecord(doc) || typeof doc.requestId !== 'string' || !REQUEST_ID_PATTERN.test(doc.requestId)) return undefined
  const init = doc.init
  if (!isRecord(init) || init.id !== doc.requestId || typeof init.authorityId !== 'string' || typeof init.registrantId !== 'string') return undefined
  if (typeof doc.requesterKey !== 'string' || !isSignature(doc.signature)) return undefined
  return {
    version: 1,
    requestId: doc.requestId,
    init: init as BridgeStagedAssociationRequest['init'],
    requesterKey: doc.requesterKey,
    signature: doc.signature,
    stagedAt: typeof doc.stagedAt === 'string' ? doc.stagedAt : '',
    cursor: typeof doc.cursor === 'string' ? doc.cursor : ''
  }
}

function asStagedAttestation (doc: unknown): BridgeStagedAttestation | undefined {
  if (!isRecord(doc) || typeof doc.requestId !== 'string' || !REQUEST_ID_PATTERN.test(doc.requestId)) return undefined
  if (!isRecord(doc.answer) || doc.answer.requestId !== doc.requestId) return undefined
  if (typeof doc.requesterKey !== 'string' || !isSignature(doc.signature)) return undefined
  return {
    version: 1,
    requestId: doc.requestId,
    answer: doc.answer as BridgeStagedAttestation['answer'],
    requesterKey: doc.requesterKey,
    signature: doc.signature,
    stagedAt: typeof doc.stagedAt === 'string' ? doc.stagedAt : '',
    cursor: typeof doc.cursor === 'string' ? doc.cursor : ''
  }
}

const decisionKey = (requestId: string, status: string): string => `${requestId}\u0000${status}`

// ---------------------------------------------------------------------------------------------
// The current decision of one request, as a bridge carries it.
// ---------------------------------------------------------------------------------------------

/** A decided request's decision, or a duplicate closure's synthetic rejection; else undefined. */
export async function registrationDecisionFor (engine: BridgeRegistrationEngine, requestId: string): Promise<BridgeRegistrationDecision | undefined> {
  const local = await engine.getRegistrationRequest(requestId)
  if (local && (local.status === 'a' || local.status === 'r') && local.decidedAt !== undefined) {
    return {
      requestId,
      status: local.status,
      ...(local.status === 'r' && local.rejectionReason !== undefined ? { reason: local.rejectionReason } : {}),
      decidedAt: local.decidedAt
    }
  }
  if (!local || local.status === 'p') {
    const closure = await engine.getDuplicateClosure(requestId)
    if (closure && closure.state === 'closed' && closure.closedAt !== undefined) {
      return { requestId, status: 'r', reason: REGISTRATION_DUPLICATE_CLOSED_REASON, decidedAt: closure.closedAt }
    }
  }
  return undefined
}

/** The challenge ('c', with its nonce) or the terminal decision of one association request. */
export async function associationDecisionFor (engine: BridgeAssociationEngine, requestId: string): Promise<BridgeAssociationDecision | undefined> {
  const local = await engine.getAssociationRequest(requestId)
  if (!local) return undefined
  if (local.status === 'c') {
    const nonce = local.challengeNonce
    // A synthetic-rejection marker is not a challenge (sentinel rows only; never a bridge row).
    if (nonce === undefined || nonce.startsWith(REASSOCIATION_REJECTION_NONCE_PREFIX)) return undefined
    const at = local.decidedAt ?? local.receivedAt
    if (at === undefined) return undefined
    return { requestId, status: 'c', challengeNonce: nonce, decidedAt: at }
  }
  if ((local.status === 'a' || local.status === 'r') && local.decidedAt !== undefined) {
    return {
      requestId,
      status: local.status,
      ...(local.status === 'r' && local.rejectionReason !== undefined ? { reason: local.rejectionReason } : {}),
      decidedAt: local.decidedAt
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------
// The two passes.
// ---------------------------------------------------------------------------------------------

/**
 * One registration pass over a bridge: import its staged requests (with `route`), then post each
 * of its requests' decisions the bridge does not hold yet. A listing that throws fails the pass.
 */
export async function runRegistrationBridgePass (params: {
  deps: BridgeEngineDeps
  authorityId: string
  route: BridgeRoute
  source: RegistrationBridgeSource
}): Promise<TransportSyncReport> {
  const { deps, authorityId, route, source } = params
  const staged = await source.readStagedRequests()
  const engine = await deps.getEngine<BridgeRegistrationEngine>('registration')
  const errorItemIds = new Set<string>()
  let imported = 0

  const accepted: BridgeStagedRegistrationRequest[] = []
  for (const raw of staged) {
    const doc = asStagedRegistration(raw)
    if (!doc || doc.init.authorityId !== authorityId) continue // untrusted shape or another authority: skip
    accepted.push(doc)
    if (await engine.getRegistrationRequest(doc.requestId)) continue
    try {
      await engine.submitRegistrationRequest(doc.init, doc.requesterKey, doc.signature, { route })
      imported += 1
    } catch {
      errorItemIds.add(doc.requestId)
    }
  }

  let known: Set<string> | undefined
  try {
    known = new Set((await source.readKnownDecisions()).map((n) => decisionKey(n.requestId, n.status)))
  } catch {
    known = undefined
  }

  let pending = 0
  for (const doc of accepted) {
    const decision = await registrationDecisionFor(engine, doc.requestId)
    if (!decision) {
      if (!(await engine.getRegistrationRequest(doc.requestId))) pending += 1
      continue
    }
    if (known === undefined) {
      pending += 1 // cannot tell what the bridge already holds: count, never post
      continue
    }
    if (known.has(decisionKey(decision.requestId, decision.status))) continue
    try {
      await source.publishDecision(decision)
    } catch {
      errorItemIds.add(doc.requestId)
    }
  }

  return { syncedAt: new Date().toISOString(), imported, pending, errorItemIds: [...errorItemIds] }
}

/**
 * One association pass over a bridge: import its staged requests (with `route`) and answers, run
 * the driver scoped to `route` with this bridge as its intake, then post any current decision the
 * bridge does not hold yet (when the bridge can list its decisions). A re-association request
 * (sentinel registrant) is peer-only and is reported as an error item, never imported.
 */
export async function runAssociationBridgePass (params: {
  deps: BridgeEngineDeps
  authorityId: string
  route: BridgeRoute
  source: AssociationBridgeSource
  sign: SignCallback
}): Promise<TransportSyncReport> {
  const { deps, authorityId, route, source, sign } = params
  const engine = await deps.getEngine<BridgeAssociationEngine>('association')
  const errorItemIds = new Set<string>()

  let rawRequests: readonly unknown[] = []
  try {
    rawRequests = await source.readStagedRequests()
  } catch {
    rawRequests = []
  }
  let rawAttestations: readonly unknown[] = []
  try {
    rawAttestations = await source.readStagedAttestations()
  } catch {
    rawAttestations = []
  }

  const requests: BridgeStagedAssociationRequest[] = []
  for (const raw of rawRequests) {
    const doc = asStagedAssociationRequest(raw)
    if (!doc || doc.init.authorityId !== authorityId) continue
    if (doc.init.registrantId === REASSOCIATION_UNRESOLVED_REGISTRANT_ID) {
      errorItemIds.add(doc.requestId)
      continue
    }
    requests.push(doc)
  }
  const attestations = rawAttestations.map(asStagedAttestation).filter((d): d is BridgeStagedAttestation => d !== undefined)

  const intake: BridgeAssociationIntake = {
    readStagedRequests: async () => requests,
    readStagedAttestations: async () => attestations,
    publishDecision: async (decision) => {
      const cursor = await source.publishDecision(decision)
      return typeof cursor === 'string' ? cursor : ''
    }
  }

  const result = await runAssociationSync<BridgeStagedAssociationRequest, BridgeStagedAttestation>({
    readStagedRequests: async () => requests,
    readStagedAttestations: async () => attestations,
    requestIdOf: (doc) => doc.requestId,
    attestationIdOf: (doc) => doc.requestId,
    submitRequest: (doc) => engine.submitAssociationRequest(doc.init, doc.requesterKey, doc.signature, { route }),
    submitAttestation: (doc) => engine.submitAssociationAttestation(doc.answer, doc.requesterKey, doc.signature),
    alreadyImportedRequest: async (doc) => (await engine.getAssociationRequest(doc.requestId)) !== undefined,
    alreadyImportedAttestation: async (doc) => {
      const row = await engine.getAssociationRequest(doc.requestId)
      return row === undefined || row.status !== 'c' || row.route !== route
    },
    processPending: () => engine.processPendingAssociationRequests(authorityId, sign, intake, { route })
  })
  for (const id of result.errorItemIds) errorItemIds.add(id)

  if (source.readKnownDecisions) {
    let known: Set<string> | undefined
    try {
      known = new Set((await source.readKnownDecisions()).map((n) => decisionKey(n.requestId, n.status)))
    } catch {
      known = undefined
    }
    if (known !== undefined) {
      for (const doc of requests) {
        const local = await engine.getAssociationRequest(doc.requestId)
        if (!local || local.route !== route) continue // not imported, or delivered another way first
        const decision = await associationDecisionFor(engine, doc.requestId)
        if (!decision || known.has(decisionKey(decision.requestId, decision.status))) continue
        try {
          await source.publishDecision(decision)
        } catch {
          errorItemIds.add(doc.requestId)
        }
      }
    }
  }

  let pending = 0
  for (const doc of requests) {
    if (!(await engine.getAssociationRequest(doc.requestId))) pending += 1
  }
  return { syncedAt: new Date().toISOString(), imported: result.imported, pending, errorItemIds: [...errorItemIds] }
}

/** Sums two pass reports (registration first). */
export function mergeBridgeReports (a: TransportSyncReport, b: TransportSyncReport): TransportSyncReport {
  return {
    syncedAt: b.syncedAt,
    imported: a.imported + b.imported,
    pending: a.pending + b.pending,
    errorItemIds: [...new Set([...a.errorItemIds, ...b.errorItemIds])]
  }
}

// ---------------------------------------------------------------------------------------------
// REST association: the registrar's authority-side listing endpoints.
// ---------------------------------------------------------------------------------------------

export type BridgeFetchJson = (
  url: string,
  init?: { method: 'GET' | 'POST', body?: string }
) => Promise<{ ok: boolean, status: number, json: () => Promise<unknown> }>

/**
 * The REST bridge's association endpoints as an `AssociationBridgeSource`. A listing that fails
 * throws (a fixed message with at most the numeric status; never the URL or a body).
 */
export function createRestAssociationBridgeSource (baseUrl: string, fetchJson: BridgeFetchJson): AssociationBridgeSource {
  const list = async (path: string, member: 'staged' | 'notices'): Promise<unknown[]> => {
    let res: Awaited<ReturnType<BridgeFetchJson>>
    try {
      res = await fetchJson(`${baseUrl}${path}`)
    } catch {
      throw new Error('association bridge listing failed')
    }
    if (!res.ok) throw new Error(`association bridge listing failed (status ${res.status})`)
    let body: unknown
    try {
      body = await res.json()
    } catch {
      throw new Error('association bridge listing failed')
    }
    const items = isRecord(body) ? body[member] : undefined
    return Array.isArray(items) ? items : []
  }
  return {
    readStagedRequests: () => list('/staged-association-requests', 'staged'),
    readStagedAttestations: () => list('/staged-association-attestations', 'staged'),
    readKnownDecisions: async () => (await list('/association-decisions', 'notices'))
      .filter((n): n is KnownBridgeDecision => isRecord(n) && typeof n.requestId === 'string' && typeof n.status === 'string'),
    publishDecision: async (decision) => {
      const res = await fetchJson(`${baseUrl}/association-decisions`, { method: 'POST', body: JSON.stringify(decision) })
      if (!res.ok) throw new Error(`association bridge decision post failed (status ${res.status})`)
      try {
        const body = await res.json()
        return isRecord(body) && typeof body.cursor === 'string' ? body.cursor : ''
      } catch {
        return ''
      }
    }
  }
}

/** The minimal local structural type this file needs from `IntakeEngine`. */
interface IntakePolicyReader {
  readIntakePolicy(authorityId: string): Promise<{ restBridgeUrl: string | null }>
}

/** The saved REST bridge URL, re-validated; throws when none is configured. */
export async function requireRestBridgeUrl (deps: BridgeEngineDeps, authorityId: string): Promise<string> {
  const intake = await deps.getEngine<IntakePolicyReader>('intake')
  const url = (await intake.readIntakePolicy(authorityId)).restBridgeUrl
  if (url === null || !isValidRestBridgeUrl(url)) throw new Error('no registration bridge URL is configured')
  return url
}

/** One REST association pass, reading the bridge URL from the replicated intake policy. */
export async function runRestAssociationBridgePass (params: {
  deps: BridgeEngineDeps
  authorityId: string
  fetchJson: BridgeFetchJson
  sign: SignCallback
}): Promise<TransportSyncReport> {
  const url = await requireRestBridgeUrl(params.deps, params.authorityId)
  return runAssociationBridgePass({
    deps: params.deps,
    authorityId: params.authorityId,
    route: 'rest',
    source: createRestAssociationBridgeSource(url, params.fetchJson),
    sign: params.sign
  })
}

// ---------------------------------------------------------------------------------------------
// Filesystem: a drop folder (the CLI), or files a phone officer picked.
// ---------------------------------------------------------------------------------------------

/** The authority-side halves of the two drop-folder transports (`openFilesystemBridge`). */
export interface FilesystemBridgeTransports {
  registration: {
    readStagedRequests(): Promise<readonly unknown[]>
    pollDecisions(): Promise<ReadonlyArray<{ requestId: string, status: string }>>
    publishDecision(decision: BridgeRegistrationDecision): Promise<string>
  }
  association: {
    readStagedRequests(): Promise<readonly unknown[]>
    readStagedAttestations(): Promise<readonly unknown[]>
    pollDecisions(): Promise<ReadonlyArray<{ requestId: string, status: string }>>
    publishDecision(decision: BridgeAssociationDecision): Promise<string>
  }
}

export interface FilesystemBridgeSyncDeps extends BridgeEngineDeps {
  /** The bridge root's transports. The CLI opens them with `openFilesystemBridge(dir)`. */
  openBridge: () => FilesystemBridgeTransports
  /** The officer signer, resolved lazily: an unsigned pass still imports and posts registration decisions. */
  createSigner: () => Promise<SignCallback>
}

export interface FilesystemBridgeSyncHandle {
  id: 'filesystem'
  syncNow: (context?: SyncBindingContext) => Promise<TransportSyncReport>
}

function lazySign (createSigner: () => Promise<SignCallback>): SignCallback {
  let resolved: Promise<SignCallback> | undefined
  return async (digest) => {
    if (resolved === undefined) resolved = createSigner()
    return (await resolved)(digest)
  }
}

/** One drop-folder sync: the registration pass, then the association pass. */
export function createFilesystemBridgeSyncBinding (deps: FilesystemBridgeSyncDeps): FilesystemBridgeSyncHandle {
  const syncOnce = async (context?: SyncBindingContext): Promise<TransportSyncReport> => {
    const authorityId = context?.authorityId
    if (typeof authorityId !== 'string' || authorityId.length === 0) throw new Error('filesystem sync requires an authority')
    const bridge = deps.openBridge()
    const registration = await runRegistrationBridgePass({
      deps,
      authorityId,
      route: 'filesystem',
      source: {
        readStagedRequests: () => bridge.registration.readStagedRequests(),
        readKnownDecisions: () => bridge.registration.pollDecisions(),
        publishDecision: (d) => bridge.registration.publishDecision(d)
      }
    })
    const association = await runAssociationBridgePass({
      deps,
      authorityId,
      route: 'filesystem',
      source: {
        readStagedRequests: () => bridge.association.readStagedRequests(),
        readStagedAttestations: () => bridge.association.readStagedAttestations(),
        readKnownDecisions: () => bridge.association.pollDecisions(),
        publishDecision: (d) => bridge.association.publishDecision(d)
      },
      sign: lazySign(deps.createSigner)
    })
    return mergeBridgeReports(registration, association)
  }
  return { id: 'filesystem', syncNow: (context) => withBackgroundWork('registration-intake', () => syncOnce(context)) }
}

export interface PickedBridgeFile {
  /** The picked file's name, when the platform reports one (its `<seq>-` prefix becomes the cursor). */
  name?: string
  text: string
}

export interface BridgeFileImportReport extends TransportSyncReport {
  /** Picked files that were not a staged bridge document, by fixed reason. Never content. */
  unreadable: Partial<Record<BridgeFileRefusal, number>>
  /** Staged documents addressed to another authority (skipped). */
  otherAuthority: number
}

/**
 * The phone's filesystem import: staged files an officer picked (registration requests,
 * association requests and association answers, in any mix). Registration requests and
 * association requests are imported with route 'filesystem'; the association driver then runs for
 * that route. Its decisions are NOT sent anywhere here: `buildFilesystemDecisionExport` rebuilds
 * them from the engine for the officer to hand back.
 */
export async function importPickedBridgeFiles (params: {
  deps: BridgeEngineDeps
  authorityId: string
  files: readonly PickedBridgeFile[]
  sign: SignCallback
}): Promise<BridgeFileImportReport> {
  const { deps, authorityId, files, sign } = params
  const unreadable: Partial<Record<BridgeFileRefusal, number>> = {}
  let otherAuthority = 0
  const registration: unknown[] = []
  const associationRequests: unknown[] = []
  const attestations: unknown[] = []
  for (const file of files) {
    const parsed = parseBridgeStagedFile(file.text, file.name)
    if (parsed.kind === 'refused') {
      unreadable[parsed.reason] = (unreadable[parsed.reason] ?? 0) + 1
    } else if (parsed.kind === 'registration-request') {
      if (parsed.doc.init.authorityId !== authorityId) otherAuthority++
      else registration.push(parsed.doc)
    } else if (parsed.kind === 'association-request') {
      if (parsed.doc.init.authorityId !== authorityId) otherAuthority++
      else associationRequests.push(parsed.doc)
    } else {
      attestations.push(parsed.doc)
    }
  }

  let reg: TransportSyncReport = { syncedAt: new Date().toISOString(), imported: 0, pending: 0, errorItemIds: [] }
  if (registration.length > 0) {
    reg = await runRegistrationBridgePass({
      deps,
      authorityId,
      route: 'filesystem',
      source: {
        readStagedRequests: async () => registration,
        // The phone sees no decision folder: never post here (the export carries decisions).
        readKnownDecisions: async () => { throw new Error('no decision listing on a picked-file import') },
        publishDecision: async () => undefined
      }
    })
  }
  let assoc: TransportSyncReport = { syncedAt: new Date().toISOString(), imported: 0, pending: 0, errorItemIds: [] }
  if (associationRequests.length > 0 || attestations.length > 0) {
    assoc = await runAssociationBridgePass({
      deps,
      authorityId,
      route: 'filesystem',
      source: {
        readStagedRequests: async () => associationRequests,
        readStagedAttestations: async () => attestations,
        publishDecision: async () => ''
      },
      sign
    })
  }
  // Registration's `pending` counts decided-but-unposted requests here (the listing "throws"); only
  // requests still not imported are pending for the officer.
  let notImported = 0
  const engine = await deps.getEngine<BridgeRegistrationEngine>('registration')
  for (const doc of registration) {
    const id = (doc as { requestId: string }).requestId
    if (!(await engine.getRegistrationRequest(id))) notImported++
  }
  const merged = mergeBridgeReports(reg, assoc)
  return { ...merged, pending: notImported + assoc.pending, unreadable, otherAuthority }
}

export interface FilesystemDecisionExport {
  fileName: string
  text: string
  registrationCount: number
  associationCount: number
}

/**
 * Every current decision on a request that arrived over the filesystem bridge, as one bundle file
 * the phone officer shares or saves; `vt officer bridge-fs-unpack` (or `unpackDecisionBundle`)
 * writes it into the registrar's folder. Re-exporting is safe: unpacking skips decisions the
 * folder already holds.
 */
export async function buildFilesystemDecisionExport (deps: BridgeEngineDeps, authorityId: string, now?: Date): Promise<FilesystemDecisionExport> {
  const regEngine = await deps.getEngine<BridgeRegistrationEngine>('registration')
  const assocEngine = await deps.getEngine<BridgeAssociationEngine>('association')
  const registration: BridgeRegistrationDecision[] = []
  for (const id of await regEngine.listRequestIdsByRoute(authorityId, 'filesystem')) {
    const decision = await registrationDecisionFor(regEngine, id)
    if (decision) registration.push(decision)
  }
  const association: BridgeAssociationDecision[] = []
  for (const id of await assocEngine.listRequestIdsByRoute(authorityId, 'filesystem')) {
    const decision = await associationDecisionFor(assocEngine, id)
    if (decision) association.push(decision)
  }
  const { fileName, text } = formatDecisionBundle({ authorityId, registration, association, ...(now ? { now } : {}) })
  return { fileName, text, registrationCount: registration.length, associationCount: association.length }
}
