// `vt officer tasks`: every approval waiting on the officer, the same population TasksScreen renders and
// useTaskCount counts:
//  - signature tasks through the shared `loadRenderableSignatureTasks` (registrations included: a
//    'registrant' task carries its request id, the one `vt officer approve --request` takes; one decided
//    or closed elsewhere, and any unreachable session, is hidden). Each is named by the shared
//    `signatureTaskKey`, the name `vt officer task-sign --task` takes.
//  - with `--authority` (the intake binding: network + 8-hex primary authority id), the device-change
//    requests waiting on this officer through the shared `loadDeviceRequestTasks`: every authority where it
//    holds 'vrg', read through a read-only peer review session as the inbox reads them. Request ids and
//    authority ids only; a registrant's name is PII and never leaves the daemon. Without `--authority`
//    the list is `null` (not read).
// A read: no token, no write.

import {
  loadDeviceRequestTasks,
  loadRenderableSignatureTasks,
  officerAuthoritiesWithScope,
  openPeerReviewSession,
  signatureTaskKey
} from '@votetorrent/workflows/authority'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, pickArgs, startedNow } from './election-deps.js'
import { intakeDepsFor } from './intake-deps.js'

const ALLOWED = ['network', 'authority']

export interface DeviceRequestRow {
  requestId: string
  authority8: string
}

/** Lists the device requests for the network's 'vrg' authorities; absent when no intake binding was named. */
export type DeviceRequestLister = (network: Awaited<ReturnType<OfficerAdminDeps['openNetwork']>>) => Promise<DeviceRequestRow[]>

export async function runTasks(deps: OfficerAdminDeps, args: Record<string, unknown>, listDeviceRequests?: DeviceRequestLister): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const all = await net.tasksEngine.getRequestedSignatures(true)
  const renderable = await loadRenderableSignatureTasks(net.tasksEngine, all)
  const deviceRequests = listDeviceRequests ? await listDeviceRequests(net) : null
  return {
    tasks: renderable.map(({ task, status }) => ({
      key: signatureTaskKey(task),
      signatureType: task.signatureType,
      ...(task.signatureType === 'registrant' ? { requestId: (task as { requestId?: string }).requestId ?? null } : {}),
      threshold: status?.threshold ?? null,
      signatures: status?.signatures ?? null,
      openTasks: status?.openTasks ?? null,
      reached: status?.reached ?? null
    })),
    deviceRequests,
    hidden: all.length - renderable.length,
    ms: elapsedMs(t0)
  }
}

/** The daemon's device-request lister over the intake binding the call names. */
export function deviceRequestLister(ctx: OfficerVerbContext, args: Record<string, unknown>, deps: OfficerAdminDeps): DeviceRequestLister {
  const intake = intakeDepsFor(ctx, { network: args.network, authority: args.authority })
  return async (net) => {
    await intake.open()
    const tasks = await loadDeviceRequestTasks({
      getEngine: intake.getEngine,
      openReviewSession: ({ authorityId, sign }) => openPeerReviewSession({
        getEngine: intake.getEngine,
        createPeerStagingTransports: (t) => intake.createTransports(t),
        authorityId,
        sign,
        resolveVault: () => intake.intakeVault
      }),
      vrgAuthorities: () => officerAuthoritiesWithScope(net.network, deps.officer.userId, 'vrg')
    })
    return tasks.map((t) => ({ requestId: t.requestId, authority8: t.authorityId.slice(0, 8) }))
  }
}

export default async function tasks(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const deps = officerAdminDeps(ctx)
  return runTasks(deps, args, args.authority === undefined ? undefined : deviceRequestLister(ctx, args, deps))
}
