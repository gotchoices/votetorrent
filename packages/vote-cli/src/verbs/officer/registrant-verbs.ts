// The officer REGISTRANT and RE-ASSOCIATION verbs (RegistrantsListScreen, RegistrantDetailScreen and its
// sections, AssociationRequestApprovalScreen, ReassociationQueueSection), over the shared
// @votetorrent/workflows/authority registrant-model.ts, reassociation-decision.ts and continuity-review.ts,
// on the intake verb deps (network + 8-char authority id arguments, the same engines and approval seam).
//   `registrants`                    read: the roster page (`--status a|s|r`, `--cursor`)
//   `registrant`                     read: one registrant, the lifecycle actions on offer and, with
//                                    `--tier public|selective|private`, that tier (private and selective
//                                    tier content goes ONLY to a 0600 `--out-file`); records the access
//                                    event exactly as the detail screen does
//   `access-history`                 read
//   `set-registrant-status`          approval-class: `--action renew|reinstate|suspend|revoke`
//                                    (`--expiration` for renew); a no-op transition is refused
//   `associations`, `remove-association`                     remove is approval-class
//   `attestation-challenges`, `remove-attestation-challenge` remove is approval-class
//   `reassociations`                 read: the pending queue (read-only review session)
//   `reassociation-review`           read: one request's evidence and whether approve is offered
//   `approve-reassociation`, `reject-reassociation`          approval-class; `awaiting-co-signers` above vrg 1

import type { IAssociationEngine, IRegistrationEngine, IReassociationEngine, PrivateDetail, RegistrantStatus } from '@votetorrent/vote-core'
import {
  LIFECYCLE_ACTIONS,
  availableLifecycleActions,
  classifyReassociationEvidence,
  decideReassociation,
  isNoOpTransition,
  isReassociationApprovable,
  latestVerdictByDeviceKey,
  openPeerReviewSession,
  readOnlyReviewSign,
  applyRegistrantLifecycle,
  flattenPrivateDetails,
  type LifecycleActionId,
  type PeerReviewSession
} from '@votetorrent/workflows/authority'
import { writeSecretFile } from '../../network/network-verb-support.js'
import { elapsedMs, refuse, startedNow } from './election-deps.js'
import {
  assertIntakeTestParty,
  bindIntakeVerb,
  pickIntakeArgs,
  requireAuthorityArg,
  requireNetworkArg,
  withIntakeApproval,
  type IntakeDeps
} from './intake-deps.js'

const ID_RE = /^[A-Za-z0-9._:-]{8,128}$/
const STATUSES: readonly RegistrantStatus[] = ['a', 's', 'r']
const ACTIONS: readonly LifecycleActionId[] = ['renew', 'reinstate', 'suspend', 'revoke']
const CURSOR_RE = /^[A-Za-z0-9._:=+/-]{1,512}$/
const ISO_RE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z?)?$/
const NONCE_RE = /^[A-Za-z0-9._:+/=-]{8,256}$/

function base(deps: IntakeDeps, args: Record<string, unknown>, allowed: readonly string[]): Record<string, string | boolean> {
  const a = pickIntakeArgs(args, ['network', 'authority', ...allowed])
  assertIntakeTestParty(deps.partyId)
  requireNetworkArg(a)
  requireAuthorityArg(a)
  return a
}

const idArg = (a: Record<string, unknown>, key: string): string => {
  const v = a[key]
  if (typeof v !== 'string' || !ID_RE.test(v)) refuse(`${key}-required`)
  return v
}

const registrationOf = (deps: IntakeDeps) => deps.getEngine<IRegistrationEngine>('registration')
const associationOf = (deps: IntakeDeps) => deps.getEngine<IAssociationEngine & IReassociationEngine>('association')

export async function runRegistrants(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['status', 'cursor'])
  if (a.status !== undefined && !STATUSES.includes(a.status as RegistrantStatus)) refuse('status-invalid')
  if (a.cursor !== undefined && (typeof a.cursor !== 'string' || !CURSOR_RE.test(a.cursor))) refuse('cursor-invalid')
  const net = await deps.open()
  const page = await (await registrationOf(deps)).listRegistrants(
    { authorityId: net.authorityId, ...(a.status !== undefined ? { status: a.status as RegistrantStatus } : {}) },
    { pageSize: 25, ...(typeof a.cursor === 'string' ? { cursor: a.cursor } : {}) }
  )
  return {
    rows: page.rows.map((r) => ({ registrantId: r.registrantId, status: r.status, expiration: r.expiration, firstName: r.firstName ?? null, lastName: r.lastName ?? null, district: r.district ?? null })),
    nextCursor: page.nextCursor ?? null,
    total: page.total ?? null,
    ms: elapsedMs(t0)
  }
}

export async function runRegistrant(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['registrant', 'tier', 'outFile'])
  const registrantId = idArg(a, 'registrant')
  const tier = a.tier
  if (tier !== undefined && tier !== 'public' && tier !== 'selective' && tier !== 'private') refuse('tier-invalid')
  if ((tier === 'private' || tier === 'selective') && typeof a.outFile !== 'string') refuse('out-file-required')
  if (tier !== 'private' && tier !== 'selective' && a.outFile !== undefined) refuse('bad-arg')
  await deps.open()
  const registration = await registrationOf(deps)
  const registrant = await registration.getRegistrant(registrantId)
  if (registrant === undefined) refuse('registrant-unknown')
  const officer = await deps.officer()
  const out: Record<string, unknown> = {
    registrantId,
    status: registrant.status,
    expiration: registrant.expiration,
    actions: availableLifecycleActions(registrant.status)
  }
  if (tier === 'public') {
    const pub = await registration.getRegistrantPublic(registrantId)
    out.public = pub ?? null
  } else if (tier === 'private' || tier === 'selective') {
    const record = tier === 'private' ? await registration.getRegistrantPrivate(registrantId) : await registration.getRegistrantSelective(registrantId)
    const text = JSON.stringify(record ?? null)
    writeSecretFile(String(a.outFile), text)
    out.outFile = a.outFile
    out.present = record !== undefined
    // The access trail records private field NAMES that were revealed (the engine keeps only names it
    // can prove private); a CLI read reveals every opened private field. Selective reads record nothing.
    const names = tier === 'private' ? flattenPrivateDetails((record as { privateDetails?: PrivateDetail[] } | undefined)?.privateDetails).map((r) => r.name) : []
    if (names.length > 0) await registration.recordRegistrantAccessEvent(registrantId, officer.userId, names)
    out.fieldsRecorded = names.length
  }
  out.ms = elapsedMs(t0)
  return out
}

export async function runAccessHistory(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['registrant'])
  const registrantId = idArg(a, 'registrant')
  await deps.open()
  const events = await (await registrationOf(deps)).getRegistrantAccessEvents(registrantId)
  return { events: events.map((e) => ({ viewer8: e.viewerUserId.slice(0, 8), sequence: e.sequence })), ms: elapsedMs(t0) }
}

export async function runSetRegistrantStatus(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['registrant', 'action', 'expiration', 'tokenFile', 'approvalToken'])
  const registrantId = idArg(a, 'registrant')
  if (!ACTIONS.includes(a.action as LifecycleActionId)) refuse('action-invalid')
  const action = a.action as LifecycleActionId
  if (action === 'renew' && (typeof a.expiration !== 'string' || !ISO_RE.test(a.expiration))) refuse('expiration-required')
  if (action !== 'renew' && a.expiration !== undefined) refuse('bad-arg')
  return withIntakeApproval(deps, args, async ({ sign }) => {
    await deps.open()
    const registration = await registrationOf(deps)
    const registrant = await registration.getRegistrant(registrantId)
    if (registrant === undefined) refuse('registrant-unknown')
    if (isNoOpTransition(registrant.status, LIFECYCLE_ACTIONS[action].targetStatus)) refuse('no-op-transition')
    await applyRegistrantLifecycle({ registrationEngine: registration, registrantId, action, renewalExpiration: typeof a.expiration === 'string' ? a.expiration : undefined, sign })
    const after = await registration.getRegistrant(registrantId)
    return { registrantId, action, status: after?.status ?? null, expiration: after?.expiration ?? null, ms: elapsedMs(t0) }
  })
}

export async function runAssociations(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['registrant'])
  const registrantId = idArg(a, 'registrant')
  await deps.open()
  const association = await associationOf(deps)
  const rows = await association.getAssociations(registrantId)
  const latest = latestVerdictByDeviceKey(await association.getAttestationVerdicts(registrantId))
  return {
    associations: rows.map((r) => ({ deviceKey8: r.deviceKey.slice(-8), verdict: (latest.get(r.deviceKey) as { verdict?: unknown } | undefined)?.verdict ?? null })),
    ms: elapsedMs(t0)
  }
}

export async function runRemoveAssociation(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['registrant', 'device', 'tokenFile', 'approvalToken'])
  const registrantId = idArg(a, 'registrant')
  if (typeof a.device !== 'string' || !/^[A-Za-z0-9]{8}$/.test(a.device)) refuse('device-required')
  const tail = a.device
  return withIntakeApproval(deps, args, async ({ sign }) => {
    await deps.open()
    const association = await associationOf(deps)
    const hits = (await association.getAssociations(registrantId)).filter((r) => r.deviceKey.slice(-8) === tail)
    if (hits.length === 0) refuse('device-unknown')
    if (hits.length > 1) refuse('device-ambiguous')
    await association.removeAssociation(registrantId, hits[0]!.deviceKey, sign)
    return { registrantId, removed: tail, ms: elapsedMs(t0) }
  })
}

export async function runAttestationChallenges(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['registrant'])
  const registrantId = a.registrant === undefined ? undefined : idArg(a, 'registrant')
  await deps.open()
  const challenges = await (await associationOf(deps)).getAttestationChallenges(registrantId)
  return { challenges: challenges.map((c) => ({ nonce: c.nonce, registrantId: c.registrantId })), ms: elapsedMs(t0) }
}

export async function runRemoveAttestationChallenge(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['nonce', 'tokenFile', 'approvalToken'])
  if (typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) refuse('nonce-required')
  const nonce = a.nonce
  return withIntakeApproval(deps, args, async ({ sign }) => {
    await deps.open()
    const association = await associationOf(deps)
    if (!(await association.getAttestationChallenges()).some((c) => c.nonce === nonce)) refuse('challenge-unknown')
    await association.removeAttestationChallenge(nonce, sign)
    return { removed: nonce, ms: elapsedMs(t0) }
  })
}

/** A review session over this call's engines; closed by the caller. */
async function reviewSession(deps: IntakeDeps, authorityId: string, sign: Parameters<typeof openPeerReviewSession>[0]['sign']): Promise<PeerReviewSession> {
  return openPeerReviewSession({
    getEngine: deps.getEngine,
    createPeerStagingTransports: (t) => deps.createTransports(t),
    authorityId,
    sign,
    resolveVault: () => deps.intakeVault
  })
}

export async function runReassociations(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  base(deps, args, [])
  const net = await deps.open()
  const session = await reviewSession(deps, net.authorityId, readOnlyReviewSign)
  try {
    const list = await (await associationOf(deps)).listPendingReassociations(net.authorityId, session.association, session.opener)
    return {
      pending: list.map((r) => ({ requestId: r.requestId, evidence: classifyReassociationEvidence(r), registrantId: r.resolvedRegistrantId ?? null, approvable: isReassociationApprovable(r) })),
      ms: elapsedMs(t0)
    }
  } finally {
    await session.close()
  }
}

export async function runReassociationReview(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['request', 'registrant'])
  const requestId = idArg(a, 'request')
  const registrantId = a.registrant === undefined ? undefined : idArg(a, 'registrant')
  const net = await deps.open()
  const session = await reviewSession(deps, net.authorityId, readOnlyReviewSign)
  try {
    const review = await (await associationOf(deps)).getReassociationReview(requestId, session.association, session.opener, registrantId ? { registrantId } : undefined)
    if (review === undefined) refuse('request-unknown')
    return {
      requestId,
      status: review.status,
      evidence: classifyReassociationEvidence(review),
      approvable: isReassociationApprovable(review),
      registrantId: review.resolvedRegistrantId ?? null,
      candidates: review.candidates.length,
      // ids and match counts only: a candidate's display name is the registrant's PII
      candidateIds: review.candidates.map((c) => ({ registrantId: c.registrantId, matched: c.matchedFieldNames.length })),
      existingDevices: review.existingDevices.length,
      ms: elapsedMs(t0)
    }
  } finally {
    await session.close()
  }
}

async function runDecide(deps: IntakeDeps, args: Record<string, unknown>, kind: 'approve' | 'reject'): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['request', 'registrant', 'tokenFile', 'approvalToken'])
  const requestId = idArg(a, 'request')
  const chosen = a.registrant === undefined ? undefined : idArg(a, 'registrant')
  if (kind === 'reject' && chosen !== undefined) refuse('bad-arg')
  return withIntakeApproval(deps, args, async ({ sign }) => {
    const net = await deps.open()
    // the decide session signs: the decision's strand publication goes through the session's
    // decisionSigner (a read-only session made every reject throw and left an approval unpublished)
    const session = await reviewSession(deps, net.authorityId, sign)
    try {
      const engine = await associationOf(deps)
      const review = await engine.getReassociationReview(requestId, session.association, session.opener, chosen ? { registrantId: chosen } : undefined)
      if (review === undefined) refuse('request-unknown')
      if (review.status !== 'p') refuse('not-pending')
      if (kind === 'approve' && !isReassociationApprovable(review)) refuse('evidence-insufficient')
      const outcome = await decideReassociation({ engine, session, requestId, kind, registrantId: review.resolvedRegistrantId, sign })
      return { requestId, decision: kind, outcome: outcome ?? null, ms: elapsedMs(t0) }
    } finally {
      await session.close()
    }
  })
}

export const OFFICER_REGISTRANT_VERBS = Object.freeze({
  registrants: bindIntakeVerb(runRegistrants),
  registrant: bindIntakeVerb(runRegistrant),
  'access-history': bindIntakeVerb(runAccessHistory),
  'set-registrant-status': bindIntakeVerb(runSetRegistrantStatus),
  associations: bindIntakeVerb(runAssociations),
  'remove-association': bindIntakeVerb(runRemoveAssociation),
  'attestation-challenges': bindIntakeVerb(runAttestationChallenges),
  'remove-attestation-challenge': bindIntakeVerb(runRemoveAttestationChallenge),
  reassociations: bindIntakeVerb(runReassociations),
  'reassociation-review': bindIntakeVerb(runReassociationReview),
  'approve-reassociation': bindIntakeVerb((deps, args) => runDecide(deps, args, 'approve')),
  'reject-reassociation': bindIntakeVerb((deps, args) => runDecide(deps, args, 'reject'))
})

export const OFFICER_REGISTRANT_VERB_NAMES: readonly string[] = Object.freeze(Object.keys(OFFICER_REGISTRANT_VERBS))
