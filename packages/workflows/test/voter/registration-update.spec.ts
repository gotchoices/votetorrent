// registration-update.spec.ts: plain-Node proof of the Voter's "Update registration" workflow
// (runRegistrationUpdate). In-file fakes only: a recording producer that signs with a real P-256 key,
// recording transports, fake engines and an instant clock.
import { expect } from 'chai'
import { p256 } from '@noble/curves/nist.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import type { RegistrationRequestInit, Signature } from '@votetorrent/vote-core'
import { registrationUpdateProofDigest } from '@votetorrent/vote-engine/rn'
import {
  createRegistrationUpdateMemory,
  runRegistrationUpdate,
  type RegistrationCeremonyDraft,
  type RegistrationUpdateDeps,
  type RegistrationUpdateEvent,
} from '../../src/voter/ceremony.js'
import type { AttestationProducer, SignCallback } from '../../src/platform/index.js'

const AUTHORITY_ID = 'authority-A1'
const ELECTION_ID = 'election-E1'
const IDENTITY_KEY = 'identity-key-I1'
const REGISTRANT_ID = 'registrant-R1'
const BASE = { privateCid: 'cid-private-1', publicCid: 'cid-public-1' }

const deviceSign: SignCallback = async () => ({ signature: 'identity-sig', signerKey: IDENTITY_KEY, signerUserId: '' })

const draft: RegistrationCeremonyDraft = {
  firstName: 'Ada',
  lastName: 'Byron',
  dob: '1815-12-10',
  email: 'ada@example.invalid',
  phone: '',
  addressLine1: '2 Analytical St',
  addressLine2: '',
  addressLine3: '',
  party: '',
}

function makeProducer (opts: { absent?: boolean } = {}) {
  const priv = p256.utils.randomSecretKey()
  const publicKey = bytesToHex(p256.getPublicKey(priv))
  const calls = { provision: 0, current: 0, sign: 0, produce: 0 }
  const producer: AttestationProducer = {
    async provisionDeviceKey () {
      calls.provision += 1
      return { publicKey: 'never-use-me' }
    },
    async getCurrentDeviceKey () {
      calls.current += 1
      if (opts.absent) throw Object.assign(new Error('absent'), { code: 'DEVICE_KEY_ABSENT' })
      return { publicKey }
    },
    async produce () {
      calls.produce += 1
      throw new Error('an update never produces an attestation')
    },
    async signDeviceKeyDigest (digest: Uint8Array): Promise<Signature> {
      calls.sign += 1
      return { signature: bytesToHex(p256.sign(digest, priv)), signerKey: publicKey, signerUserId: '' }
    },
  }
  return { producer, publicKey, calls }
}

function makeDeps (overrides: Partial<RegistrationUpdateDeps> & {
  associations?: Array<{ registrantId: string; expiration: string }>
  registrantStatus?: string
  decision?: (requestId: string, poll: number) => Array<{ requestId: string; status: string; cursor: string; reason?: string }>
} = {}) {
  const submits: Array<{ init: RegistrationRequestInit; requesterKey: string; argCount: number }> = []
  let polls = 0
  const events: RegistrationUpdateEvent[] = []
  const producerParts = makeProducer()
  const associations = overrides.associations ?? [{ registrantId: REGISTRANT_ID, expiration: '2099-01-01T00:00:00.000Z' }]
  const engines: Record<string, unknown> = {
    network: { getDetails: async () => ({ network: { primaryAuthorityId: AUTHORITY_ID, name: 'Net' } }) },
    association: {
      getAssociationsByDeviceKey: async (key: string) =>
        key === producerParts.publicKey ? associations.map((a) => ({ ...a, deviceKey: key, signorKey: 's', signature: 's' })) : [],
    },
    registration: {
      getRegistrant: async (id: string) =>
        id === REGISTRANT_ID
          ? { id, authorityId: AUTHORITY_ID, status: overrides.registrantStatus ?? 'a', expiration: '2099-01-01T00:00:00.000Z', signorKey: 's', signature: 's', ...BASE }
          : undefined,
      getElectionRegistrationFields: async () => [],
    },
  }
  const deps: RegistrationUpdateDeps = {
    getEngine: async <T>(name: string) => engines[name] as T,
    deviceUser: { activeKeys: [{ key: IDENTITY_KEY }] },
    deviceSign,
    producer: producerParts.producer,
    memory: createRegistrationUpdateMemory(),
    draft,
    resolveElectionId: async () => ELECTION_ID,
    resolveTransports: async () => ({
      registrationRoute: 'peer' as const,
      registrationTransport: {
        async submitRequest (init: RegistrationRequestInit, requesterKey: string) {
          submits.push({ init: JSON.parse(JSON.stringify(init)), requesterKey, argCount: arguments.length })
          return init.id
        },
        async pollDecisions () {
          polls += 1
          const id = submits[0]?.init.id ?? ''
          return overrides.decision ? overrides.decision(id, polls) : [{ requestId: id, status: 'a', cursor: `c${polls}` }]
        },
      },
    }),
    now: () => Date.parse('2026-12-08T12:00:00.000Z'),
    sleep: async () => undefined,
    shouldStop: () => false,
    onStep: (event) => events.push(event),
    ...overrides,
  }
  return { deps, submits, events, producerParts, polls: () => polls }
}

describe('runRegistrationUpdate', () => {
  it('reads the current key (never provisions), targets the same registrant with a fresh request id, and signs the proof with the device key', async () => {
    const { deps, submits, producerParts, events } = makeDeps()
    const result = await runRegistrationUpdate(deps)

    expect(result).to.deep.equal({ outcome: 'approved', registrantId: REGISTRANT_ID })
    expect(producerParts.calls.provision, 'never provisions: that would replace the voting key').to.equal(0)
    expect(producerParts.calls.produce, 'no new association').to.equal(0)
    expect(producerParts.calls.sign, 'one device-key prompt').to.equal(1)
    expect(submits).to.have.length(1)
    const { init, requesterKey, argCount } = submits[0]!
    expect(argCount, 'no registration code extras on an update').to.equal(3)
    expect(requesterKey).to.equal(IDENTITY_KEY)
    expect(init.id, 'a fresh request id, never the registrant id').to.not.equal(REGISTRANT_ID)
    expect(init.payload.registrant.id).to.equal(REGISTRANT_ID)
    expect(init.payload.public).to.deep.equal({ firstName: 'Ada', lastName: 'Byron' })
    expect(init.payload.update?.registrantId).to.equal(REGISTRANT_ID)
    expect(init.payload.update?.deviceKey).to.equal(producerParts.publicKey)
    expect(init.payload.update?.base).to.deep.equal(BASE)

    // The proof verifies against the device key over exactly what was sent (after a JSON round trip).
    const digest = registrationUpdateProofDigest({ requestId: init.id, requesterKey, payload: init.payload })
    const signature = init.payload.update!.deviceSignature!
    expect(p256.verify(hexToBytes(signature), digest, hexToBytes(producerParts.publicKey))).to.equal(true)

    const steps = events.filter((e) => e.type === 'step').map((e) => (e as { step: string }).step)
    expect(steps).to.deep.equal(['election', 'network', 'transports', 'device-key', 'registrant', 'device-sign', 'update-submit', 'decision-wait'])
  })

  it('reports a refused update', async () => {
    const { deps } = makeDeps({ decision: (id) => [{ requestId: id, status: 'r', cursor: 'c1', reason: 'superseded' }] })
    expect(await runRegistrationUpdate(deps)).to.deep.equal({ outcome: 'rejected', registrantId: REGISTRANT_ID, reason: 'superseded' })
  })

  it('a retry with the same memory waits on the same signed request: no second fingerprint, no second request', async () => {
    let stop = false
    let decided = false
    const { deps, submits, producerParts } = makeDeps({
      shouldStop: () => stop,
      decision: (id) => {
        if (!decided) {
          stop = true
          return []
        }
        return [{ requestId: id, status: 'a', cursor: 'c9' }]
      },
    })
    const first = await runRegistrationUpdate(deps).catch((err: Error) => err)
    expect((first as Error).name).to.equal('DecisionWaitStoppedError')
    expect(deps.memory.staged).to.equal(true)
    const signedBefore = JSON.stringify(deps.memory.requestInit)

    stop = false
    decided = true
    expect(await runRegistrationUpdate(deps)).to.deep.equal({ outcome: 'approved', registrantId: REGISTRANT_ID })
    expect(JSON.stringify(deps.memory.requestInit)).to.equal(signedBefore)
    expect(producerParts.calls.sign, 'the retry reused the signed request').to.equal(1)
    expect(submits, 'already staged: not sent again').to.have.length(1)
  })

  it('refuses with not-registered when the key holds no active association at this authority', async () => {
    for (const variant of [{ associations: [] }, { registrantStatus: 's' }, { associations: [{ registrantId: REGISTRANT_ID, expiration: '2020-01-01T00:00:00.000Z' }] }]) {
      const { deps, submits, producerParts } = makeDeps(variant)
      let caught: unknown
      try {
        await runRegistrationUpdate(deps)
      } catch (err) {
        caught = err
      }
      expect((caught as { name?: string }).name).to.equal('RegistrationUpdateUnavailableError')
      expect((caught as { code?: string }).code).to.equal('not-registered')
      expect(producerParts.calls.sign, 'nothing signed').to.equal(0)
      expect(submits).to.have.length(0)
    }
  })

  it('refuses with device-key-missing when the phone has no voting key, and never provisions one', async () => {
    const { deps, submits } = makeDeps()
    const absent = makeProducer({ absent: true })
    deps.producer = absent.producer
    let caught: unknown
    try {
      await runRegistrationUpdate(deps)
    } catch (err) {
      caught = err
    }
    expect((caught as { code?: string }).code).to.equal('device-key-missing')
    expect(absent.calls.provision).to.equal(0)
    expect(submits).to.have.length(0)
  })
})
