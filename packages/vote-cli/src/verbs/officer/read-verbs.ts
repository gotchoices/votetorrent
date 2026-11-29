// The officer READ verbs for the screens that only read (ElectionDetailsScreen and its keyholder cards,
// UserDetailsScreen's history, the registrant detail's disclosure preview, AssociationRequestStatusScreen).
//   `election`              read: one election's details, ballots and each ballot's confirmation state
//   `user-history`          read: this officer's user event history (event, time; never a signature)
//   `disclosure-preview`    read: what a registrant's selective tier discloses to `--audience` for
//                           `--election` (the values go ONLY to a 0600 `--out-file`)
//   `association-requests`  read: the authority's association requests (`--status`), device keys by tail

import type { IAssociationEngine, IElectionEngine, IRegistrationEngine, AssociationRequestStatus } from '@votetorrent/vote-core'
import { ElectionsEngine } from '@votetorrent/vote-engine/rn'
import { writeSecretFile, type OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, pickArgs, refuse, startedNow } from './election-deps.js'
import { assertIntakeTestParty, bindIntakeVerb, pickIntakeArgs, requireAuthorityArg, requireNetworkArg, type IntakeDeps } from './intake-deps.js'

const ELECTION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const ID_RE = /^[A-Za-z0-9._:-]{8,128}$/

export async function runElection(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'election'])
  assertTestParty(deps.partyId)
  if (typeof a.election !== 'string' || !ELECTION_ID_RE.test(a.election)) refuse('election-required')
  const net = await deps.openNetwork(a.network)
  const elections = new ElectionsEngine(net.est)
  if (!(await elections.getElections()).some((e) => e.id === a.election)) refuse('election-unknown')
  const election = (await elections.openElection(a.election)) as IElectionEngine
  const details = await election.getElectionDetails()
  const ballots: Array<{ id: string, locked: boolean, confirmed: boolean }> = []
  for (const b of await election.getBallots()) {
    const state = await election.getBallotConfirmationState(b.id)
    ballots.push({ id: b.id, locked: state.locked, confirmed: state.confirmed })
  }
  return {
    electionId: details.election.id,
    title: details.election.title,
    type: details.election.type,
    revision: details.current.revision,
    keyholders: details.current.keyholders.map((k) => (k as { invite?: { name?: string } }).invite?.name ?? null),
    keyholderThreshold: details.current.keyholderThreshold,
    timeline: details.current.timeline,
    ballots,
    ms: elapsedMs(t0)
  }
}

export async function runUserHistory(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const user = await net.network.getCurrentUser()
  if (user === undefined) refuse('user-unknown')
  const events: Array<{ event: string, timestamp: unknown }> = []
  for await (const h of user.getHistory(deps.officer.userId, false)) {
    events.push({ event: String(h.event), timestamp: h.timestamp })
    if (events.length >= 200) break
  }
  return { events, ms: elapsedMs(t0) }
}

function intakeBase(deps: IntakeDeps, args: Record<string, unknown>, extra: readonly string[]) {
  const a = pickIntakeArgs(args, ['network', 'authority', ...extra])
  assertIntakeTestParty(deps.partyId)
  requireNetworkArg(a)
  requireAuthorityArg(a)
  return a
}

export async function runDisclosurePreview(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = intakeBase(deps, args, ['registrant', 'election', 'audience', 'outFile'])
  if (typeof a.registrant !== 'string' || !ID_RE.test(a.registrant)) refuse('registrant-required')
  if (typeof a.election !== 'string' || !ELECTION_ID_RE.test(a.election)) refuse('election-required')
  if (a.audience !== 'district' && a.audience !== 'everyone') refuse('audience-invalid')
  if (typeof a.outFile !== 'string') refuse('out-file-required')
  await deps.open()
  const registration = await deps.getEngine<IRegistrationEngine>('registration')
  const disclosed = await registration.getDisclosedSelective(a.election, a.registrant, a.audience)
  writeSecretFile(a.outFile, JSON.stringify(disclosed))
  const fields = disclosed === null ? 0 : Object.keys((disclosed as unknown as { fields?: Record<string, unknown> }).fields ?? disclosed).length
  return { registrantId: a.registrant, audience: a.audience, disclosed: disclosed !== null, fields, outFile: a.outFile, ms: elapsedMs(t0) }
}

export async function runAssociationRequests(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = intakeBase(deps, args, ['status'])
  if (a.status !== undefined && (typeof a.status !== 'string' || !/^[a-z]$/.test(a.status))) refuse('status-invalid')
  const net = await deps.open()
  const association = await deps.getEngine<IAssociationEngine>('association')
  const rows = await association.listAssociationRequests(net.authorityId, a.status as AssociationRequestStatus | undefined, { limit: 100 })
  return {
    requests: rows.map((r) => ({ requestId: r.requestId, registrantId: r.registrantId, deviceKey8: r.deviceKey.slice(-8), status: r.status, submittedAt: r.submittedAt, decidedAt: r.decidedAt ?? null })),
    ms: elapsedMs(t0)
  }
}

const bind = (run: (deps: OfficerAdminDeps, args: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
  async (ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> => run(officerAdminDeps(ctx), args)

export const OFFICER_READ_VERBS = Object.freeze({
  election: bind(runElection),
  'user-history': bind(runUserHistory),
  'disclosure-preview': bindIntakeVerb(runDisclosurePreview),
  'association-requests': bindIntakeVerb(runAssociationRequests)
})
