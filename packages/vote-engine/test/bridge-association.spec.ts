/**
 * bridge-association.spec.ts — the association bridges (filesystem + REST), end to end, against the
 * REAL `AssociationEngine` on a database prepared the production way (`createTestNetwork()` ->
 * `NetworksEngine.create()`: core schema + the separate `Registration` schema).
 *
 * Gap this closes: association-request-processing.spec.ts drives the authority driver with a real
 * `FilesystemAssociationTransport`, but it submits the leg-1 REQUEST straight into the engine, so a
 * request that arrives AS A BRIDGE DOCUMENT and is imported into `Registration.AssociationRequest`
 * was never exercised; and `RestAssociationTransport` was only ever run against a fake server with
 * no engine behind it. Here a device submits both legs through each bridge, the authority imports
 * the staged request via `submitAssociationRequest`, the real driver issues the challenge, the
 * device reads the challenge nonce from the bridge, answers, and reads the final decision.
 *
 * REST: there is no production authority-side puller for REST association intake (the workflows REST
 * sync pass is registration-only), so the authority side here is a test-local
 * `IAssociationRequestIntake` over the registrar server's store. The device side is the real
 * `RestAssociationTransport` over a real socket (listen(0) on 127.0.0.1); the server's digest
 * handshakes evaluate the schema's own `Digest()`.
 */
import 'reflect-metadata'
import { expect } from 'chai'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import type { AssociationAttestationAnswer, AssociationRequestInit, DeviceAttestation, Signature } from '@votetorrent/vote-core'
import { createTestNetwork, addTestAuthority, makeTestSignCallback } from './fixtures/test-context.js'
import type { TestAuthorityContext } from './fixtures/test-context.js'
import { randomTestKeyPair, type TestKeyPair } from './fixtures/keys.js'
import { AssociationEngine } from '../src/association/association-engine.js'
import { RegistrationEngine } from '../src/registration/registration-engine.js'
import { FilesystemAssociationTransport } from '../src/association/transport/filesystem-association-transport.js'
import type { IAssociationRequestIntake, StagedAssociationRequest, StagedAttestation, AssociationDecisionDocument } from '../src/association/transport/filesystem-association-transport.js'
import { RestAssociationTransport } from '../src/association/transport/rest-association-transport.js'
import { computeAssociationAttestationDigest, computeAssociationRequestDigest } from '../src/association/transport/association-request-digest.js'
import { toIsoZDatetime } from '../src/signing/ceremony-helpers.js'
import { digestToBytes } from '../src/utils.js'

const tempDirs: string[] = []
after(async () => { await Promise.all(tempDirs.map(async (d) => rm(d, { recursive: true, force: true }))) })

function signerFor (key: TestKeyPair): (digest: Uint8Array) => Promise<Signature> {
  return async (digest) => ({ signature: bytesToHex(secp256k1.sign(digest, hexToBytes(key.privateHex))), signerKey: key.publicHex, signerUserId: '' })
}

function attestation (): DeviceAttestation {
  return { publicKey: `bridge-device-${crypto.randomUUID()}`, deviceId: `bridge-device-id-${crypto.randomUUID()}`, attestationTime: Date.now(), certificateChain: ['cert-a', 'cert-b'] }
}

interface Setup { auth: TestAuthorityContext, registrantId: string, engine: AssociationEngine, officerSign: (d: Uint8Array) => Promise<Signature> }

async function setup (): Promise<Setup> {
  const auth = await addTestAuthority(await createTestNetwork())
  const officerSign = makeTestSignCallback(auth.user)
  const registrantId = `bridge-assoc-${crypto.randomUUID()}`
  await new RegistrationEngine(auth.ctx).createRegistrant(
    { id: registrantId, authorityId: auth.authority.id, privateCid: 'bridge-assoc-private-cid', expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000) },
    officerSign
  )
  return { auth, registrantId, engine: new AssociationEngine(auth.ctx), officerSign }
}

function makeRequest (s: Setup, device: TestKeyPair): AssociationRequestInit {
  return { id: crypto.randomUUID(), authorityId: s.auth.authority.id, registrantId: s.registrantId, deviceKey: device.publicHex, submittedAt: toIsoZDatetime(Date.now()) }
}

/** The authority's import pass for staged association requests: the real intake path. */
async function importStaged (s: Setup, staged: readonly StagedAssociationRequest[]): Promise<{ imported: string[], refused: string[] }> {
  const imported: string[] = []
  const refused: string[] = []
  for (const doc of staged) {
    if (await s.engine.getAssociationRequest(doc.requestId)) continue
    try { await s.engine.submitAssociationRequest(doc.init, doc.requesterKey, doc.signature); imported.push(doc.requestId) } catch { refused.push(doc.requestId) }
  }
  return { imported, refused }
}

async function status (s: Setup, id: string): Promise<unknown> {
  return (await s.auth.ctx.db.prepare('select Status from Registration.AssociationRequest where Id = :id').get({ id }))?.Status
}

describe('association bridges — end to end against the real AssociationEngine and the Registration schema', function () {
  this.timeout(120_000)

  it('filesystem: a staged request is imported, challenged, answered over the bridge, and associated; a forged staged request is refused', async () => {
    const s = await setup()
    const root = await mkdtemp(join(tmpdir(), 'bridge-assoc-fs-'))
    tempDirs.push(root)
    const device = new FilesystemAssociationTransport({
      rootDir: root,
      computeDigest: async (init, key) => digestToBytes(computeAssociationRequestDigest(init, key)),
      computeAttestationDigest: async (answer) => digestToBytes(computeAssociationAttestationDigest(answer))
    })
    const authority = new FilesystemAssociationTransport({ rootDir: root })

    const deviceKey = randomTestKeyPair()
    const init = makeRequest(s, deviceKey)
    await device.submitRequest(init, deviceKey.publicHex, signerFor(deviceKey))
    // A request for the same registrant signed by a key that is not the named device key.
    const imposter = randomTestKeyPair()
    const forged = makeRequest(s, randomTestKeyPair())
    await device.submitRequest(forged, imposter.publicHex, signerFor(imposter))

    const first = await importStaged(s, await authority.readStagedRequests())
    expect(first.imported).to.deep.equal([init.id])
    expect(first.refused).to.deep.equal([forged.id])
    expect(await status(s, init.id)).to.equal('p')

    // Leg 1: the driver challenges; the device reads the nonce from the bridge.
    expect((await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, authority)).challengesIssued).to.equal(1)
    const challenge = (await device.pollDecisions()).find((n) => n.requestId === init.id && n.status === 'c')
    expect(challenge?.challengeNonce).to.be.a('string')

    // Leg 2: the device answers through the bridge; the driver verifies and associates.
    const answer: AssociationAttestationAnswer = { requestId: init.id, nonce: challenge!.challengeNonce!, attestation: attestation() }
    await device.submitAttestation(answer, deviceKey.publicHex, signerFor(deviceKey))
    const second = await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, authority)
    expect(second).to.include({ associated: 1, rejected: 0 })
    expect(await status(s, init.id)).to.equal('a')
    expect(await s.engine.getAssociation(s.registrantId, deviceKey.publicHex)).to.not.equal(undefined)
    expect((await device.pollDecisions()).some((n) => n.requestId === init.id && n.status === 'a')).to.equal(true)
  })

  it('REST: a device associates through a registrar REST API (both legs over a real socket) and reads the decision', async () => {
    const s = await setup()
    const store = { requests: [] as StagedAssociationRequest[], attestations: [] as StagedAttestation[], decisions: [] as Array<Omit<AssociationDecisionDocument, 'version'> & { cursor: string }> }
    const db = s.auth.ctx.db
    const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, any> : {}
      const path = (req.url ?? '').split('?')[0]
      const send = (json: unknown): void => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)) }
      const now = new Date().toISOString()
      if (path === '/association-requests/digest') {
        const i = body.init as AssociationRequestInit
        const row = await db.prepare('select Digest(:id, :a, :r, :k, :e, :s) as d').get({ id: i.id, a: i.authorityId, r: i.registrantId, k: i.deviceKey, e: i.electionId ?? null, s: i.submittedAt })
        send({ digest: row!.d, submittedAt: i.submittedAt }); return
      }
      if (path === '/association-requests') {
        store.requests.push({ version: 1, requestId: body.init.id, init: body.init, requesterKey: body.requesterKey, signature: body.signature, stagedAt: now, cursor: String(store.requests.length + 1) })
        send({ requestId: body.init.id }); return
      }
      if (path === '/association-attestations/digest') {
        const a = body.answer as AssociationAttestationAnswer
        const row = await db.prepare('select Digest(:r, :n, :j, :h) as d').get({ r: a.requestId, n: a.nonce, j: JSON.stringify(a.attestation), h: a.deviceHash ?? null })
        send({ digest: row!.d, requestId: a.requestId, nonce: a.nonce }); return
      }
      if (path === '/association-attestations') {
        store.attestations.push({ version: 1, requestId: body.answer.requestId, answer: body.answer, requesterKey: body.requesterKey, signature: body.signature, stagedAt: now, cursor: String(store.attestations.length + 1) })
        send({}); return
      }
      if (path === '/association-decisions') { send({ notices: store.decisions }); return }
      res.writeHead(404); res.end()
    }
    const server: Server = createServer((req, res) => { void route(req, res) })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const device = new RestAssociationTransport({ baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
      const authorityIntake: IAssociationRequestIntake = {
        readStagedRequests: async () => store.requests,
        readStagedAttestations: async () => store.attestations,
        publishDecision: async (d) => { const cursor = String(store.decisions.length + 1); store.decisions.push({ ...d, cursor }); return cursor }
      }

      const deviceKey = randomTestKeyPair()
      const init = makeRequest(s, deviceKey)
      await device.submitRequest(init, deviceKey.publicHex, signerFor(deviceKey))
      expect((await importStaged(s, store.requests)).imported).to.deep.equal([init.id])

      await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, authorityIntake)
      const challenge = (await device.pollDecisions()).find((n) => n.requestId === init.id && n.status === 'c')
      expect(challenge?.challengeNonce).to.be.a('string')

      await device.submitAttestation({ requestId: init.id, nonce: challenge!.challengeNonce!, attestation: attestation() }, deviceKey.publicHex, signerFor(deviceKey))
      expect(await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, authorityIntake)).to.include({ associated: 1, rejected: 0 })
      expect(await status(s, init.id)).to.equal('a')
      expect(await s.engine.getAssociation(s.registrantId, deviceKey.publicHex)).to.not.equal(undefined)
      expect((await device.pollDecisions()).some((n) => n.requestId === init.id && n.status === 'a')).to.equal(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
