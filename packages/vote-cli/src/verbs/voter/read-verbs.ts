// The voter READ verbs (TimelineScreen, KeyholdersScreen, the Settings "clear recent networks" row),
// over the same engine chain the screens walk: `elections` -> `getElections()` -> the shared
// `pickElectionId` -> `openElection` -> `getElectionDetails()`, then the shared `deriveTimeline`.
//   `election`         read: HomeScreen's election card (the shared `readVoterElection`)
//   `timeline`         read: the derived stage rows and the current stage (UTC, English labels)
//   `keyholders`       read: the election's keyholder seats and the released/total key counts
//   `forget-networks`  clear this peer's recent-networks list (the joined-network record is kept)

import type { IElectionsEngine, INetworksEngine } from '@votetorrent/vote-core'
import { deriveTimeline, pickElectionId, readVoterElection } from '@votetorrent/workflows/voter'
import type { VerbHandler } from '../../ctl/protocol.js'
import type { VerbContext } from '../../daemon/verb-context.js'
import { assertVoterTestParty, bindVoterVerb, elapsedMs, pickVoterArgs, requireVoterNetworkArg, startedNow, VoterVerbRefusal, type VoterDeps } from './voter-deps.js'

async function currentElection(deps: VoterDeps, network: string) {
  const opened = await deps.openVoterNetwork(network)
  const elections = await opened.getEngine<IElectionsEngine>('elections')
  const electionId = pickElectionId(await elections.getElections(), undefined)
  if (electionId === undefined) throw new VoterVerbRefusal('no-election')
  const engine = await elections.openElection(electionId)
  return { electionId, engine, details: await engine.getElectionDetails() }
}

export async function runTimeline(deps: VoterDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network'])
  assertVoterTestParty(deps.partyId)
  const { electionId, details } = await currentElection(deps, requireVoterNetworkArg(a))
  const view = deriveTimeline({
    timeline: details.current.timeline,
    now: deps.now(),
    timeZone: 'UTC',
    language: 'en',
    election: { ballotDeadline: details.election.ballotDeadline, date: details.election.date }
  })
  if (view.indeterminate) return { electionId, indeterminate: true, ms: elapsedMs(t0) }
  return { electionId, indeterminate: false, currentStageId: view.currentStageId, stages: view.rows.map((r) => (r as unknown as { id?: unknown }).id ?? null), conflicts: view.conflicts.length, ms: elapsedMs(t0) }
}

export async function runKeyholders(deps: VoterDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network'])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  const { electionId, details } = await currentElection(deps, network)
  const seats = details.current?.keyholders ?? []
  // The released/total counts come from the shared election read (the release engine's accepted count),
  // never the chain above; a failed read only costs the count, as on the screen.
  const opened = await deps.openVoterNetwork(network)
  const election = await readVoterElection({ getEngine: opened.getEngine }, deps.now()).catch(() => null)
  const total = election?.keysTotal ?? seats.length
  const released = election?.keysReleased === undefined ? null : Math.min(election.keysReleased, total)
  return { electionId, keyholders: seats.map((k) => ({ name: (k as { invite?: { name?: string } }).invite?.name ?? null })), released, total, ms: elapsedMs(t0) }
}

/** HomeScreen's read: the shared `readVoterElection` (title, lifecycle state, key counts). */
export async function runElection(deps: VoterDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network'])
  assertVoterTestParty(deps.partyId)
  const opened = await deps.openVoterNetwork(requireVoterNetworkArg(a))
  const e = await readVoterElection({ getEngine: opened.getEngine }, deps.now())
  const v = e as unknown as Record<string, unknown>
  return { id: v.id ?? null, title: v.title ?? null, state: v.state ?? v.lifecycleState ?? null, keysTotal: v.keysTotal ?? null, keysReleased: v.keysReleased ?? null, ms: elapsedMs(t0) }
}

export async function forgetNetworks(ctx: VerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  pickVoterArgs(args, [])
  assertVoterTestParty(ctx.partyId)
  await (ctx.engine() as unknown as Pick<INetworksEngine, 'clearRecentNetworks'>).clearRecentNetworks()
  return { cleared: true, ms: elapsedMs(t0) }
}

export const VOTER_READ_VERBS: Readonly<Record<string, VerbHandler<VerbContext>>> = Object.freeze({
  election: bindVoterVerb(runElection),
  timeline: bindVoterVerb(runTimeline),
  keyholders: bindVoterVerb(runKeyholders),
  'forget-networks': forgetNetworks
})
