// `vt officer admin`: the authority's administration as the officer screens read it: this peer's user
// id prefix, the current officers and thresholds, the pending change (if any), the accepted officer
// invitees not yet on the roster (the "Add Administrator" list), and whether this peer may cancel the
// pending change (the shared `canCancelAdminChange`). Ids are 8-char prefixes. A read.

import type { OfficerSelection, ThresholdPolicy } from '@votetorrent/vote-core'
import { canCancelAdminChange } from '@votetorrent/workflows/authority'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { id8, officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, pickArgs, startedNow } from './election-deps.js'

const ALLOWED = ['network']

const thresholdsOf = (policies: readonly ThresholdPolicy[] | undefined): Record<string, number> =>
  Object.fromEntries((policies ?? []).map((p) => [p.policy, p.threshold]))

const selectionView = (s: OfficerSelection): Record<string, unknown> =>
  s.existing
    ? { id8: id8(s.existing.userId), title: s.existing.title, scopes: s.existing.scopes }
    : { id8: null, name: s.init?.name ?? null, title: s.init?.title ?? null, scopes: s.init?.scopes ?? [] }

/** The officer's display name, as OfficerDetailsScreen reads it (`getUser` -> `getSummary`); null when unreadable. */
async function officerName(network: { getUser(id: string): Promise<{ getSummary(): Promise<{ name?: string } | undefined> } | undefined> }, userId: string): Promise<string | null> {
  try {
    return (await (await network.getUser(userId))?.getSummary())?.name ?? null
  } catch {
    return null
  }
}

export async function runAdmin(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const authority = await net.openAuthority()
  const details = await authority.getAdminDetails()
  const me = (await deps.user())?.id
  const currentIds = new Set(details.admin.officers.map((o) => o.userId))
  const invitees = (await net.invitations.getAcceptedOfficerInvitees()).filter((i) => !currentIds.has(i.userId))
  return {
    me8: me === undefined ? null : id8(me),
    authorityId8: id8(net.authorityId),
    officers: await Promise.all(details.admin.officers.map(async (o) => ({ id8: id8(o.userId), name: await officerName(net.network, o.userId), title: o.title, scopes: o.scopes }))),
    thresholds: thresholdsOf(details.admin.thresholdPolicies),
    pending: details.pending
      ? { effectiveAt: details.pending.effectiveAt, officers: details.pending.officers.map(selectionView), thresholds: thresholdsOf(details.pending.thresholdPolicies) }
      : null,
    invitees: invitees.map((i) => ({ id8: id8(i.userId), name: i.name })),
    canCancel: canCancelAdminChange(details.pending, details.admin.officers, me),
    ms: elapsedMs(t0)
  }
}

export default async function admin(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runAdmin(officerAdminDeps(ctx), args)
}
