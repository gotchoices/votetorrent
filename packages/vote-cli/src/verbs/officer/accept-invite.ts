// `vt officer accept-invite`: answer an officer ('of') or authority ('au') invitation from a share file,
// through the shared `answerOfficerInvite` / `answerAuthorityInvite` (the invitation screens' respond).
// The share is read from a 0600 file only and registered as a secret. Not approval-class: the answer is
// signed with the invite's own one-time key, and an officer accept carries this peer's user id, name and
// current signing key (66.1-07) with no officer signature, exactly as on a phone. `--decline` answers no.

import { answerAuthorityInvite, answerOfficerInvite, officerAcceptProvisioningFrom } from '@votetorrent/workflows/authority'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'

const ALLOWED = ['network', 'kind', 'shareFile', 'decline', 'lookupTimeoutMs']
const MS_RE = /^\d{1,6}$/

export async function runAcceptInvite(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  if (a.kind !== 'officer' && a.kind !== 'authority') refuse('kind-invalid')
  if (a.decline !== undefined && a.decline !== true) refuse('bad-arg')
  if (a.lookupTimeoutMs !== undefined && (typeof a.lookupTimeoutMs !== 'string' || !MS_RE.test(a.lookupTimeoutMs))) refuse('bad-arg')
  const lookupTimeoutMs = a.lookupTimeoutMs === undefined ? undefined : Number(a.lookupTimeoutMs)
  const accept = a.decline !== true
  const shareText = deps.readSecret(a.shareFile)
  return serializeOfficerWrite(deps.writeKey, async () => {
    const net = await deps.openNetwork(a.network)
    if (a.kind === 'officer') {
      await answerOfficerInvite({
        invitations: net.invitations,
        shareText,
        accept,
        provisioning: async () => officerAcceptProvisioningFrom(await deps.user()),
        lookupTimeoutMs
      })
    } else {
      await answerAuthorityInvite({ invitations: net.invitations, shareText, accept, lookupTimeoutMs })
    }
    return { kind: a.kind, accepted: accept, ms: elapsedMs(t0) }
  })
}

export default async function acceptInvite(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runAcceptInvite(officerAdminDeps(ctx), args)
}
