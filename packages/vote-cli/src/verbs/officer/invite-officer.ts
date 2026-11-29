// `vt officer invite-officer`: mint and send an officer invitation through the shared
// `sendOfficerInvite` (AdministratorInvitationScreen's send). Approval-class: the invite is saved signed
// under 'rad'. The share text carries the one-time invite private key, so it goes ONLY into a create-once
// 0600 `--share-file` under a `secrets` dir (checked before any engine write) and is registered as a
// secret; the reply carries the path.

import { ADMIN_SCOPE_ORDER, FOUNDING_OFFICER_SCOPES, sendOfficerInvite } from '@votetorrent/workflows/authority'
import type { Scope } from '@votetorrent/vote-core'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import { assertSecretTarget, type OfficerVerbContext } from '../../network/network-verb-support.js'
import { listArg, officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'

const ALLOWED = ['network', 'name', 'title', 'scopes', 'shareFile', ...CALL_APPROVAL_ARG_KEYS]
export const PERSON_TEXT_RE = /^[\p{L}\p{N} .,'()&-]{1,80}$/u

/** A scope list from `--scopes a,b`; every entry must be one of the nine schema scopes. Absent = all nine. */
export function parseScopes(v: unknown): Scope[] {
  if (v === undefined) return [...FOUNDING_OFFICER_SCOPES]
  const list = listArg(v)
  if (list.length === 0 || list.some((s) => !ADMIN_SCOPE_ORDER.includes(s as Scope))) refuse('scopes-invalid')
  return [...new Set(list)] as Scope[]
}

export async function runInviteOfficer(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  if (typeof a.name !== 'string' || !PERSON_TEXT_RE.test(a.name)) refuse('name-required')
  if (typeof a.title !== 'string' || !PERSON_TEXT_RE.test(a.title)) refuse('title-required')
  const scopes = parseScopes(a.scopes)
  if (typeof a.shareFile !== 'string') refuse('share-file-required')
  const shareFile = assertSecretTarget(a.shareFile)
  const name = a.name
  const title = a.title
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const net = await deps.openNetwork(a.network)
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const authorityEngine = await net.openAuthority()
    const { shareText } = await sendOfficerInvite({ authorityEngine, init: { name, title, scopes }, sign: await signer.createSigner() })
    deps.writeSecret(shareFile, shareText)
    return { shareFile, scopes, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export default async function inviteOfficer(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runInviteOfficer(officerAdminDeps(ctx), args)
}
