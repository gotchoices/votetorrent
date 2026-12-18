/**
 * registration-policy.ts: an election's registration policy (registration fields, disclosure audiences,
 * the attestation requirement) and its reconciliation, shared by RegistrationPolicyScreen and the vt CLI.
 *
 * Moved from `apps/VoteTorrentAuthority/src/screens/elections/RegistrationPolicyScreen.tsx` (the loader,
 * the D-13 confirmation inputs and every 'mel'-signed write) and `registration-policy-reconciliation.ts`
 * (verbatim below; that file re-exports it).
 *
 * PRIMARY-KEY HAZARD: addElectionRegistrationField and addElectionDisclosurePolicy are inserts keyed on
 * (ElectionId, FieldName), so a change is remove-then-add. Every replace and remove re-reads the policy
 * FRESH inside the write (never a captured snapshot) and matches case-insensitively, so a retry after a
 * half-applied change (remove committed, add rejected) is idempotent; a remove that IS attempted may
 * still throw. A disclosure delete is keyed on the disclosure row's STORED casing (CR-01).
 */
import {
  ElectionEvent,
  type DisclosureAudience,
  type ElectionAttestationPolicy,
  type ElectionDisclosurePolicy,
  type ElectionRegistrationField,
  type FieldRequirement,
  type IElectionEngine,
  type IRegistrationEngine,
  type RegistrantTier
} from '@votetorrent/vote-core'
import type { SignCallback } from '../platform/signer.js'
import { DEFAULT_REGISTRATION_FIELDS } from '../voter/registration-fields.js'

/**
 * Phase 46-04 (D-04 / D-05) — read-time reconciliation of the two
 * independently-writable, `'mel'`-signed registration policy tables:
 * `ElectionRegistrationField` (field name x tier x requirement) and
 * `ElectionDisclosurePolicy` (selective field name -> audience).
 *
 * This is read-time DETECTION ONLY. It performs no writes, no signing, and
 * no engine calls — the screen that consumes `PolicyReconciliation` is the
 * one that fires the repair (a normal `'mel'`-signed engine call keyed on
 * the `fieldName` this module emits).
 *
 * THE CRITICAL FRAMING, STATED PLAINLY AND NOT HEDGED: there is NO FK and
 * NO cross-table CHECK between `ElectionDisclosurePolicy.FieldName` and
 * `ElectionRegistrationField`, and none is being added this phase. Both
 * tables validate only `ElectionId` existence, enum membership, and the
 * `'mel'` signature digest (`MutationValid`/`DeleteValid`).
 *
 * THESE STATES ARE REACHABLE. Concrete producers (verbatim from CONTEXT.md
 * D-04): a partial failure of the two non-atomic signed writes, a
 * non-cascading remove, a tier flip (a field moved away from `selective`
 * while its disclosure row survives), and any other writer — the voter
 * app, a second officer's device, direct engine use, P2P replication. This
 * module exists precisely because these two states can genuinely occur in
 * a live database, in production, regardless of UI shape — CONTEXT.md
 * withdrew an earlier, mistaken claim to the contrary after the user
 * challenged it. Only a cross-table schema CHECK would remove the
 * possibility structurally, and Deferred Ideas explicitly defers adding one.
 *
 * CASE-FOLDING RULE AND WHY: field names are compared case-insensitively,
 * mirroring `field-policy.ts`'s `publicFixedByLowerName` convention
 * (`packages/vote-engine/src/registration/field-policy.ts:98-105`), so that
 * a `District`/`district` mismatch is not reported as an inconsistency the
 * officer cannot explain. The emitted `fieldName` on every issue keeps its
 * STORED ORIGINAL CASING (never lower-cased) because it is the PK argument
 * the repair engine call (`removeElectionDisclosurePolicy` /
 * `addElectionDisclosurePolicy`) is keyed on — a folded name would produce
 * a repair call that finds no row.
 */


/** The `'mel'`-signed engine call a flagged row's repair maps to (D-05). */
export type PolicyRepairAction = 'remove-disclosure' | 'set-audience'

/**
 * Why an `ElectionDisclosurePolicy` row was flagged as orphaned (D-04a).
 * `'field-absent'` — no `ElectionRegistrationField` row with this name
 * exists at all. `'field-not-selective'` — a field with this name DOES
 * exist, but its tier was flipped away from `selective` (public/private);
 * the disclosure row was not cascaded away because nothing cascades — there
 * is no FK.
 */
export type OrphanDisclosureReason = 'field-absent' | 'field-not-selective'

/** An `ElectionDisclosurePolicy` row with no matching `selective`-tier field (D-04a). */
export interface OrphanDisclosureIssue {
  disclosure: ElectionDisclosurePolicy
  /** The disclosure row's stored fieldName, ORIGINAL casing — the PK arg `removeElectionDisclosurePolicy` needs. */
  fieldName: string
  reason: OrphanDisclosureReason
  repair: 'remove-disclosure'
}

/** A `selective`-tier `ElectionRegistrationField` row with no disclosure/audience row (D-04b). */
export interface AudienceLessFieldIssue {
  field: ElectionRegistrationField
  /** The field row's stored fieldName, ORIGINAL casing — the PK arg `addElectionDisclosurePolicy` needs. */
  fieldName: string
  repair: 'set-audience'
}

/** The full D-04 reconciliation result over one election's already-fetched policy pair. */
export interface PolicyReconciliation {
  orphanDisclosures: OrphanDisclosureIssue[]
  audienceLessSelectiveFields: AudienceLessFieldIssue[]
  hasIssues: boolean
}

/**
 * Reconciles the two already-fetched policy lists for one election and
 * returns every D-04 inconsistency, each carrying its D-05 repair
 * descriptor. Pure, synchronous, dependency-free: no engine, no signing, no
 * I/O, no React. Never mutates either input array; a consistent pair
 * (`hasIssues: false`) is the case in which 46-08 renders no Policy Issues
 * card at all.
 */
export function reconcilePolicyState (
  fields: readonly ElectionRegistrationField[],
  disclosures: readonly ElectionDisclosurePolicy[]
): PolicyReconciliation {
  // Lower-cased name Sets, not Maps — a Map would let two declarations
  // differing only in case silently produce a last-write-wins result.
  const allFieldLowerNames = new Set<string>(fields.map((f) => f.fieldName.toLowerCase()))
  const selectiveFieldLowerNames = new Set<string>(
    fields.filter((f) => f.tier === 'selective').map((f) => f.fieldName.toLowerCase())
  )
  const disclosureLowerNames = new Set<string>(disclosures.map((d) => d.fieldName.toLowerCase()))

  const orphanDisclosures: OrphanDisclosureIssue[] = disclosures
    .filter((d) => !selectiveFieldLowerNames.has(d.fieldName.toLowerCase()))
    .map((disclosure) => {
      const lowerName = disclosure.fieldName.toLowerCase()
      const reason: OrphanDisclosureReason = allFieldLowerNames.has(lowerName)
        ? 'field-not-selective'
        : 'field-absent'
      return {
        disclosure,
        fieldName: disclosure.fieldName,
        reason,
        repair: 'remove-disclosure'
      }
    })

  const audienceLessSelectiveFields: AudienceLessFieldIssue[] = fields
    .filter((f) => f.tier === 'selective' && !disclosureLowerNames.has(f.fieldName.toLowerCase()))
    .map((field) => ({
      field,
      fieldName: field.fieldName,
      repair: 'set-audience'
    }))

  return {
    orphanDisclosures,
    audienceLessSelectiveFields,
    hasIssues: orphanDisclosures.length > 0 || audienceLessSelectiveFields.length > 0
  }
}

type PolicyEngine = Pick<
  IRegistrationEngine,
  | 'getElectionRegistrationFields'
  | 'getElectionDisclosurePolicies'
  | 'getElectionAttestationPolicy'
  | 'getElectionRegistrants'
  | 'addElectionRegistrationField'
  | 'removeElectionRegistrationField'
  | 'addElectionDisclosurePolicy'
  | 'removeElectionDisclosurePolicy'
  | 'setElectionAttestationPolicy'
  | 'removeElectionAttestationPolicy'
  | 'addElectionRegistrationFields'
>

/**
 * The default questions as an election's own policy rows: the questions the Voter asks an election
 * that has none (`DEFAULT_REGISTRATION_FIELDS`), written so every election carries its questions and
 * an officer can edit them. Party is not among them (an authority adds it when it needs it).
 */
export const DEFAULT_ELECTION_REGISTRATION_POLICY: ReadonlyArray<Omit<ElectionRegistrationField, 'electionId'>> = Object.freeze(
  DEFAULT_REGISTRATION_FIELDS.map((f) => ({
    fieldName: f.fieldName,
    tier: f.tier,
    requirement: (f.required ? 'required' : 'optional') as FieldRequirement
  }))
)

/**
 * Write the default questions to an election that has none, with one signature prompt when the engine
 * batches (`addElectionRegistrationFields`), else one write per question. Refuses (returns false,
 * writes nothing) when the election already has questions, so the officer's own are never mixed with
 * the defaults.
 */
export async function applyDefaultRegistrationFields(p: PolicyWriteBase): Promise<boolean> {
  const existing = await p.registrationEngine.getElectionRegistrationFields(p.electionId)
  if (existing.length > 0) return false
  if (p.registrationEngine.addElectionRegistrationFields) {
    await p.registrationEngine.addElectionRegistrationFields(p.electionId, DEFAULT_ELECTION_REGISTRATION_POLICY, p.sign)
  } else {
    for (const f of DEFAULT_ELECTION_REGISTRATION_POLICY) {
      await p.registrationEngine.addElectionRegistrationField({ ...f, electionId: p.electionId }, p.sign)
    }
  }
  return true
}

export interface RegistrationPolicyView {
  fields: ElectionRegistrationField[]
  disclosures: ElectionDisclosurePolicy[]
  attestationPolicy: ElectionAttestationPolicy | undefined
  /** Leg A of the district audience: some ballot of the election is districted. */
  hasDistrictedBallot: boolean
  /** D-13: the election already has registrants (only the length is ever read). */
  rosterNonEmpty: boolean
  /** D-13: registration has not yet ended. */
  registrationOpen: boolean
  reconciliation: PolicyReconciliation
}

/** D-13: a policy write after people may have registered, or while registration is open, needs an explicit confirm. */
export function policyNeedsConfirmation(view: Pick<RegistrationPolicyView, 'rosterNonEmpty' | 'registrationOpen'>): boolean {
  return view.rosterNonEmpty || view.registrationOpen
}

export interface ReadRegistrationPolicyParams {
  registrationEngine: Pick<PolicyEngine, 'getElectionRegistrationFields' | 'getElectionDisclosurePolicies' | 'getElectionAttestationPolicy' | 'getElectionRegistrants'>
  electionEngine: Pick<IElectionEngine, 'getBallots' | 'getBallotDetails' | 'getElectionDetails'>
  electionId: string
  nowMs: number
}

/** The screen's load: the three policy reads, the districted-ballot read and the two D-13 inputs. */
export async function readRegistrationPolicy(params: ReadRegistrationPolicyParams): Promise<RegistrationPolicyView> {
  const { registrationEngine, electionEngine, electionId } = params
  const fields = await registrationEngine.getElectionRegistrationFields(electionId)
  const disclosures = await registrationEngine.getElectionDisclosurePolicies(electionId)
  const attestationPolicy = await registrationEngine.getElectionAttestationPolicy(electionId)
  const summaries = await electionEngine.getBallots()
  const ballotDetails = await Promise.all(summaries.map((b) => electionEngine.getBallotDetails(b.id)))
  const hasDistrictedBallot = ballotDetails.some((d) => (d.ballot.districts?.length ?? 0) > 0)
  const rosterNonEmpty = (await registrationEngine.getElectionRegistrants(electionId)).length > 0
  const details = await electionEngine.getElectionDetails()
  const registrationOpen = params.nowMs < details.current.timeline[ElectionEvent.registrationEnds]
  return { fields, disclosures, attestationPolicy, hasDistrictedBallot, rosterNonEmpty, registrationOpen, reconciliation: reconcilePolicyState(fields, disclosures) }
}

export interface PolicyWriteBase {
  registrationEngine: PolicyEngine
  electionId: string
  sign: SignCallback
}

/** Plain add (the caller has deduped against the existing names). */
export async function addRegistrationField(p: PolicyWriteBase & { fieldName: string, tier: RegistrantTier, requirement: FieldRequirement }): Promise<void> {
  await p.registrationEngine.addElectionRegistrationField({ electionId: p.electionId, fieldName: p.fieldName, tier: p.tier, requirement: p.requirement }, p.sign)
}

/** Replace a field: a fresh case-insensitive re-read, remove the existing row (if any) by its stored name, then add. */
export async function changeRegistrationField(p: PolicyWriteBase & { fieldName: string, tier: RegistrantTier, requirement: FieldRequirement }): Promise<void> {
  const existing = (await p.registrationEngine.getElectionRegistrationFields(p.electionId)).find((f) => f.fieldName.toLowerCase() === p.fieldName.toLowerCase())
  if (existing) await p.registrationEngine.removeElectionRegistrationField(p.electionId, existing.fieldName, p.sign)
  await p.registrationEngine.addElectionRegistrationField({ electionId: p.electionId, fieldName: p.fieldName, tier: p.tier, requirement: p.requirement }, p.sign)
}

export async function removeRegistrationField(p: PolicyWriteBase & { fieldName: string }): Promise<void> {
  await p.registrationEngine.removeElectionRegistrationField(p.electionId, p.fieldName, p.sign)
}

/** The STORED casing of a disclosure row for `fieldName` (a fresh, case-insensitive read), or undefined. */
export async function resolveStoredDisclosureName(
  registrationEngine: Pick<IRegistrationEngine, 'getElectionDisclosurePolicies'>,
  electionId: string,
  fieldName: string
): Promise<string | undefined> {
  const existing = (await registrationEngine.getElectionDisclosurePolicies(electionId)).find((d) => d.fieldName.toLowerCase() === fieldName.toLowerCase())
  return existing?.fieldName
}

/** Set a field's audience: remove an existing disclosure by its stored casing, then add under `fieldName`. */
export async function setDisclosureAudience(p: PolicyWriteBase & { fieldName: string, audience: DisclosureAudience }): Promise<void> {
  const stored = await resolveStoredDisclosureName(p.registrationEngine, p.electionId, p.fieldName)
  if (stored) await p.registrationEngine.removeElectionDisclosurePolicy(p.electionId, stored, p.sign)
  await p.registrationEngine.addElectionDisclosurePolicy({ electionId: p.electionId, fieldName: p.fieldName, audience: p.audience }, p.sign)
}

/** Repair an audience-less selective field: a plain add (the row is known absent). */
export async function addDisclosureAudience(p: PolicyWriteBase & { fieldName: string, audience: DisclosureAudience }): Promise<void> {
  await p.registrationEngine.addElectionDisclosurePolicy({ electionId: p.electionId, fieldName: p.fieldName, audience: p.audience }, p.sign)
}

/** Remove a disclosure by its stored casing; an absent row is already removed (retry idempotency). Returns whether it removed one. */
export async function removeDisclosure(p: PolicyWriteBase & { fieldName: string }): Promise<boolean> {
  const stored = await resolveStoredDisclosureName(p.registrationEngine, p.electionId, p.fieldName)
  if (!stored) return false
  await p.registrationEngine.removeElectionDisclosurePolicy(p.electionId, stored, p.sign)
  return true
}

/** Insert or replace the attestation requirement. */
export async function setAttestationRequirement(p: PolicyWriteBase & { required: boolean }): Promise<void> {
  await p.registrationEngine.setElectionAttestationPolicy(p.electionId, p.required, p.sign)
}

/** Revert to the default (fail-closed: attestation required). */
export async function revertAttestationRequirement(p: PolicyWriteBase): Promise<void> {
  await p.registrationEngine.removeElectionAttestationPolicy(p.electionId, p.sign)
}
