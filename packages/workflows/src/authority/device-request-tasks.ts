/**
 * device-request-tasks.ts — device-change requests waiting on this officer, as Tasks-tab entries.
 *
 * Moved from the Authority app (screens/tasks/device-request-tasks.ts) so TasksScreen, useTaskCount
 * and `vt officer tasks` list the same population.
 *
 * administration.md: approvals are administrators' signatures, and the Tasks tab is where an officer
 * finds what waits on them. A device-change (re-association) request becomes a signature task only
 * when more than one officer must co-sign; at a threshold of 1 it is reachable only from the
 * Registration Inbox. This lists the pending ones for every authority where the officer holds 'vrg'
 * (the scope a device decision needs), read the same way the inbox's ReassociationQueueSection reads
 * them: a read-only peer review session per authority.
 *
 * Never throws: an authority whose roster, peer session or queue cannot be read contributes
 * nothing (the inbox still shows its queue and its error). Never logs: a registrant name is display
 * data with one destination, the card title.
 */
import type { IReassociationEngine } from '@votetorrent/vote-core'
import type { OfficerAuthority } from './authority-presence.js'
import {
  readOnlyReviewSign,
  reassociationRegistrantLabel,
  type DeviceSign,
  type PeerReviewDeps,
  type PeerReviewSession
} from './continuity-review.js'

export interface DeviceRequestTask {
  type: 'device-request'
  requestId: string
  authorityId: string
  authorityName: string
  /** The registrant the device would be associated with, as the inbox labels it. */
  registrantLabel: string
}

export interface DeviceRequestTaskDeps {
  getEngine: PeerReviewDeps['getEngine']
  /**
   * Opens a peer review session for one authority (`openPeerReviewSession` with the caller's
   * transports and vault). Absent when there is no peer network: then there is nothing to list.
   */
  openReviewSession?: (p: { authorityId: string, sign: DeviceSign }) => Promise<PeerReviewSession>
  /** The authorities where this officer holds 'vrg' (`officerAuthoritiesWithScope(..., 'vrg')`). */
  vrgAuthorities: () => Promise<OfficerAuthority[]>
}

export async function loadDeviceRequestTasks(deps: DeviceRequestTaskDeps): Promise<DeviceRequestTask[]> {
  const open = deps.openReviewSession
  if (!open) return []
  const out: DeviceRequestTask[] = []
  let authorities: OfficerAuthority[]
  try {
    authorities = await deps.vrgAuthorities()
  } catch {
    return []
  }
  for (const authority of authorities) {
    let session: PeerReviewSession | undefined
    try {
      session = await open({ authorityId: authority.id, sign: readOnlyReviewSign })
      const engine = await deps.getEngine<IReassociationEngine>('association')
      const reviews = await engine.listPendingReassociations(authority.id, session.association, session.opener)
      for (const review of reviews) {
        out.push({
          type: 'device-request',
          requestId: review.requestId,
          authorityId: authority.id,
          authorityName: authority.name,
          registrantLabel: reassociationRegistrantLabel(review)
        })
      }
    } catch {
      // No peer network, or the queue could not be read: nothing from this authority.
    } finally {
      if (session) await session.close().catch(() => undefined)
    }
  }
  return out
}
