// The voter RECEIPT and ELIGIBILITY verbs (VoteReceiptScreen, ReviewSubmitScreen's eligibility gate),
// over the shared @votetorrent/workflows/voter `createVoteReceiptReader` (built by the same CLI vote-record
// ports `cast` uses) and `evaluateVoteEligibility`. The phone's biometric unwrap of the vote record is
// the token-gated file-vault unwrap.
//   `receipt`      approval-class: load the saved vote for `--election` and reveal it; the revealed
//                  selections go ONLY into a create-once 0600 `--out-file`; the reply carries the state
//   `eligibility`  approval-class (the producer is resolved as on a phone): whether this voter may vote
//                  in the current election now with the selections `cast` would send (`--choice-index`,
//                  default 0, or a `--selections-file`), and why not, without casting anything

import { evaluateVoteEligibility, readVoteContext, registrationFormFields, type RegistrationFieldPolicyRow } from '@votetorrent/workflows/voter'
import type { AttestationProducer } from '@votetorrent/workflows/platform'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import { writeSecretFile } from '../../network/network-verb-support.js'
import { CLI_VOTE_PROMPT, createCliVoteRecordPorts, createRedactingVoteSendDebug } from '../../voter/vote-record-seams.js'
import { CHOICE_INDEX_MAX, readSelectionsFile, requireElectionArg, selectionsForChoiceIndex } from './cast.js'
import { assertVoterTestParty, bindVoteVerb, elapsedMs, pickVoterArgs, requireVoterNetworkArg, startedNow, VoterVerbRefusal, type VoterVoteDeps } from './voter-deps.js'

const ELECTION_RE = /^[A-Za-z0-9._-]{1,128}$/

export async function runReceipt(deps: VoterVoteDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network', 'election', 'outFile', ...CALL_APPROVAL_ARG_KEYS])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  if (typeof a.election !== 'string' || !ELECTION_RE.test(a.election)) throw new VoterVerbRefusal('election-required' as never)
  if (typeof a.outFile !== 'string') throw new VoterVerbRefusal('out-file-required' as never)
  const electionId = a.election
  const outFile = a.outFile
  return withCallApproval(args, async (approval) => {
    const { getEngine } = await deps.openNetwork(network)
    // The current revision decides saved vs stale; an unreadable election leaves it unknown (null).
    let revision: number | null = null
    try {
      const context = await (deps.readContext ?? readVoteContext)({ getEngine }, deps.now())
      if (context.electionId === electionId) revision = context.revision
    } catch {
      revision = null
    }
    const ports = createCliVoteRecordPorts({ kv: deps.kv, keys: deps.keys, approval, debug: createRedactingVoteSendDebug(deps) })
    const load = await ports.receipt.loadVoteReceipt(electionId, revision)
    if (load.kind !== 'saved' && load.kind !== 'stale') return { electionId, state: load.kind, ms: elapsedMs(t0) }
    const reveal = await ports.receipt.revealVoteReceipt(electionId, load.envelope, CLI_VOTE_PROMPT)
    if (reveal.kind !== 'ok') return { electionId, state: load.kind, reveal: reveal.kind, ms: elapsedMs(t0) }
    for (const v of reveal.record.votes) deps.secrets.add(v.nonce, { windows: true })
    deps.secrets.add(reveal.record.voter.signature, { windows: true })
    const text = JSON.stringify(reveal.record.votes.map((v) => ({ ballotId: v.ballotId, answers: v.answers.map((an) => ({ questionCode: an.questionCode, optionCodes: [...an.optionCodes] })) })))
    deps.secrets.add(text, { windows: true })
    writeSecretFile(outFile, text)
    return { electionId, state: load.kind, reveal: 'ok', ballots: reveal.record.votes.length, outFile, ms: elapsedMs(t0) }
  })
}

export async function runEligibility(deps: VoterVoteDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network', 'choiceIndex', 'selectionsFile', ...CALL_APPROVAL_ARG_KEYS])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  if (a.choiceIndex !== undefined && a.selectionsFile !== undefined) throw new VoterVerbRefusal('selection-ambiguous')
  if (a.choiceIndex !== undefined && (typeof a.choiceIndex !== 'string' || !/^\d{1,2}$/.test(a.choiceIndex) || Number(a.choiceIndex) > CHOICE_INDEX_MAX)) throw new VoterVerbRefusal('choice-index-invalid')
  const fileSelections = a.selectionsFile === undefined ? undefined : readSelectionsFile(a.selectionsFile)
  return withCallApproval(args, async (approval) => {
    const { getEngine } = await deps.openNetwork(network)
    const context = await (deps.readContext ?? readVoteContext)({ getEngine }, deps.now())
    const selectionMap = fileSelections ?? selectionsForChoiceIndex(context, a.choiceIndex === undefined ? 0 : Number(a.choiceIndex))
    const producer = await deps.producer(approval)
    const ports = createCliVoteRecordPorts({ kv: deps.kv, keys: deps.keys, approval, debug: createRedactingVoteSendDebug(deps) })
    const result = await evaluateVoteEligibility(
      { getEngine, nowMs: deps.now(), selectionMap, readContext: async () => context },
      {
        resolveVoteSigningProducer: (override?: AttestationProducer) => {
          if (override !== undefined) throw new TypeError('producer override refused')
          return producer
        },
        recordStore: ports.store,
        recordVault: ports.vault
      }
    )
    return result.eligible
      ? { eligible: true, ms: elapsedMs(t0) }
      : { eligible: false, reason: result.reason, lifecycleState: result.lifecycleState, ms: elapsedMs(t0) }
  })
}

/**
 * `vt voter registration-fields --network H --election E`: the registration form this election asks for, from its
 * ElectionRegistrationField policy, through the shared registrationFormFields (the Voter registration screens'
 * form). Field names, kinds, tiers and requirement only; no answers. An election with no policy gets the
 * default form (`defaulted: true`).
 */
export async function runRegistrationFields(deps: VoterVoteDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network', 'election'])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  const electionId = requireElectionArg(a)
  const { getEngine } = await deps.openNetwork(network)
  const engine = await getEngine<{ getElectionRegistrationFields(electionId: string): Promise<RegistrationFieldPolicyRow[]> }>('registration')
  const policy = await engine.getElectionRegistrationFields(electionId)
  const fields = registrationFormFields(policy)
  return {
    electionId,
    policyRows: policy.length,
    defaulted: policy.length === 0,
    fields: fields.map((f) => ({ fieldName: f.fieldName, kind: f.kind, tier: f.tier, required: f.required })),
    ms: elapsedMs(t0)
  }
}

export const VOTER_RECEIPT_VERBS = Object.freeze({
  receipt: bindVoteVerb(runReceipt),
  eligibility: bindVoteVerb(runEligibility),
  'registration-fields': bindVoteVerb(runRegistrationFields)
})
