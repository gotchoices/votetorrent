// `vt officer invite-authority`: mint and send an authority invitation through the shared
// `sendAuthorityInvite` (AuthorityInvitationScreen's send). Approval-class: saved signed under 'iad'.
// The share goes only into a create-once 0600 `--share-file`, checked before any engine write.

import { sendAuthorityInvite } from '@votetorrent/workflows/authority'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import { assertSecretTarget, type OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'
import { PERSON_TEXT_RE } from './invite-officer.js'

const ALLOWED = ['network', 'name', 'shareFile', ...CALL_APPROVAL_ARG_KEYS]

export async function runInviteAuthority(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  if (typeof a.name !== 'string' || !PERSON_TEXT_RE.test(a.name)) refuse('name-required')
  if (typeof a.shareFile !== 'string') refuse('share-file-required')
  const shareFile = assertSecretTarget(a.shareFile)
  const name = a.name
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const net = await deps.openNetwork(a.network)
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const authorityEngine = await net.openAuthority()
    const { shareText } = await sendAuthorityInvite({ authorityEngine, name, sign: await signer.createSigner() })
    deps.writeSecret(shareFile, shareText)
    return { shareFile, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export default async function inviteAuthority(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runInviteAuthority(officerAdminDeps(ctx), args)
}
