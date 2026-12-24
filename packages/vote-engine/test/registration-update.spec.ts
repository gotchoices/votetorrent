/**
 * registration-update.spec.ts — "Update registration" end to end on the REAL schema: a voter's update
 * request (a fresh request id whose RegisterInit carries `update`) goes through the officer's ordinary
 * registrant approval, and approval rewrites the existing registrant instead of minting a second one.
 *
 * Pinned here:
 *  - approve: the SAME registrant id, the new details read back (public, private, selective), the
 *    device association untouched, no second Registrant row, the request decided 'a';
 *  - the authorization rule (registration-update.ts): a proof signed by another device key, a proof for
 *    another request, and a device key the registrant does not hold are each refused BEFORE any officer
 *    signature is spent, and the registrant is unchanged;
 *  - a second update made while the first was pending (same base) is refused as stale once the first is
 *    applied, and can then be rejected;
 *  - an update back to earlier public details reuses the existing RegistrantPublic row (its primary key
 *    is (RegistrantId, Cid)) instead of colliding;
 *  - a NEW registration request for an existing id is still refused (RegistrantAlreadyExistsError).
 */
import 'reflect-metadata'
import type { SqlValue } from '@quereus/quereus'
import { expect } from 'chai'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { p256 } from '@noble/curves/nist.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import { RegistrantAlreadyExistsError, RegistrationUpdateRefusedError } from '@votetorrent/vote-core'
import type {
  DeviceAttestation,
  RegisterInit,
  RegistrantSignatureTask,
  RegistrationRequestInit,
  Signature,
} from '@votetorrent/vote-core'
import { createTestNetwork, addTestAuthority, makeTestSignCallback, provisionTestIntakeRecipient } from './fixtures/test-context.js'
import type { TestAuthorityContext } from './fixtures/test-context.js'
import { randomTestKeyPair } from './fixtures/keys.js'
import type { TestKeyPair } from './fixtures/keys.js'
import { toIsoZDatetime } from '../src/signing/ceremony-helpers.js'
import { RegistrationEngine } from '../src/registration/registration-engine.js'
import { registrationUpdateProofDigest } from '../src/registration/registration-update.js'
import { SignatureTasksEngine } from '../src/tasks/signature-tasks-engine.js'
import { AssociationEngine } from '../src/association/association-engine.js'

const networkRef = { hash: 'test-registration-update-hash', name: 'Test Network', relays: [] as string[], primaryAuthorityDomainName: 'test.example' }
const IGNORED = toIsoZDatetime(Date.now() + 365 * 86_400_000)

function identitySigner (keyPair: TestKeyPair): (digest: Uint8Array) => Promise<Signature> {
  const privBytes = hexToBytes(keyPair.privateHex)
  return async (digest: Uint8Array): Promise<Signature> => ({
    signature: bytesToHex(secp256k1.sign(digest, privBytes)),
    signerKey: keyPair.publicHex,
    signerUserId: '',
  })
}

/** A P-256 device key, signing the way the phone's keystore does (noble defaults: prehash, low-S, compact). */
function makeDeviceKey (): { publicHex: string; sign: (digest: Uint8Array) => string } {
  const privBytes = p256.utils.randomSecretKey()
  return { publicHex: bytesToHex(p256.getPublicKey(privBytes)), sign: (digest) => bytesToHex(p256.sign(digest, privBytes)) }
}

type Device = ReturnType<typeof makeDeviceKey>

async function countRows (auth: TestAuthorityContext, sql: string, params: Record<string, SqlValue> = {}): Promise<number> {
  const row = await auth.ctx.db.prepare(sql).get(params)
  return Number(row?.n ?? 0)
}

async function registrantTask (engine: SignatureTasksEngine, requestId: string): Promise<RegistrantSignatureTask> {
  const tasks = await engine.getRequestedSignatures(true)
  const found = tasks.find((t) => t.signatureType === 'registrant' && (t as RegistrantSignatureTask).requestId === requestId)
  expect(found, `a registrant task for ${requestId}`).to.not.equal(undefined)
  return found as RegistrantSignatureTask
}

/** The officer's accept, exactly as the approval screen drives it. */
async function approve (auth: TestAuthorityContext, engine: SignatureTasksEngine, requestId: string): Promise<void> {
  const officerSign = makeTestSignCallback(auth.user)
  const task = await registrantTask(engine, requestId)
  const header = await officerSign(await engine.getSignatureDigest(task))
  await engine.completeSignature(task, { isAccepted: true, signature: header, sign: officerSign, decision: { checklist: ['id'] } })
}

async function officerSignatureCount (auth: TestAuthorityContext, requestId: string): Promise<number> {
  return countRows(
    auth,
    `select count(*) as n from OfficerSignature S
       join Task T on T.SigningNonce = S.SigningNonce
       join RegistrantSignatureTaskExtension E on E.TaskId = T.Id
     where E.RequestId = :requestId`,
    { requestId }
  )
}

interface Fixture {
  auth: TestAuthorityContext
  tasks: SignatureTasksEngine
  registration: RegistrationEngine
  registrantId: string
  identity: TestKeyPair
  device: Device
}

/** A registrant approved through the real path, with `device` associated to it. */
async function registeredVoter (): Promise<Fixture> {
  const net = await createTestNetwork()
  const auth = await addTestAuthority(net)
  await provisionTestIntakeRecipient(auth.ctx, auth.authority.id)
  const registration = new RegistrationEngine(auth.ctx)
  const tasks = new SignatureTasksEngine(networkRef, auth.ctx)
  const identity = randomTestKeyPair()
  const registrantId = crypto.randomUUID()
  const init: RegistrationRequestInit = {
    id: registrantId,
    authorityId: auth.authority.id,
    payload: {
      registrant: { id: registrantId, authorityId: auth.authority.id, expiration: IGNORED },
      public: { firstName: 'Ana', lastName: 'Original' },
      private: { expiration: IGNORED, details: [{ name: 'phone', value: '111' }] },
    },
    submittedAt: toIsoZDatetime(Date.now()),
  }
  await registration.submitRegistrationRequest(init, identity.publicHex, identitySigner(identity))
  await approve(auth, tasks, registrantId)

  const device = makeDeviceKey()
  const officerSign = makeTestSignCallback(auth.user)
  const association = new AssociationEngine(auth.ctx)
  const challenge = await association.issueAttestationChallenge(registrantId, device.publicHex, officerSign)
  const attestation: DeviceAttestation = {
    publicKey: device.publicHex,
    deviceId: `update-spec-device-${crypto.randomUUID()}`,
    attestationTime: Date.now(),
    certificateChain: ['cert-a', 'cert-b'],
  }
  await association.associate({ registrantId, deviceKey: device.publicHex, nonce: challenge.nonce, attestation }, officerSign)
  return { auth, tasks, registration, registrantId, identity, device }
}

/** The update request the Voter builds: fresh request id, the current base, signed by `signWith`. */
async function submitUpdate (
  fx: Fixture,
  details: Pick<RegisterInit, 'public' | 'private' | 'selective'>,
  options?: {
    requester?: TestKeyPair
    claimedDeviceKey?: string
    signWith?: Device
    proofRequestId?: string
    base?: { privateCid: string; publicCid?: string; selectiveCid?: string }
  }
): Promise<string> {
  const requester = options?.requester ?? fx.identity
  const current = await fx.registration.getRegistrant(fx.registrantId)
  const requestId = crypto.randomUUID()
  const payload: RegisterInit = {
    registrant: { id: fx.registrantId, authorityId: fx.auth.authority.id, expiration: IGNORED },
    ...details,
    update: {
      registrantId: fx.registrantId,
      deviceKey: options?.claimedDeviceKey ?? fx.device.publicHex,
      base: options?.base ?? {
        privateCid: current!.privateCid,
        ...(current!.publicCid ? { publicCid: current!.publicCid } : {}),
        ...(current!.selectiveCid ? { selectiveCid: current!.selectiveCid } : {}),
      },
    },
  }
  const proof = registrationUpdateProofDigest({ requestId: options?.proofRequestId ?? requestId, requesterKey: requester.publicHex, payload })
  payload.update!.deviceSignature = (options?.signWith ?? fx.device).sign(proof)
  const init: RegistrationRequestInit = { id: requestId, authorityId: fx.auth.authority.id, payload, submittedAt: toIsoZDatetime(Date.now()) }
  await fx.registration.submitRegistrationRequest(init, requester.publicHex, identitySigner(requester))
  return requestId
}

async function expectRefused (fx: Fixture, requestId: string, code: string): Promise<void> {
  let caught: unknown
  try {
    await approve(fx.auth, fx.tasks, requestId)
  } catch (err) {
    caught = err
  }
  expect(caught, 'the approval must be refused').to.be.instanceOf(RegistrationUpdateRefusedError)
  expect((caught as RegistrationUpdateRefusedError).code).to.equal(code)
  expect(await officerSignatureCount(fx.auth, requestId), 'refused before any officer signature is spent').to.equal(0)
  expect((await fx.registration.getRegistrationRequest(requestId))?.status, 'still pending').to.equal('p')
}

const UPDATED: Pick<RegisterInit, 'public' | 'private' | 'selective'> = {
  public: { firstName: 'Ana', lastName: 'Updated', district: 'North' },
  private: { expiration: IGNORED, details: [{ name: 'phone', value: '222' }, { name: 'email', value: 'ana@example.org' }] },
  selective: { expiration: IGNORED, details: [{ name: 'party', value: 'Green' }] },
}

describe('registration update (Update registration)', function () {
  this.timeout(60_000)

  it('approval updates the same registrant, keeps its association and creates no second registrant', async () => {
    const fx = await registeredVoter()
    const before = await fx.registration.getRegistrant(fx.registrantId)
    const registrantsBefore = await countRows(fx.auth, 'select count(*) as n from Registrant')

    const requestId = await submitUpdate(fx, UPDATED)
    expect(requestId).to.not.equal(fx.registrantId)
    const task = await registrantTask(fx.tasks, requestId)
    expect(task.payload.update?.registrantId, 'the officer task carries the update claim').to.equal(fx.registrantId)

    await approve(fx.auth, fx.tasks, requestId)

    expect(await countRows(fx.auth, 'select count(*) as n from Registrant'), 'no second registrant').to.equal(registrantsBefore)
    const after = await fx.registration.getRegistrant(fx.registrantId)
    expect(after?.id).to.equal(fx.registrantId)
    expect(after?.status).to.equal('a')
    expect(after?.expiration, 'an update is not a renewal').to.equal(before?.expiration)
    expect(after?.privateCid).to.not.equal(before?.privateCid)
    expect(after?.publicCid).to.not.equal(before?.publicCid)
    expect(after?.selectiveCid).to.be.a('string')

    const pub = await fx.registration.getRegistrantPublic(fx.registrantId)
    expect([pub?.firstName, pub?.lastName, pub?.district]).to.deep.equal(['Ana', 'Updated', 'North'])
    const priv = await fx.registration.getRegistrantPrivate(fx.registrantId)
    expect(priv?.privateDetails).to.deep.equal(UPDATED.private!.details)
    const sel = await fx.registration.getRegistrantSelective(fx.registrantId)
    expect(sel?.selectiveDetails?.map((l) => [l.name, l.value])).to.deep.equal([['party', 'Green']])

    const associations = await new AssociationEngine(fx.auth.ctx).getAssociationsByDeviceKey(fx.device.publicHex)
    expect(associations.map((a) => a.registrantId), 'the device association is intact').to.deep.equal([fx.registrantId])

    const read = await fx.registration.getRegistrationRequest(requestId)
    expect(read?.status).to.equal('a')
    expect(read?.registrantId, 'the approved update resolves to the same registrant').to.equal(fx.registrantId)
    const listed = await fx.registration.listRegistrationRequests({ authorityId: fx.auth.authority.id })
    expect(listed.rows.find((r) => r.requestId === requestId)?.isUpdate).to.equal(true)
    expect(listed.rows.find((r) => r.requestId === fx.registrantId)?.isUpdate).to.equal(undefined)
  })

  it('accepts an update from another identity key when the associated device signed it (a re-associated phone)', async () => {
    const fx = await registeredVoter()
    const requestId = await submitUpdate(fx, UPDATED, { requester: randomTestKeyPair() })
    await approve(fx.auth, fx.tasks, requestId)
    expect((await fx.registration.getRegistrantPublic(fx.registrantId))?.lastName).to.equal('Updated')
  })

  it('refuses a proof signed by another device key, before any officer signature, and changes nothing', async () => {
    const fx = await registeredVoter()
    const before = await fx.registration.getRegistrant(fx.registrantId)
    const requestId = await submitUpdate(fx, UPDATED, { signWith: makeDeviceKey() })
    await expectRefused(fx, requestId, 'device-proof-invalid')
    expect(await fx.registration.getRegistrant(fx.registrantId)).to.deep.equal(before)
  })

  it('refuses a proof made for another request id (no replay onto a new request)', async () => {
    const fx = await registeredVoter()
    const requestId = await submitUpdate(fx, UPDATED, { proofRequestId: crypto.randomUUID() })
    await expectRefused(fx, requestId, 'device-proof-invalid')
  })

  it('refuses a device key that holds no association for the registrant, even with a valid signature', async () => {
    const fx = await registeredVoter()
    const stranger = makeDeviceKey()
    const requestId = await submitUpdate(fx, UPDATED, { claimedDeviceKey: stranger.publicHex, signWith: stranger })
    await expectRefused(fx, requestId, 'device-not-associated')
    expect((await fx.registration.getRegistrantPublic(fx.registrantId))?.lastName).to.equal('Original')
  })

  it('a second update made while the first was pending is refused as stale once the first applies, and can be rejected', async () => {
    const fx = await registeredVoter()
    const first = await submitUpdate(fx, UPDATED)
    const second = await submitUpdate(fx, { ...UPDATED, public: { firstName: 'Ana', lastName: 'Second' } })

    await approve(fx.auth, fx.tasks, first)
    await expectRefused(fx, second, 'stale-base')
    expect((await fx.registration.getRegistrantPublic(fx.registrantId))?.lastName, 'the first update stands').to.equal('Updated')

    await fx.registration.rejectRegistrationRequest(second, { checklist: ['id'], rejectionReason: 'Superseded by a newer update' }, makeTestSignCallback(fx.auth.user))
    expect((await fx.registration.getRegistrationRequest(second))?.status).to.equal('r')
  })

  it('an update back to earlier public details reuses the existing public row', async () => {
    const fx = await registeredVoter()
    const original = await fx.registration.getRegistrant(fx.registrantId)
    await approve(fx.auth, fx.tasks, await submitUpdate(fx, UPDATED))
    const back = await submitUpdate(fx, {
      public: { firstName: 'Ana', lastName: 'Original' },
      private: { expiration: IGNORED, details: [{ name: 'phone', value: '333' }] },
    })
    await approve(fx.auth, fx.tasks, back)
    const after = await fx.registration.getRegistrant(fx.registrantId)
    expect(after?.publicCid, 'the original public commitment is current again').to.equal(original?.publicCid)
    expect(after?.selectiveCid, 'no selective tier in this update').to.equal(undefined)
    expect((await fx.registration.getRegistrantPrivate(fx.registrantId))?.privateDetails).to.deep.equal([{ name: 'phone', value: '333' }])
  })

  it('still refuses a new (non-update) registration request for an existing registrant id', async () => {
    const fx = await registeredVoter()
    const requestId = crypto.randomUUID()
    await fx.registration.submitRegistrationRequest(
      {
        id: requestId,
        authorityId: fx.auth.authority.id,
        payload: {
          registrant: { id: fx.registrantId, authorityId: fx.auth.authority.id, expiration: IGNORED },
          public: { firstName: 'Mallory', lastName: 'Takeover' },
          private: { expiration: IGNORED, details: [] },
        },
        submittedAt: toIsoZDatetime(Date.now()),
      },
      fx.identity.publicHex,
      identitySigner(fx.identity)
    )
    let caught: unknown
    try {
      await approve(fx.auth, fx.tasks, requestId)
    } catch (err) {
      caught = err
    }
    expect(caught).to.be.instanceOf(RegistrantAlreadyExistsError)
  })
})
