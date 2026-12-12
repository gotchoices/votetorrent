// The officer's sync state, the Authority app's sync chip ("Not shared: N"): how many of this peer's
// commits no other member holds yet. The same vote-engine CommitDurabilityTracker the app's
// CadreNodeProvider owns, attached to this daemon's cadre node on the first call (commits made before
// that are not counted, as an app restart forgets them too). Counts only; no ids.
//   `sync-status`   { attachedNow, unshared, unfollowed }

import { CommitDurabilityTracker } from '@votetorrent/vote-engine/rn'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { assertTestParty, elapsedMs, pickArgs, refuse, startedNow } from './election-deps.js'
import { officerAdminDeps } from './admin-deps.js'
import { runServingPass } from './serving-pass.js'

type TrackerSource = Parameters<CommitDurabilityTracker['attach']>[0]

/** One tracker per cadre node; the node object is the key. */
const trackers = new WeakMap<object, CommitDurabilityTracker>()

export async function runSyncStatus(ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  pickArgs(args, [])
  assertTestParty(officerAdminDeps(ctx).partyId)
  const node = ctx.built.ownerNode as unknown as (TrackerSource & object) | null
  if (node === null || typeof (node as { on?: unknown }).on !== 'function') refuse('node-unavailable')
  let tracker = trackers.get(node!)
  const attachedNow = tracker === undefined
  if (tracker === undefined) {
    tracker = new CommitDurabilityTracker()
    tracker.attach(node!)
    trackers.set(node!, tracker)
  }
  return { attachedNow, unshared: tracker.unsharedCount, unfollowed: tracker.unfollowedCount, ms: elapsedMs(t0) }
}

export const OFFICER_SYNC_VERBS = Object.freeze({
  'sync-status': async (ctx: OfficerVerbContext, args: Record<string, unknown>) => runSyncStatus(ctx, args),
  // Schema version 5: one serving-phone pass (automatic device changes, signed with this daemon's key).
  'serving-pass': async (ctx: OfficerVerbContext, args: Record<string, unknown>) => runServingPass(ctx, args)
})
