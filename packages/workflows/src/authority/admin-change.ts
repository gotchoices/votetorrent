/**
 * admin-change.ts: build, propose and cancel an administration change.
 *
 * Moved from `apps/VoteTorrentAuthority/src/screens/admin/EditOfficerScreen.tsx` (`currentRoster`,
 * `beginChange`, the Save/Remove builders, `confirmChange`), `screens/authorities/
 * ProposedAdministrationScreen.tsx` (`SCOPE_ORDER`, `seedThresholds`, the threshold payload),
 * `screens/authorities/useAdminChangeCancel.ts` (`canCancel`, `cancel`) and `utils/adminChangeErrors.ts`
 * (`promotionWasRefused`), so the screens and the vt CLI build the same proposal.
 *
 * Every change is built from the CURRENT administration (F4): a refused, cancelled or stale proposal is
 * never a base. A change is refused locally while another one is pending (D-08), before any prompt.
 * The effective time is taken once, when the change is built (D-04, D-06), and signed exactly as built.
 */
import {
  adminChangeEffectiveAt,
  officerSelectionFromInvitee,
  type AcceptedOfficerInvitee,
  type AdminDetails,
  type IAuthorityEngine,
  type IInvitationEngine,
  type Officer,
  type OfficerSelection,
  type PendingAdminChange,
  type Scope,
  type ThresholdPolicy
} from '@votetorrent/vote-core'
import type { SignCallback } from '../platform/signer.js'

/** The scopes a threshold policy is set for, in the order ProposedAdministrationScreen shows them. */
export const ADMIN_SCOPE_ORDER: readonly Scope[] = Object.freeze(['rn', 'rad', 'vrg', 'iad', 'uai', 'ceb', 'mel', 'cap', 'ik'] as Scope[])

export interface AdminRoster {
  officers: OfficerSelection[]
  thresholdPolicies: ThresholdPolicy[]
}

/** The change a confirm step shows and then signs as is. */
export interface AdminChangeDraft extends AdminRoster {
  effectiveAt: string
}

/** The base of every change: the current administration's officers and policies. */
export function currentAdminRoster(details: Pick<AdminDetails, 'admin'>): AdminRoster {
  return {
    officers: details.admin.officers.map((o: Officer): OfficerSelection => ({ existing: o })),
    thresholdPolicies: details.admin.thresholdPolicies
  }
}

/** Per-scope thresholds seeded from a policy list, clamped to 1..max(1, officerCount). */
export function seedAdminThresholds(policies: readonly ThresholdPolicy[], officerCount: number): Record<string, number> {
  const max = Math.max(1, officerCount)
  const next: Record<string, number> = {}
  for (const scope of ADMIN_SCOPE_ORDER) {
    const raw = policies.find((p) => p.policy === scope)?.threshold ?? 1
    next[scope] = Math.min(max, Math.max(1, raw))
  }
  return next
}

/** The threshold payload proposeAdmin takes, one entry per scope in ADMIN_SCOPE_ORDER (missing = 1). */
export function thresholdPoliciesFrom(thresholds: Readonly<Record<string, number>>): ThresholdPolicy[] {
  return ADMIN_SCOPE_ORDER.map((scope) => ({ policy: scope, threshold: thresholds[scope] ?? 1 }))
}

/** Drop one officer (ADM-01 Remove). */
export function removeOfficerFromRoster(officers: readonly OfficerSelection[], userId: string | undefined): OfficerSelection[] {
  return officers.filter((s) => s.existing?.userId !== userId)
}

/** Change one current officer's title and scopes (ADM-01 Save, edit mode). */
export function editOfficerInRoster(officers: readonly OfficerSelection[], userId: string | undefined, title: string, scopes: Scope[]): OfficerSelection[] {
  return officers.map((s) => (s.existing && s.existing.userId === userId ? { existing: { ...s.existing, title, scopes } } : s))
}

export interface AddAcceptedOfficerParams {
  invitations: Pick<IInvitationEngine, 'getAcceptedOfficerInvitees'>
  officers: readonly OfficerSelection[]
  inviteeUserId: string | undefined
  authorityId: string
  title: string
  scopes: Scope[]
  /** Called with the still-eligible invitees BEFORE the selection is built (the screen refreshes its list). */
  onEligible?: (eligible: AcceptedOfficerInvitee[], selectedStillEligible: boolean) => void
}

/**
 * Add someone who accepted an officer invitation (D-12), re-read at call time, never someone already on
 * the roster. An invitee who is not (or no longer) eligible is `admin-invitee-not-accepted`.
 */
export async function addAcceptedOfficerToRoster(params: AddAcceptedOfficerParams): Promise<OfficerSelection[]> {
  const accepted = await params.invitations.getAcceptedOfficerInvitees()
  const currentIds = new Set(params.officers.map((s) => s.existing?.userId))
  const eligible = accepted.filter((i) => !currentIds.has(i.userId))
  const found = eligible.find((i) => i.userId === params.inviteeUserId)
  params.onEligible?.(eligible, found !== undefined)
  return [...params.officers, officerSelectionFromInvitee(found, params.authorityId, params.title, params.scopes)]
}

export interface BeginAdminChangeParams {
  authorityEngine: Pick<IAuthorityEngine, 'getAdminDetails'>
  /** Builds the proposed officers from the current roster's officers. */
  build: (officers: OfficerSelection[]) => Promise<OfficerSelection[]> | OfficerSelection[]
  /** Replaces the current threshold policies; absent keeps them. */
  thresholdPolicies?: ThresholdPolicy[]
  nowMs: number
  /** The pending window; absent is vote-core's ADMIN_CHANGE_DELAY_MS. A test posture may shorten it. */
  delayMs?: number
}

export type BeginAdminChangeResult =
  | { status: 'pending', pending: PendingAdminChange }
  | { status: 'ready', change: AdminChangeDraft }

/** Re-read the administration, refuse while a change is pending, build the change and take its time once. */
export async function beginAdminChange(params: BeginAdminChangeParams): Promise<BeginAdminChangeResult> {
  const details = await params.authorityEngine.getAdminDetails()
  if (details.pending) return { status: 'pending', pending: details.pending }
  const roster = currentAdminRoster(details)
  const officers = await params.build(roster.officers)
  return {
    status: 'ready',
    change: {
      effectiveAt: adminChangeEffectiveAt(params.nowMs, params.delayMs),
      officers,
      thresholdPolicies: params.thresholdPolicies ?? roster.thresholdPolicies
    }
  }
}

/** True only when the engine's last promotion outcome has status `refused` (a structural probe). */
export function promotionWasRefused(engine: unknown): boolean {
  if (typeof engine !== 'object' || engine === null) return false
  const outcome = (engine as { lastPromotionOutcome?: unknown }).lastPromotionOutcome
  if (typeof outcome !== 'object' || outcome === null) return false
  return (outcome as { status?: unknown }).status === 'refused'
}

/** The engine's last promotion outcome status, or undefined (the outcome type is not on IAuthorityEngine). */
export function promotionOutcomeStatus(engine: unknown): string | undefined {
  if (typeof engine !== 'object' || engine === null) return undefined
  const outcome = (engine as { lastPromotionOutcome?: unknown }).lastPromotionOutcome
  if (typeof outcome !== 'object' || outcome === null) return undefined
  const status = (outcome as { status?: unknown }).status
  return typeof status === 'string' ? status : undefined
}

export interface ProposeAdminChangeParams {
  /** ONE engine instance for the propose and the promotion probe (openAuthority returns a fresh one per call). */
  authorityEngine: Pick<IAuthorityEngine, 'proposeAdmin'>
  change: AdminChangeDraft
  signerUserId: string
  sign: SignCallback
}

/**
 * Sign and propose the change as built. `refused` means the proposal was recorded but its promotion was
 * refused; `outcome` is the engine's promotion status (`promoted`, `awaiting-co-signers`, ...).
 */
export async function proposeAdminChange(params: ProposeAdminChangeParams): Promise<{ refused: boolean, outcome: string | undefined }> {
  await params.authorityEngine.proposeAdmin(
    {
      proposed: {
        officers: params.change.officers,
        effectiveAt: params.change.effectiveAt,
        thresholdPolicies: params.change.thresholdPolicies
      },
      signers: [params.signerUserId]
    },
    params.sign
  )
  return { refused: promotionWasRefused(params.authorityEngine), outcome: promotionOutcomeStatus(params.authorityEngine) }
}

const RAD = 'rad' as Scope

/** A pending change may be cancelled by a current officer holding 'rad'. */
export function canCancelAdminChange(pending: PendingAdminChange | undefined, currentOfficers: readonly Officer[] | undefined, userId: string | undefined): boolean {
  return pending !== undefined && userId !== undefined && (currentOfficers ?? []).some((o) => o.userId === userId && (o.scopes ?? []).includes(RAD))
}

export interface CancelAdminChangeParams {
  authorityEngine: Pick<IAuthorityEngine, 'cancelAdminChange'>
  effectiveAt: string
  userId: string
  sign: SignCallback
}

/** Sign a cancellation of the pending change at `effectiveAt`. The engine is the authority on who may. */
export async function cancelAdminChange(params: CancelAdminChangeParams): Promise<void> {
  await params.authorityEngine.cancelAdminChange({ effectiveAt: params.effectiveAt, userId: params.userId }, params.sign)
}
