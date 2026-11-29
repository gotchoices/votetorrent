// `vt officer tasks`: the officer's signature-task inbox, the same population TasksScreen renders and
// useTaskCount counts (the shared `loadRenderableSignatureTasks`: no 'registrant' task, no unreachable
// session). Each task is named by the shared `signatureTaskKey`, the name `vt officer task-sign --task`
// takes. A read: no token, no write.

import { loadRenderableSignatureTasks, signatureTaskKey } from '@votetorrent/workflows/authority'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, pickArgs, startedNow } from './election-deps.js'

const ALLOWED = ['network']

export async function runTasks(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ALLOWED)
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const all = await net.tasksEngine.getRequestedSignatures(true)
  const renderable = await loadRenderableSignatureTasks(net.tasksEngine, all)
  return {
    tasks: renderable.map(({ task, status }) => ({
      key: signatureTaskKey(task),
      signatureType: task.signatureType,
      threshold: status?.threshold ?? null,
      signatures: status?.signatures ?? null,
      openTasks: status?.openTasks ?? null,
      reached: status?.reached ?? null
    })),
    hidden: all.length - renderable.length,
    ms: elapsedMs(t0)
  }
}

export default async function tasks(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  return runTasks(officerAdminDeps(ctx), args)
}
