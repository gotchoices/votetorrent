// The officer ELECTION CONFIGURATION verbs: election revisions, ballot withdrawal and the election's
// registration policy, over the shared @votetorrent/workflows/authority election-setup.ts and
// registration-policy.ts (EditElectionScreen, EditBallotScreen, ElectionsScreen, RegistrationPolicyScreen).
//   `elections`                  read: current, proposed and history
//   `revise-election`            unsigned (adjustElection): the current revision with the fields of a
//                                JSON `--revision-file` laid over it (type, keyholders, threshold, tags,
//                                instructions, timeline as event -> epoch ms)
//   `withdraw-ballot`            unsigned: withdraw a ballot from confirmation
//   `registration-policy`        read: fields, disclosures, attestation policy, reconciliation, the D-13 gate
//   `set-registration-field`     'mel', approval-class: add, or replace an existing field (fresh re-read)
//   `remove-registration-field`  'mel', approval-class
//   `use-default-registration-fields`  'mel', approval-class: Registration Policy's "Use defaults": the
//                                default questions become the election's own rows (one batched write);
//                                refused `fields-present` when the election already has questions
//   `set-disclosure-policy`      'mel', approval-class: set a field's audience (district | everyone)
//   `remove-disclosure-policy`   'mel', approval-class: by the stored casing; absent is a no-op
//   `set-attestation-policy`     'mel', approval-class: `--required true|false`
//   `remove-attestation-policy`  'mel', approval-class: back to the fail-closed default
//   `certifications`             read: every authority's certification of the election (and pending ones)
//   `certify-election`           'mel', approval-class: certify the published tally for the network's
//                                authority, `--outcome positive|negative` and an optional `--statement`
//                                (schema version 3; refused before the timeline's certificationStarts)
// Every policy write re-reads the policy first and, when the shared `policyNeedsConfirmation` says so
// (registrants exist or registration is open), needs `--confirm`: the CLI's stand-in for the screen's
// confirm card.

import { ElectionEvent, ElectionType, type DisclosureAudience, type FieldRequirement, type IElectionEngine, type IElectionsEngine, type RegistrantTier } from '@votetorrent/vote-core'
import { ElectionsEngine, RegistrationEngine } from '@votetorrent/vote-engine/rn'
import {
  addRegistrationField,
  applyDefaultRegistrationFields,
  changeRegistrationField,
  policyNeedsConfirmation,
  proposeElectionRevision,
  readRegistrationPolicy,
  removeDisclosure,
  removeRegistrationField,
  revertAttestationRequirement,
  setAttestationRequirement,
  setDisclosureAudience,
  certifyElection,
  type ElectionRevisionInput
} from '@votetorrent/workflows/authority'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'

const ELECTION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const BALLOT_ID_RE = /^[A-Za-z0-9._-]{1,80}$/
const FIELD_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const TIERS: readonly RegistrantTier[] = ['public', 'selective', 'private']
const REQUIREMENTS: readonly FieldRequirement[] = ['required', 'optional']
const AUDIENCES: readonly DisclosureAudience[] = ['district', 'everyone']

async function openElection(deps: OfficerAdminDeps, network: unknown, electionId: unknown) {
  if (typeof electionId !== 'string' || !ELECTION_ID_RE.test(electionId)) refuse('election-required')
  const net = await deps.openNetwork(network)
  const elections = new ElectionsEngine(net.est)
  if (!(await elections.getElections()).some((e) => e.id === electionId)) refuse('election-unknown')
  const election = (await elections.openElection(electionId)) as IElectionEngine
  return { net, elections: elections as unknown as IElectionsEngine, election, electionId, registration: new RegistrationEngine(net.est) }
}

export async function runElections(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const elections = new ElectionsEngine(net.est)
  const view = (e: { id: string, title?: string, date?: number }) => ({ id: e.id, title: e.title ?? null, date: e.date ?? null })
  return {
    current: (await elections.getElections()).map(view),
    proposed: (await elections.getProposedElections()).map((p) => ({ id: p.proposed.election.id, revision: p.proposed.revision.revision, signers: p.signers.length })),
    history: (await elections.getElectionHistory()).map(view),
    ms: elapsedMs(t0)
  }
}

/** A JSON object of revision fields; every present field is checked here, the rest come from the current revision. */
function parseRevisionFile(text: string): Partial<ElectionRevisionInput> {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    refuse('revision-file-invalid')
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) refuse('revision-file-invalid')
  const r = raw as Record<string, unknown>
  const allowed = ['type', 'keyholders', 'threshold', 'tags', 'instructions', 'timeline']
  if (Object.keys(r).some((k) => !allowed.includes(k)) || Object.keys(r).length === 0) refuse('revision-file-invalid')
  const out: Partial<ElectionRevisionInput> = {}
  if (r.type !== undefined) {
    if (r.type !== ElectionType.official && r.type !== ElectionType.adhoc) refuse('revision-type-invalid')
    out.type = r.type
  }
  if (r.keyholders !== undefined) {
    if (!Array.isArray(r.keyholders) || r.keyholders.some((k) => typeof k !== 'string')) refuse('revision-keyholders-invalid')
    out.keyholders = r.keyholders as string[]
  }
  if (r.threshold !== undefined) {
    if (!Number.isInteger(r.threshold)) refuse('revision-threshold-invalid')
    out.threshold = r.threshold as number
  }
  if (r.tags !== undefined) {
    if (!Array.isArray(r.tags) || r.tags.some((k) => typeof k !== 'string')) refuse('revision-tags-invalid')
    out.tags = r.tags as string[]
  }
  if (r.instructions !== undefined) {
    if (typeof r.instructions !== 'string' || r.instructions.length > 20000) refuse('revision-instructions-invalid')
    out.instructions = r.instructions
  }
  if (r.timeline !== undefined) {
    const t = r.timeline as Record<string, unknown>
    const events = Object.values(ElectionEvent) as string[]
    if (typeof t !== 'object' || t === null || Object.entries(t).some(([k, v]) => !events.includes(k) || !Number.isInteger(v))) refuse('revision-timeline-invalid')
    out.timeline = t as Record<ElectionEvent, number>
  }
  return out
}

export async function runReviseElection(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'election', 'revisionFile'])
  assertTestParty(deps.partyId)
  if (typeof a.revisionFile !== 'string') refuse('revision-file-required')
  const patch = parseRevisionFile(deps.readSecret(a.revisionFile))
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { elections, election, electionId } = await openElection(deps, a.network, a.election)
    const details = await election.getElectionDetails()
    const current = details.current
    const input: ElectionRevisionInput = {
      type: patch.type ?? details.election.type,
      keyholders: patch.keyholders ?? current.keyholders.map((k) => k.invite.name),
      threshold: patch.threshold ?? current.keyholderThreshold,
      tags: patch.tags ?? current.tags,
      instructions: patch.instructions ?? current.instructions,
      timeline: { ...current.timeline, ...(patch.timeline ?? {}) }
    }
    const res = await proposeElectionRevision({ electionsEngine: elections, current: details, input, now: deps.now() })
    if (!res.ok) refuse(res.refusal.code)
    return { electionId, proposedRevision: (current.revision ?? 0) + 1, fields: Object.keys(patch), ms: elapsedMs(t0) }
  })
}

export async function runWithdrawBallot(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'election', 'ballot'])
  assertTestParty(deps.partyId)
  if (typeof a.ballot !== 'string' || !BALLOT_ID_RE.test(a.ballot)) refuse('ballot-required')
  const ballotId = a.ballot
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { election, electionId } = await openElection(deps, a.network, a.election)
    await election.withdrawBallotConfirmation(ballotId)
    const state = await election.getBallotConfirmationState(ballotId)
    return { electionId, ballotId, locked: state.locked, confirmed: state.confirmed, ms: elapsedMs(t0) }
  })
}

export async function runRegistrationPolicy(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'election'])
  assertTestParty(deps.partyId)
  const { election, electionId, registration } = await openElection(deps, a.network, a.election)
  const view = await readRegistrationPolicy({ registrationEngine: registration, electionEngine: election, electionId, nowMs: deps.now() })
  return {
    electionId,
    fields: view.fields.map((f) => ({ fieldName: f.fieldName, tier: f.tier, requirement: f.requirement })),
    disclosures: view.disclosures.map((d) => ({ fieldName: d.fieldName, audience: d.audience })),
    attestationRequired: view.attestationPolicy === undefined ? null : view.attestationPolicy.attestationRequired,
    hasDistrictedBallot: view.hasDistrictedBallot,
    needsConfirmation: policyNeedsConfirmation(view),
    issues: {
      orphanDisclosures: view.reconciliation.orphanDisclosures.map((i) => ({ fieldName: i.fieldName, reason: i.reason })),
      audienceLessSelectiveFields: view.reconciliation.audienceLessSelectiveFields.map((i) => i.fieldName)
    },
    ms: elapsedMs(t0)
  }
}

type PolicyOp = (ctx: { registration: RegistrationEngine, electionId: string, sign: Parameters<typeof addRegistrationField>[0]['sign'], fields: Array<{ fieldName: string }> }) => Promise<Record<string, unknown>>

/** The common body of every policy write: args, the D-13 gate (on a fresh read), the token, one signer. */
async function policyWrite(deps: OfficerAdminDeps, args: Record<string, unknown>, extra: readonly string[], check: (a: Record<string, unknown>) => void, op: (a: Record<string, unknown>) => PolicyOp): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'election', 'confirm', ...extra, ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (a.confirm !== undefined && a.confirm !== true) refuse('bad-arg')
  check(a)
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const { election, electionId, registration } = await openElection(deps, a.network, a.election)
    const view = await readRegistrationPolicy({ registrationEngine: registration, electionEngine: election, electionId, nowMs: deps.now() })
    if (policyNeedsConfirmation(view) && a.confirm !== true) refuse('confirmation-required')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const sign = await signer.createSigner()
    const result = await op(a)({ registration, electionId, sign, fields: view.fields })
    return { electionId, ...result, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

const fieldArg = (a: Record<string, unknown>): string => {
  if (typeof a.field !== 'string' || !FIELD_RE.test(a.field)) refuse('field-required')
  return a.field
}

export const runSetRegistrationField = (deps: OfficerAdminDeps, args: Record<string, unknown>) =>
  policyWrite(deps, args, ['field', 'tier', 'requirement'], (a) => {
    fieldArg(a)
    if (!TIERS.includes(a.tier as RegistrantTier)) refuse('tier-invalid')
    if (!REQUIREMENTS.includes(a.requirement as FieldRequirement)) refuse('requirement-invalid')
  }, (a) => async ({ registration, electionId, sign, fields }) => {
    const fieldName = fieldArg(a)
    const p = { registrationEngine: registration, electionId, fieldName, tier: a.tier as RegistrantTier, requirement: a.requirement as FieldRequirement, sign }
    const exists = fields.some((f) => f.fieldName.toLowerCase() === fieldName.toLowerCase())
    if (exists) await changeRegistrationField(p)
    else await addRegistrationField(p)
    return { field: fieldName, mode: exists ? 'changed' : 'added' }
  })

export const runRemoveRegistrationField = (deps: OfficerAdminDeps, args: Record<string, unknown>) =>
  policyWrite(deps, args, ['field'], (a) => { fieldArg(a) }, (a) => async ({ registration, electionId, sign, fields }) => {
    const wanted = fieldArg(a)
    const stored = fields.find((f) => f.fieldName.toLowerCase() === wanted.toLowerCase())
    if (stored === undefined) refuse('field-unknown')
    await removeRegistrationField({ registrationEngine: registration, electionId, fieldName: stored.fieldName, sign })
    return { removed: stored.fieldName }
  })

export const runSetDisclosurePolicy = (deps: OfficerAdminDeps, args: Record<string, unknown>) =>
  policyWrite(deps, args, ['field', 'audience'], (a) => {
    fieldArg(a)
    if (!AUDIENCES.includes(a.audience as DisclosureAudience)) refuse('audience-invalid')
  }, (a) => async ({ registration, electionId, sign }) => {
    await setDisclosureAudience({ registrationEngine: registration, electionId, fieldName: fieldArg(a), audience: a.audience as DisclosureAudience, sign })
    return { field: a.field, audience: a.audience }
  })

export const runRemoveDisclosurePolicy = (deps: OfficerAdminDeps, args: Record<string, unknown>) =>
  policyWrite(deps, args, ['field'], (a) => { fieldArg(a) }, (a) => async ({ registration, electionId, sign }) => {
    const removed = await removeDisclosure({ registrationEngine: registration, electionId, fieldName: fieldArg(a), sign })
    return { field: a.field, removed }
  })

export const runSetAttestationPolicy = (deps: OfficerAdminDeps, args: Record<string, unknown>) =>
  policyWrite(deps, args, ['required'], (a) => {
    if (a.required !== 'true' && a.required !== 'false') refuse('required-invalid')
  }, (a) => async ({ registration, electionId, sign }) => {
    await setAttestationRequirement({ registrationEngine: registration, electionId, required: a.required === 'true', sign })
    return { attestationRequired: a.required === 'true' }
  })

export const runRemoveAttestationPolicy = (deps: OfficerAdminDeps, args: Record<string, unknown>) =>
  policyWrite(deps, args, [], () => undefined, () => async ({ registration, electionId, sign }) => {
    await revertAttestationRequirement({ registrationEngine: registration, electionId, sign })
    return { attestationRequired: null }
  })

const CERTIFICATION_OUTCOMES = ['positive', 'negative'] as const

const certificationRow = (c: { authorityId: string, outcome: string, status: string, statement: string, electionRevision: number, tallyRoot: string, certifiedAt: string }) => ({
  authorityId8: c.authorityId.slice(-8),
  outcome: c.outcome,
  status: c.status,
  statement: c.statement,
  electionRevision: c.electionRevision,
  tallyRoot: c.tallyRoot,
  certifiedAt: c.certifiedAt
})

export async function runCertifications(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'election'])
  assertTestParty(deps.partyId)
  const { election, electionId } = await openElection(deps, a.network, a.election)
  if (typeof election.getCertifications !== 'function') refuse('not-supported')
  const list = await election.getCertifications!()
  return { electionId, certifications: list.map(certificationRow), ms: elapsedMs(t0) }
}

export async function runCertifyElection(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'election', 'outcome', 'statement', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (typeof a.outcome !== 'string' || !(CERTIFICATION_OUTCOMES as readonly string[]).includes(a.outcome)) refuse('outcome-required')
  if (a.statement !== undefined && typeof a.statement !== 'string') refuse('bad-arg')
  const outcome = a.outcome as 'positive' | 'negative'
  const statement = (a.statement as string | undefined) ?? ''
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const { net, election, electionId } = await openElection(deps, a.network, a.election)
    const details = await election.getElectionDetails()
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const result = await certifyElection({
      electionEngine: election,
      authorityId: details.election.authorityId,
      outcome,
      statement,
      certificationStartsMs: (details.current.timeline as Record<string, number>)[ElectionEvent.certificationStarts],
      now: deps.now(),
      createSigner: () => signer.createSigner()
    })
    void net
    if (!result.ok) refuse(result.refusal)
    return { electionId, certification: certificationRow(result.certification), signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

const bind = (run: (deps: OfficerAdminDeps, args: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
  async (ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> => run(officerAdminDeps(ctx), args)

export const runUseDefaultRegistrationFields = (deps: OfficerAdminDeps, args: Record<string, unknown>) =>
  policyWrite(deps, args, [], () => undefined, () => async ({ registration, electionId, sign, fields }) => {
    // the screen offers the button only while the election has no questions; the workflow re-reads and refuses too
    if (fields.length > 0) refuse('fields-present')
    if (!(await applyDefaultRegistrationFields({ registrationEngine: registration, electionId, sign }))) refuse('fields-present')
    return { applied: true, fields: (await registration.getElectionRegistrationFields(electionId)).map((f) => f.fieldName) }
  })

export const OFFICER_ELECTION_CONFIG_VERBS = Object.freeze({
  elections: bind(runElections),
  'revise-election': bind(runReviseElection),
  'withdraw-ballot': bind(runWithdrawBallot),
  'registration-policy': bind(runRegistrationPolicy),
  'set-registration-field': bind(runSetRegistrationField),
  'remove-registration-field': bind(runRemoveRegistrationField),
  'use-default-registration-fields': bind(runUseDefaultRegistrationFields),
  'set-disclosure-policy': bind(runSetDisclosurePolicy),
  'remove-disclosure-policy': bind(runRemoveDisclosurePolicy),
  'set-attestation-policy': bind(runSetAttestationPolicy),
  'remove-attestation-policy': bind(runRemoveAttestationPolicy),
  certifications: bind(runCertifications),
  'certify-election': bind(runCertifyElection)
})

export const OFFICER_ELECTION_CONFIG_VERB_NAMES: readonly string[] = Object.freeze(Object.keys(OFFICER_ELECTION_CONFIG_VERBS))
