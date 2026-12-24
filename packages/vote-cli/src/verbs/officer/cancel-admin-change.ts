// `vt officer cancel-admin-change`: sign a cancellation of the pending administration change through the
// shared `cancelAdminChange` (useAdminChangeCancel). The engine is the authority on who may cancel (a
// current 'rad' officer): this verb does not pre-check, so a refusal surfaces with the engine's own code
// (`admin-cancel-not-authorized`, `admin-cancel-not-pending`, ...). Approval-class.

import { cancelAdminChange } from '@votetorrent/workflows/authority'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'

const ALLOWED = ['network', ...CALL_APPROVAL_ARG_KEYS]

export async function runCancelAdminChange(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const net = await deps.openNetwork(a.network)
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const authorityEngine = await net.openAuthority()
    const details = await authorityEngine.getAdminDetails()
    if (!details.pending) refuse('admin-change-not-pending')
    await cancelAdminChange({ authorityEngine, effectiveAt: details.pending.effectiveAt, userId: deps.officer.userId, sign: await signer.createSigner() })
    return { cancelled: details.pending.effectiveAt, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export default async function cancelAdminChangeVerb(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runCancelAdminChange(officerAdminDeps(ctx), args)
}
