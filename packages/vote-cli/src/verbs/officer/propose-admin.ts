// `vt officer propose-admin`: propose one administration change through the shared admin-change module
// (EditOfficerScreen and ProposedAdministrationScreen): built from the CURRENT administration, refused
// while another change is pending, its effective time taken once and signed as built. Exactly one of:
//   --add <id8> --title T [--scopes a,b]   add an accepted officer invitee (the roster prefix from `admin`)
//   --edit <id8> --title T --scopes a,b    change a current officer's title and scopes
//   --remove <id8>                         drop a current officer
//   --threshold scope=n[,scope=n]          change threshold policies only (1..officer count)
// `--threshold` may also accompany add/edit/remove. `--delay-ms N` (0..ADMIN_CHANGE_DELAY_MS) shortens the
// pending window for a test run; every write here already refuses the production party. Approval-class.
// A proposal whose promotion the engine refused is `admin-change-not-applied`.

import { ADMIN_CHANGE_DELAY_MS, type OfficerSelection, type Scope } from '@votetorrent/vote-core'
import {
  ADMIN_SCOPE_ORDER,
  addAcceptedOfficerToRoster,
  beginAdminChange,
  editOfficerInRoster,
  proposeAdminChange,
  removeOfficerFromRoster,
  seedAdminThresholds,
  thresholdPoliciesFrom
} from '@votetorrent/workflows/authority'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { id8, listArg, matchId8, officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'
import { PERSON_TEXT_RE, parseScopes } from './invite-officer.js'

const ALLOWED = ['network', 'add', 'edit', 'remove', 'title', 'scopes', 'threshold', 'delayMs', ...CALL_APPROVAL_ARG_KEYS]
const THRESHOLD_RE = /^([a-z]{2,3})=(\d{1,3})$/
const DELAY_RE = /^\d{1,9}$/

/** `scope=n` pairs; every scope one of the nine, every n an integer. Range is checked against the roster later. */
export function parseThresholds(v: unknown): Record<string, number> | undefined {
  if (v === undefined) return undefined
  const out: Record<string, number> = {}
  const list = listArg(v)
  if (list.length === 0) refuse('threshold-invalid')
  for (const item of list) {
    const m = THRESHOLD_RE.exec(item)
    if (m === null || !ADMIN_SCOPE_ORDER.includes(m[1] as Scope)) refuse('threshold-invalid')
    out[m[1]!] = Number(m[2])
  }
  return out
}

export async function runProposeAdmin(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  const modes = (['add', 'edit', 'remove'] as const).filter((k) => a[k] !== undefined)
  if (modes.length > 1) refuse('change-ambiguous')
  const overrides = parseThresholds(a.threshold)
  if (modes.length === 0 && overrides === undefined) refuse('change-required')
  const mode = modes[0]
  if ((mode === 'add' || mode === 'edit') && (typeof a.title !== 'string' || !PERSON_TEXT_RE.test(a.title))) refuse('title-required')
  if (mode === 'edit' && a.scopes === undefined) refuse('scopes-required')
  if ((mode === undefined || mode === 'remove') && (a.title !== undefined || a.scopes !== undefined)) refuse('bad-arg')
  const scopes = mode === 'add' || mode === 'edit' ? parseScopes(a.scopes) : []
  let delayMs: number | undefined
  if (a.delayMs !== undefined) {
    if (typeof a.delayMs !== 'string' || !DELAY_RE.test(a.delayMs) || Number(a.delayMs) > ADMIN_CHANGE_DELAY_MS) refuse('delay-invalid')
    delayMs = Number(a.delayMs)
  }
  const title = typeof a.title === 'string' ? a.title : ''

  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const net = await deps.openNetwork(a.network)
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const authorityEngine = await net.openAuthority()
    const before = await authorityEngine.getAdminDetails()
    if (before.pending) refuse('admin-change-pending')
    const build = async (officers: OfficerSelection[]): Promise<OfficerSelection[]> => {
      const ids = officers.flatMap((s) => (s.existing ? [s.existing.userId] : []))
      if (mode === 'remove') return removeOfficerFromRoster(officers, matchId8(ids, a.remove, 'officer'))
      if (mode === 'edit') return editOfficerInRoster(officers, matchId8(ids, a.edit, 'officer'), title, scopes)
      if (mode === 'add') {
        const accepted = await net.invitations.getAcceptedOfficerInvitees()
        const eligible = accepted.filter((i) => !ids.includes(i.userId)).map((i) => i.userId)
        const userId = matchId8(eligible, a.add, 'invitee')
        return addAcceptedOfficerToRoster({ invitations: net.invitations, officers, inviteeUserId: userId, authorityId: net.authorityId, title, scopes })
      }
      return officers
    }
    let thresholdPolicies
    if (overrides !== undefined) {
      const officerCount = before.admin.officers.length + (mode === 'add' ? 1 : mode === 'remove' ? -1 : 0)
      const max = Math.max(1, officerCount)
      for (const n of Object.values(overrides)) if (n < 1 || n > max) refuse('threshold-invalid')
      thresholdPolicies = thresholdPoliciesFrom({ ...seedAdminThresholds(before.admin.thresholdPolicies, officerCount), ...overrides })
    }
    const begun = await beginAdminChange({ authorityEngine, build, thresholdPolicies, nowMs: deps.now(), delayMs })
    if (begun.status === 'pending') refuse('admin-change-pending')
    const { refused, outcome } = await proposeAdminChange({
      authorityEngine,
      change: begun.change,
      signerUserId: deps.officer.userId,
      sign: await signer.createSigner()
    })
    if (refused) refuse('admin-change-not-applied')
    return {
      effectiveAt: begun.change.effectiveAt,
      outcome: outcome ?? null,
      officers: begun.change.officers.map((s) => (s.existing ? id8(s.existing.userId) : null)),
      thresholds: Object.fromEntries(begun.change.thresholdPolicies.map((p) => [p.policy, p.threshold])),
      signatures: signer.signatures(),
      ms: elapsedMs(t0)
    }
  }))
}

export default async function proposeAdmin(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runProposeAdmin(officerAdminDeps(ctx), args)
}
