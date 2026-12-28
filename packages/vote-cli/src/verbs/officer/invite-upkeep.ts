// `vt officer resend-invite` and `vt officer cancel-invite`: the authority detail screen's two unsigned
// officer-invite actions (`resendInvite` returns the new live head Cid; `cancelInvite` withdraws the
// slot). The slot must be one of this authority's live officer slots. Neither takes a token: the app
// shows no signing prompt for them, so a token key here is `bad-arg`. Cancelling also withdraws the unused
// owner grant that went out with the invitation (the shared `cancelOfficerInvite`, as in the app).

import { cancelOfficerInvite, type OwnerGrantWithdrawNode } from '@votetorrent/workflows/authority'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { SLOT_CID_RE, officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'

const ALLOWED = ['network', 'slot']

async function liveSlot(deps: OfficerAdminDeps, args: Record<string, unknown>) {
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  if (typeof a.slot !== 'string' || !SLOT_CID_RE.test(a.slot)) refuse('slot-required')
  const net = await deps.openNetwork(a.network)
  const authority = await net.openAuthority()
  if (!(await authority.getPendingInviteCids()).includes(a.slot)) refuse('slot-unknown')
  return { authority, invitations: net.invitations, slot: a.slot }
}

export async function runResendInvite(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { authority, slot } = await liveSlot(deps, args)
    const next = await authority.resendInvite(slot)
    return { slot: next, previous: slot, ms: elapsedMs(t0) }
  })
}

export async function runCancelInvite(deps: OfficerAdminDeps, args: Record<string, unknown>, node: OwnerGrantWithdrawNode | null = null): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { authority, invitations, slot } = await liveSlot(deps, args)
    const { grantsWithdrawn, grantsLeft } = await cancelOfficerInvite({ authorityEngine: authority, invitations, slotCid: slot, node })
    return { slot, cancelled: true, grantsWithdrawn, grantsLeft, ms: elapsedMs(t0) }
  })
}

export async function resendInvite(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runResendInvite(officerAdminDeps(ctx), args)
}

export async function cancelInvite(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runCancelInvite(officerAdminDeps(ctx), args, ctx.built.ownerNode as unknown as OwnerGrantWithdrawNode | null)
}
