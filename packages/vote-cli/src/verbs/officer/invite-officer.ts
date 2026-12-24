// `vt officer invite-officer`: mint and send an officer invitation through the shared
// `sendOfficerInvite` (AdministratorInvitationScreen's send). Approval-class: the invite is saved signed
// under 'rad'. The share text carries the one-time invite private key, so it goes ONLY into a create-once
// 0600 `--share-file` under a `secrets` dir (checked before any engine write) and is registered as a
// secret; the reply carries the path.

import { ADMIN_SCOPE_ORDER, FOUNDING_OFFICER_SCOPES, describeOwnerFailure, sendOfficerInvite, type SendOfficerInviteParams } from '@votetorrent/workflows/authority'
import type { Scope } from '@votetorrent/vote-core'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import { assertSecretTarget, type OfficerVerbContext } from '../../network/network-verb-support.js'
import { listArg, officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'

const ALLOWED = ['network', 'name', 'title', 'scopes', 'shareFile', 'ownerGrant', ...CALL_APPROVAL_ARG_KEYS]
export const PERSON_TEXT_RE = /^[\p{L}\p{N} .,'()&-]{1,80}$/u

/** A scope list from `--scopes a,b`; every entry must be one of the nine schema scopes. Absent = all nine. */
export function parseScopes(v: unknown): Scope[] {
  if (v === undefined) return [...FOUNDING_OFFICER_SCOPES]
  const list = listArg(v)
  if (list.length === 0 || list.some((s) => !ADMIN_SCOPE_ORDER.includes(s as Scope))) refuse('scopes-invalid')
  return [...new Set(list)] as Scope[]
}

/** The owner's node behind `--owner-grant`: the shared send mints the grant into the share. */
export type OfficerGrantMintNode = NonNullable<SendOfficerInviteParams['ownerGrantNode']>

/**
 * Officer cohorts: with `--owner-grant`, a 'vrg' invitation's share also carries a single-use cadre owner
 * grant, so the invitee can mint voter codes once it has accepted; the Authority app's switch is the same
 * call. Refused for an invitation without 'vrg', and on a peer with no owner slice, before any write.
 */
export async function runInviteOfficer(deps: OfficerAdminDeps, args: Record<string, unknown>, grantNode: OfficerGrantMintNode | null = null): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  if (typeof a.name !== 'string' || !PERSON_TEXT_RE.test(a.name)) refuse('name-required')
  if (typeof a.title !== 'string' || !PERSON_TEXT_RE.test(a.title)) refuse('title-required')
  const scopes = parseScopes(a.scopes)
  if (typeof a.shareFile !== 'string') refuse('share-file-required')
  const shareFile = assertSecretTarget(a.shareFile)
  if (a.ownerGrant !== undefined && a.ownerGrant !== true) refuse('bad-arg')
  if (a.ownerGrant === true) {
    if (!scopes.includes('vrg' as Scope)) refuse('grant-needs-vrg')
    if (grantNode === null) refuse('not-owner')
  }
  const ownerGrantNode = a.ownerGrant === true && grantNode !== null ? grantNode : undefined
  const name = a.name
  const title = a.title
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const net = await deps.openNetwork(a.network)
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const authorityEngine = await net.openAuthority()
    const sent = await sendOfficerInvite({ authorityEngine, init: { name, title, scopes }, sign: await signer.createSigner(), ownerGrantNode })
    deps.writeSecret(shareFile, sent.shareText)
    const grant = sent.ownerGrant === undefined
      ? {}
      : sent.ownerGrant.ok
        ? { ownerGrant: true, grantReach: sent.ownerGrant.reach, grantExpiresInMs: sent.ownerGrant.expiresInMs }
        : { ownerGrant: false, ownerGrantError: describeOwnerFailure(sent.ownerGrant.error) }
    return { shareFile, ...grant, scopes, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export default async function inviteOfficer(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runInviteOfficer(officerAdminDeps(ctx), args, ctx.built.ownerNode as unknown as OfficerGrantMintNode | null)
}
