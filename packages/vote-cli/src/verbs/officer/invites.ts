// `vt officer invites`: the authority's invitations as PendingInvitationsSection and the authority
// detail screen read them: the live officer ('of') slots by Cid (`getPendingInviteCids` +
// `getOfficerInvite`), and every authority ('au') invite with its answer state. A read.

import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, pickArgs, startedNow } from './election-deps.js'

const ALLOWED = ['network']

export async function runInvites(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const authority = await net.openAuthority()
  const officer: Array<Record<string, unknown>> = []
  for (const slot of await authority.getPendingInviteCids()) {
    const status = await net.invitations.getOfficerInvite(slot)
    officer.push({ slot, name: status?.invite.name ?? null, title: status?.invite.title ?? null, answered: status?.result !== undefined })
  }
  const authorityInvites = (await authority.getAuthorityInvites()).map((s) => ({
    name: s.invite.name,
    answered: s.result !== undefined,
    accepted: s.result?.isAccepted ?? null
  }))
  return { officer, authority: authorityInvites, ms: elapsedMs(t0) }
}

export default async function invites(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runInvites(officerAdminDeps(ctx), args)
}
