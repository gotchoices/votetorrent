// `vt officer serving-pass` (schema version 5, doc/design/automatic-device-approvals.md): one pass of a
// daemon that serves its network's authority with its own key recorded. It imports the staged
// device-change requests and answers, then runs the automatic re-association pass signed with the
// daemon's peer key: no approval token, no officer signature. The Authority app's ServingPhoneApprovals
// runs the same shared pass (`runServingPhonePass`) every few minutes. Refused when the daemon has no
// node or no peer key; a pass the schema refuses (manual policy, a 'vrg' threshold above 1, a removed
// phone) changes nothing and replies its counts. The reply holds counts only, never an id.
import { createPhonePeerSigner, ownPeerId, readPeerSigningPublicKey, runServingPhonePass } from '@votetorrent/workflows/authority'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { intakeDepsFor } from './intake-deps.js'
import { officerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, pickArgs, refuse, startedNow } from './election-deps.js'

export async function runServingPass(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'authority'])
  const admin = officerAdminDeps(ctx)
  assertTestParty(admin.partyId)
  const deps = intakeDepsFor(ctx, a)
  const { authorityId } = await deps.open()
  const self = ownPeerId(admin.node)
  if (self === undefined) refuse('node-unavailable')
  if ((await readPeerSigningPublicKey(deps.intakeVault)) === undefined) refuse('no-peer-key')
  const peerSign = await createPhonePeerSigner(deps.intakeVault, authorityId, self!)
  const result = await runServingPhonePass(authorityId, {
    getEngine: deps.getEngine as <T>(name: string) => Promise<T>,
    createTransports: (t) => deps.createTransports(t),
    resolveVault: () => deps.intakeVault,
    peerSign
  })
  return {
    imported: result.imported,
    pending: result.pending,
    errors: result.errorItemIds.length,
    // false when the automatic pass itself threw (its error is counted in errors, never shown)
    passRan: result.summary !== undefined,
    challengesIssued: result.summary?.challengesIssued ?? 0,
    associated: result.summary?.associated ?? 0,
    rejected: result.summary?.rejected ?? 0,
    awaitingReview: result.summary?.awaitingReview ?? 0,
    publishFailures: result.summary?.publishFailures ?? 0,
    ms: elapsedMs(t0)
  }
}
