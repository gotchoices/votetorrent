/**
 * registration-update.ts: the Voter's "Update registration" as one Node-safe function,
 * `runRegistrationUpdate`. It changes the details of the registrant this phone already votes for, keeping
 * the registrant id, the phone's voting key and its association (user decision 2026-12-08).
 *
 * Unlike the registration ceremony it never provisions a key (on Android that replaces the voting key),
 * never mints a registrant id and never makes an association request:
 *   1. Read the phone's current P-256 voting key with `getCurrentDeviceKey` (read-only). None: the phone
 *      cannot update (`RegistrationUpdateUnavailableError('device-key-missing')`).
 *   2. Find the registrant that key is associated with, active at the joined network's authority, and its
 *      current detail commitments (the update's compare-and-swap base). None: 'not-registered'.
 *   3. Map the draft onto `RegisterInit` tiers by the election's registration policy, exactly as the
 *      ceremony does (missing required answers are refused before anything is signed).
 *   4. Mint a FRESH request id (the original request's id is the registrant id, so reusing it would collide
 *      in staging) and add the update claim. The device key signs the update proof digest
 *      (vote-engine `registrationUpdateProofDigest`): the biometric prompt of this flow, and the proof the
 *      officer's approval checks before applying anything.
 *   5. Submit the request, signed by the voter's identity key (`deviceSign`), then wait with no deadline for
 *      its decision notice ('a' applied, 'r' refused), ended only by the notice or `shouldStop()`; a failed
 *      read is retried (the ceremony's `pollForNotice`).
 *
 * The signed request is kept in the caller-owned `memory`, so Try Again re-submits it byte-identical (an
 * idempotent staging write) and never asks for the fingerprint again. It is not stored across a restart:
 * an update whose app was closed stays pending at the authority, and a new update made later is refused
 * as stale if the first is applied (or the first is, if the second is applied first).
 *
 * This module never holds key material and never logs: progress is reported only as closed-token events.
 */

import type { INetworkEngine, IAssociationEngine, IRegistrationEngine, RegisterInit, RegistrationRequestInit } from '@votetorrent/vote-core'
import { registrationUpdateProofDigest } from '@votetorrent/vote-engine/rn'
import type { AttestationProducer, SignCallback } from '../platform/index.js'
import { withBackgroundWork } from '../common/background-work.js'
import { buildRegistrationTiers, electionRegistrationForm, missingRequiredFields } from './registration-fields.js'
import {
  IGNORED_EXPIRATION_PLACEHOLDER,
  RegistrationMissingFieldsError,
  pollForNotice,
  throwIfCeremonyStopped,
} from './registration-ceremony.js'
import type { RegistrationCeremonyDraft, RegistrationCeremonyTransports } from './registration-ceremony.js'

/** Why this phone cannot make an update. Matched by `name` and `code`. */
export type RegistrationUpdateUnavailableCode = 'device-key-missing' | 'not-registered'

export class RegistrationUpdateUnavailableError extends Error {
  readonly code: RegistrationUpdateUnavailableCode
  constructor (code: RegistrationUpdateUnavailableCode) {
    super(code === 'device-key-missing' ? 'This phone has no voting key to update a registration with.' : 'This phone is not registered at this authority.')
    this.name = 'RegistrationUpdateUnavailableError'
    this.code = code
  }
}

/** The update's steps, as closed tokens. */
export type RegistrationUpdateStep =
  | 'election'
  | 'network'
  | 'transports'
  | 'device-key'
  | 'registrant'
  | 'device-sign'
  | 'update-submit'
  | 'decision-wait'

/** A progress event: closed tokens only (no id, key or detail can ride on one). */
export type RegistrationUpdateEvent =
  | { type: 'step'; step: RegistrationUpdateStep }
  | { type: 'milestone'; milestone: 'update-staged' }
  | { type: 'milestone'; milestone: 'decision-received'; status: string }

/** The caller-owned memory of one update attempt: the signed request, reused byte-identical on retry. */
export interface RegistrationUpdateMemory {
  electionId: string | null
  requestInit: RegistrationRequestInit | null
  staged: boolean
}

export function createRegistrationUpdateMemory (): RegistrationUpdateMemory {
  return { electionId: null, requestInit: null, staged: false }
}

export interface RegistrationUpdateDeps {
  getEngine: <T>(engineName: string, initParams?: unknown) => Promise<T>
  /** The voter's own identity; `activeKeys[0].key` is the requester key of the update request. */
  deviceUser: { activeKeys: ReadonlyArray<{ key: string }> }
  /** The voter's OWN secp256k1 identity signer (signs the request document), never an officer signer. */
  deviceSign: SignCallback
  /** `getCurrentDeviceKey` and `signDeviceKeyDigest` only: an update never provisions or produces. */
  producer: AttestationProducer
  memory: RegistrationUpdateMemory
  draft: RegistrationCeremonyDraft
  resolveElectionId: () => Promise<string | undefined>
  resolveTransports: (authorityId: string) => Promise<Pick<RegistrationCeremonyTransports, 'registrationRoute' | 'registrationTransport'> | undefined>
  trackSubmit?: <T>(actionKey: string, fn: () => Promise<T>) => Promise<T>
  onWaitReadError?: (err: unknown, consecutiveFailures: number) => void
  now: () => number
  sleep: (ms: number) => Promise<void>
  shouldStop: () => boolean
  onStep?: (event: RegistrationUpdateEvent) => void
}

export interface RegistrationUpdateOutcome {
  /** 'approved': the office applied the new details; 'rejected': it refused them. */
  outcome: 'approved' | 'rejected'
  /** The updated registrant (the same id as before the update). */
  registrantId: string
  /** The decision notice's reason, when it carried one. */
  reason?: string
}

/** The two "no usable key" codes of the read-only key lookup (platform/attestation.ts). */
function isDeviceKeyGone (err: unknown): boolean {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return code === 'DEVICE_KEY_ABSENT' || code === 'DEVICE_KEY_INVALIDATED'
}

function mintId (): string {
  return (globalThis as unknown as { crypto: { randomUUID(): string } }).crypto.randomUUID()
}

/** Runs steps 1-5 once, holding the `registration` background work (the wait goes on when the voter leaves). */
export async function runRegistrationUpdate (deps: RegistrationUpdateDeps): Promise<RegistrationUpdateOutcome> {
  return withBackgroundWork('registration', () => runRegistrationUpdateOnce(deps))
}

async function runRegistrationUpdateOnce (deps: RegistrationUpdateDeps): Promise<RegistrationUpdateOutcome> {
  const { getEngine, deviceUser, deviceSign, producer, memory, shouldStop } = deps
  const emit = (event: RegistrationUpdateEvent): void => {
    deps.onStep?.(event)
  }
  throwIfCeremonyStopped(shouldStop)
  const requesterKey = deviceUser.activeKeys[0]!.key

  emit({ type: 'step', step: 'election' })
  let electionId = memory.electionId
  if (electionId === null) {
    const resolved = await deps.resolveElectionId()
    throwIfCeremonyStopped(shouldStop)
    if (!resolved) {
      throw Object.assign(new Error('No election configured — cannot update the registration.'), { name: 'NoElectionConfiguredError' })
    }
    electionId = resolved
    memory.electionId = resolved
  }

  emit({ type: 'step', step: 'network' })
  const details = await (await getEngine<INetworkEngine>('network')).getDetails()
  throwIfCeremonyStopped(shouldStop)
  const authorityId = details.network.primaryAuthorityId

  emit({ type: 'step', step: 'transports' })
  const transports = await deps.resolveTransports(authorityId)
  throwIfCeremonyStopped(shouldStop)
  if (!transports) {
    throw new Error('Cannot reach the authority right now — please try again later.')
  }

  let requestInit = memory.requestInit
  if (requestInit === null || requestInit.authorityId !== authorityId) {
    memory.staged = false
    // (1) The phone's current voting key, read-only.
    emit({ type: 'step', step: 'device-key' })
    let deviceKey: string
    try {
      deviceKey = (await producer.getCurrentDeviceKey()).publicKey
    } catch (err) {
      if (isDeviceKeyGone(err)) throw new RegistrationUpdateUnavailableError('device-key-missing')
      throw err
    }
    throwIfCeremonyStopped(shouldStop)

    // (2) The registrant this key votes for at this authority, and its current commitments.
    emit({ type: 'step', step: 'registrant' })
    const association = await getEngine<IAssociationEngine>('association')
    const registration = await getEngine<IRegistrationEngine>('registration')
    const nowMs = deps.now()
    let target: { id: string; privateCid: string; publicCid?: string; selectiveCid?: string } | undefined
    for (const row of await association.getAssociationsByDeviceKey(deviceKey)) {
      const expiresMs = Date.parse(String(row.expiration))
      if (Number.isFinite(expiresMs) && expiresMs <= nowMs) continue
      const registrant = await registration.getRegistrant(row.registrantId)
      if (registrant !== undefined && registrant.authorityId === authorityId && registrant.status === 'a') {
        target = { id: registrant.id, privateCid: registrant.privateCid, publicCid: registrant.publicCid, selectiveCid: registrant.selectiveCid }
        break
      }
    }
    throwIfCeremonyStopped(shouldStop)
    if (target === undefined) throw new RegistrationUpdateUnavailableError('not-registered')

    // (3) The new details, tiered by the election's own policy (the officer's approval checks the same rows).
    const { fields, fromPolicy } = electionRegistrationForm(await registration.getElectionRegistrationFields(electionId))
    const missing = fromPolicy ? missingRequiredFields(fields, deps.draft) : []
    if (missing.length > 0) throw new RegistrationMissingFieldsError(missing.map((f) => f.fieldName))
    const tiers = buildRegistrationTiers(fields, deps.draft)

    // (4) A fresh request id, the update claim, and the device key's proof over both.
    const requestId = mintId()
    const payload: RegisterInit = {
      electionId,
      registrant: { id: target.id, authorityId, expiration: IGNORED_EXPIRATION_PLACEHOLDER },
      public: tiers.public,
      private: { expiration: IGNORED_EXPIRATION_PLACEHOLDER, details: tiers.privateDetails },
      selective: tiers.selectiveDetails.length > 0
        ? { expiration: IGNORED_EXPIRATION_PLACEHOLDER, details: tiers.selectiveDetails }
        : undefined,
      update: {
        registrantId: target.id,
        deviceKey,
        base: {
          privateCid: target.privateCid,
          ...(target.publicCid !== undefined ? { publicCid: target.publicCid } : {}),
          ...(target.selectiveCid !== undefined ? { selectiveCid: target.selectiveCid } : {}),
        },
      },
    }
    emit({ type: 'step', step: 'device-sign' })
    if (typeof producer.signDeviceKeyDigest !== 'function') {
      throw new Error('Device attestation signer is not available yet — please try again later.')
    }
    throwIfCeremonyStopped(shouldStop)
    const proof = await producer.signDeviceKeyDigest(registrationUpdateProofDigest({ requestId, requesterKey, payload }))
    throwIfCeremonyStopped(shouldStop)
    if (proof.signerKey !== deviceKey) {
      // The key changed under the attempt: the proof would never verify, so nothing is sent.
      throw new RegistrationUpdateUnavailableError('device-key-missing')
    }
    payload.update!.deviceSignature = proof.signature
    requestInit = { id: requestId, authorityId, payload, submittedAt: new Date(deps.now()).toISOString() }
    memory.requestInit = requestInit
  }

  // (5) The request document, signed by the identity key; then the decision wait.
  const init = requestInit
  const registrantId = init.payload.registrant.id
  if (!memory.staged) {
    emit({ type: 'step', step: 'update-submit' })
    const submit = (): Promise<unknown> => transports.registrationTransport.submitRequest(init, requesterKey, deviceSign)
    // Attributed like the ceremony's submit (`registration:<registrantId>`), so the screen can say when the
    // request has not reached the election network yet.
    await (deps.trackSubmit ? deps.trackSubmit(`registration:${registrantId}`, submit) : submit())
    throwIfCeremonyStopped(shouldStop)
    memory.staged = true
    emit({ type: 'milestone', milestone: 'update-staged' })
  }

  const poll = transports.registrationTransport.pollDecisions
  if (typeof poll !== 'function') {
    throw new Error('This route cannot report the decision — check again later.')
  }
  emit({ type: 'step', step: 'decision-wait' })
  const notice = await pollForNotice(
    (cursor?: string) => poll.call(transports.registrationTransport, cursor).then(rows => rows.map(row => ({ cursor: '', ...row }))),
    init.id,
    new Set(['a', 'r']),
    { now: deps.now, sleep: deps.sleep, deadlineMs: null, shouldStop, onReadError: deps.onWaitReadError }
  )
  throwIfCeremonyStopped(shouldStop)
  emit({ type: 'milestone', milestone: 'decision-received', status: notice.status })
  const reason = (notice as { reason?: unknown }).reason
  return {
    outcome: notice.status === 'a' ? 'approved' : 'rejected',
    registrantId,
    ...(typeof reason === 'string' ? { reason } : {}),
  }
}
