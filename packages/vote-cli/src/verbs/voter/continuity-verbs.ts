// The voter CONTINUITY verbs (ContinueOnAnotherDeviceScreen, DeviceRetiredNotice, the registration-code
// card on ConfirmationScreen), over the shared @votetorrent/workflows/voter continuity.ts. The phone's
// biometric-gated identity key and its App Attest / Play Integrity key are replaced by the file vault's
// token-gated identity key and the token attestation producer (67-20), exactly as `register` does.
//   `registration-code`      approval-class, on the REGISTERED device: the shared availability check
//                            (registered, holder key matches, own staging); the code goes ONLY into a
//                            create-once 0600 `--code-file`
//   `reassociate`            approval-class, on the NEW device (joined, not registered): submit a
//                            re-association request with the code from a 0600 `--code-file` (or the
//                            identity fields of a 0600 JSON `--identity-file`), then advance it (answer
//                            the challenge with the token attestation) for up to the shared poll rounds
//   `reassociation-status`   read: the shared resume read (fresh | pending | approved)
//   `reassociate-advance`    approval-class: advance a pending request again (`--request`)
//   `device-retired`         read, on the OLD device: whether a completed re-association retired it

import { randomUUID } from 'node:crypto'
import {
  advanceReassociation,
  buildIdentityFallbackFields,
  buildReassociationRequestInit,
  resolveDeviceRetired,
  resolveReassociationResume,
  resolveRegistrationCodeAvailability,
  submitReassociationRequest,
  type ContinuityDeps,
  type IdentityFallbackInput,
  type ReassociationEvidenceInput,
  type VoterRequestTransports
} from '@votetorrent/workflows/voter'
import { readSecretSource, writeSecretFile } from '../../network/network-verb-support.js'
import { openVoterTransports } from './ceremony-step.js'
import {
  VoterVerbRefusal,
  assertVoterTestParty,
  bindVoterVerb,
  elapsedMs,
  pickVoterArgs,
  readVoterIdentity,
  requireVoterNetworkArg,
  startedNow,
  withVoterApproval,
  withVoterVerbLock,
  type VoterDeps
} from './voter-deps.js'

const TOKEN_KEYS = ['tokenFile', 'approvalToken'] as const
const REQUEST_RE = /^[A-Za-z0-9._:-]{8,128}$/
const isDeviceKeyAbsent = (err: unknown): boolean => (err as { code?: unknown } | null | undefined)?.code === 'DEVICE_KEY_ABSENT'

function refuse(code: string): never {
  throw new VoterVerbRefusal(code as never)
}

async function continuityDepsFor(deps: VoterDeps, network: string, getCurrentDeviceKey: () => Promise<{ publicKey: string }>): Promise<{ base: ContinuityDeps, authorityId: string, transports: VoterRequestTransports }> {
  const { opened, authorityId, transports } = await openVoterTransports(deps, network)
  const t = transports as unknown as VoterRequestTransports
  return { base: { getEngine: opened.getEngine, getCurrentDeviceKey, resolveTransports: async () => t }, authorityId, transports: t }
}

export async function runRegistrationCode(deps: VoterDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network', 'codeFile', ...TOKEN_KEYS])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  if (typeof a.codeFile !== 'string') refuse('code-file-required')
  const codeFile = a.codeFile
  return withVoterVerbLock(deps.lockKey, 'registration-code', () => withVoterApproval(deps, args, async ({ identity, deviceSign, producer }) => {
    const { base } = await continuityDepsFor(deps, network, () => producer.getCurrentDeviceKey())
    const availability = await resolveRegistrationCodeAvailability({
      ...base,
      getIdentityKey: async () => identity.key,
      createIdentitySigner: async () => deviceSign,
      isDeviceKeyAbsent
    })
    if (availability.kind !== 'available') {
      return { available: false, kind: availability.kind, reason: availability.kind === 'unavailable' ? availability.reason : null, ms: elapsedMs(t0) }
    }
    deps.secrets.add(availability.code, { windows: true })
    writeSecretFile(codeFile, availability.code)
    return { available: true, codeFile, ms: elapsedMs(t0) }
  }))
}

function evidenceFrom(deps: VoterDeps, a: Record<string, unknown>): ReassociationEvidenceInput {
  if ((a.codeFile === undefined) === (a.identityFile === undefined)) refuse('evidence-required')
  if (typeof a.codeFile === 'string') {
    const code = readSecretSource(a.codeFile)
    deps.secrets.add(code, { windows: true })
    return { kind: 'code', code }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readSecretSource(String(a.identityFile)))
  } catch {
    refuse('identity-file-invalid')
  }
  const keys: Array<keyof IdentityFallbackInput> = ['firstName', 'lastName', 'dob', 'email', 'phone', 'addressLine1', 'addressLine2', 'addressLine3']
  const p = (parsed ?? {}) as Record<string, unknown>
  const input = Object.fromEntries(keys.map((k) => [k, typeof p[k] === 'string' ? p[k] : ''])) as unknown as IdentityFallbackInput
  const fields = buildIdentityFallbackFields(input)
  for (const f of fields) deps.secrets.add(f.value)
  return { kind: 'identity', fields }
}

export async function runReassociate(deps: VoterDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network', 'codeFile', 'identityFile', 'election', ...TOKEN_KEYS])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  const electionId = typeof a.election === 'string' ? a.election : undefined
  const evidence = evidenceFrom(deps, a)
  return withVoterVerbLock(deps.lockKey, 'reassociate', () => withVoterApproval(deps, args, async ({ producer }) => {
    const { publicKey: deviceKey } = await producer.provisionDeviceKey()
    const { authorityId, transports } = await continuityDepsFor(deps, network, () => producer.getCurrentDeviceKey())
    const ceremony = { transports, producer, authorityId, electionId, deviceKey }
    const init = buildReassociationRequestInit({ id: randomUUID(), authorityId, deviceKey, electionId, submittedAt: new Date(deps.now()).toISOString() })
    const requestId = await submitReassociationRequest(ceremony, init, evidence)
    const progress = await advanceReassociation(ceremony, requestId, false)
    return { requestId, evidence: evidence.kind, progress, ms: elapsedMs(t0) }
  }))
}

export async function runReassociateAdvance(deps: VoterDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network', 'request', 'answered', 'election', ...TOKEN_KEYS])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  if (typeof a.request !== 'string' || !REQUEST_RE.test(a.request)) refuse('request-required')
  if (a.answered !== undefined && a.answered !== true) refuse('bad-arg')
  const requestId = a.request
  return withVoterVerbLock(deps.lockKey, 'reassociate-advance', () => withVoterApproval(deps, args, async ({ producer }) => {
    const { publicKey: deviceKey } = await producer.getCurrentDeviceKey()
    const { authorityId, transports } = await continuityDepsFor(deps, network, () => producer.getCurrentDeviceKey())
    const progress = await advanceReassociation({ transports, producer, authorityId, electionId: typeof a.election === 'string' ? a.election : undefined, deviceKey }, requestId, a.answered === true)
    return { requestId, progress, ms: elapsedMs(t0) }
  }))
}

export async function runReassociationStatus(deps: VoterDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network'])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  const producer = await deps.producerForRead()
  const { base } = await continuityDepsFor(deps, network, () => producer.getCurrentDeviceKey())
  const resume = await resolveReassociationResume(base)
  return { ...resume, ms: elapsedMs(t0) }
}

export async function runDeviceRetired(deps: VoterDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickVoterArgs(args, ['network'])
  assertVoterTestParty(deps.partyId)
  const network = requireVoterNetworkArg(a)
  const producer = await deps.producerForRead()
  const { base } = await continuityDepsFor(deps, network, () => producer.getCurrentDeviceKey())
  const retired = await resolveDeviceRetired({
    getEngine: base.getEngine,
    getCurrentDeviceKey: base.getCurrentDeviceKey,
    identityKeyState: async () => ((await readVoterIdentity(deps)) === null ? 'absent' : 'wrapped')
  })
  return { retired, ms: elapsedMs(t0) }
}

export const VOTER_CONTINUITY_VERBS = Object.freeze({
  'registration-code': bindVoterVerb(runRegistrationCode),
  reassociate: bindVoterVerb(runReassociate),
  'reassociate-advance': bindVoterVerb(runReassociateAdvance),
  'reassociation-status': bindVoterVerb(runReassociationStatus),
  'device-retired': bindVoterVerb(runDeviceRetired)
})

export const VOTER_CONTINUITY_VERB_NAMES: readonly string[] = Object.freeze(Object.keys(VOTER_CONTINUITY_VERBS))
