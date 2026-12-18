/**
 * bridge-importers-e2e.spec.ts — the three bridge importers in `bridge-intake.ts`, end to end
 * against the REAL engines on a database prepared the production way (vote-engine's
 * `createTestNetwork()` -> `NetworksEngine.create()`, so the `Registration` schema and its CHECKs run).
 *
 *   - REST association through `createRestRegistrationSyncBinding({ ..., createSigner })`: a local
 *     `node:http` registrar serves the registration endpoints the REST pass already calls plus the
 *     association contract (`GET /staged-association-requests`, `GET /staged-association-attestations`,
 *     `GET|POST /association-decisions`). The configured URL is public-looking and every call is
 *     re-pointed at 127.0.0.1 (the bytes still cross a real socket), as in registration-bridge-e2e.
 *   - the drop folder through `createFilesystemBridgeSyncBinding` + `openFilesystemBridge(root)`
 *     (the `@votetorrent/vote-engine/filesystem-bridge` package export), with the external side
 *     played by the real filesystem transports over `<root>/registration` and `<root>/association`.
 *   - the phone flow: `importPickedBridgeFiles` over file texts read from a drop folder, then
 *     `buildFilesystemDecisionExport` and `unpackDecisionBundle` back into the folder.
 */
import 'reflect-metadata'
import { expect } from 'chai'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import type {
  AssociationAttestationAnswer,
  AssociationRequestInit,
  DeviceAttestation,
  RegisterInit,
  RegistrantSignatureTask,
  RegistrationRequestInit,
  Signature
} from '@votetorrent/vote-core'
import { FilesystemAssociationTransport, FilesystemRegistrationTransport, openFilesystemBridge, unpackDecisionBundle } from '@votetorrent/vote-engine/filesystem-bridge'
import { createRestRegistrationSyncBinding } from '../../src/authority/registration-bridge.js'
import { buildFilesystemDecisionExport, createFilesystemBridgeSyncBinding, importPickedBridgeFiles } from '../../src/authority/bridge-intake.js'
import { createTestNetwork, addTestAuthority, makeTestSignCallback, provisionTestIntakeRecipient } from '../../../vote-engine/test/fixtures/test-context.js'
import type { TestAuthorityContext } from '../../../vote-engine/test/fixtures/test-context.js'
import { randomTestKeyPair, type TestKeyPair } from '../../../vote-engine/test/fixtures/keys.js'
import { RegistrationEngine } from '../../../vote-engine/src/registration/registration-engine.js'
import { AssociationEngine } from '../../../vote-engine/src/association/association-engine.js'
import { SignatureTasksEngine } from '../../../vote-engine/src/tasks/signature-tasks-engine.js'
import { RestRegistrationTransport } from '../../../vote-engine/src/registration/transport/rest-registration-transport.js'
import { computeAssociationAttestationDigest, computeAssociationRequestDigest } from '../../../vote-engine/src/association/transport/association-request-digest.js'
import { toIsoZDatetime } from '../../../vote-engine/src/signing/ceremony-helpers.js'
import { digestToBytes } from '../../../vote-engine/src/utils.js'

const PUBLIC_URL = 'https://registrar.example.org'
type Sign = (digest: Uint8Array) => Promise<Signature>

const tempDirs: string[] = []
after(async () => { await Promise.all(tempDirs.map(async (d) => rm(d, { recursive: true, force: true }))) })

function signerFor (key: TestKeyPair): Sign {
  return async (digest) => ({ signature: bytesToHex(secp256k1.sign(digest, hexToBytes(key.privateHex))), signerKey: key.publicHex, signerUserId: '' })
}

function attestation (): DeviceAttestation {
  return { publicKey: `bridge-device-${crypto.randomUUID()}`, deviceId: `bridge-device-id-${crypto.randomUUID()}`, attestationTime: Date.now(), certificateChain: ['cert-a', 'cert-b'] }
}

interface Setup {
  auth: TestAuthorityContext
  reg: RegistrationEngine
  assoc: AssociationEngine
  officerSign: Sign
  deps: { getEngine: <T>(name: string) => Promise<T> }
}

async function setup (options: { intake?: boolean } = {}): Promise<Setup> {
  const auth = await addTestAuthority(await createTestNetwork())
  if (options.intake !== false) await provisionTestIntakeRecipient(auth.ctx, auth.authority.id)
  const reg = new RegistrationEngine(auth.ctx)
  const assoc = new AssociationEngine(auth.ctx)
  const intake = { readIntakePolicy: async () => ({ restBridgeUrl: PUBLIC_URL }) }
  return {
    auth,
    reg,
    assoc,
    officerSign: makeTestSignCallback(auth.user),
    deps: { getEngine: async <T>(name: string): Promise<T> => (name === 'registration' ? reg : name === 'association' ? assoc : intake) as T }
  }
}

async function newRegistrant (s: Setup): Promise<string> {
  const id = `bridge-importer-${crypto.randomUUID()}`
  await s.reg.createRegistrant({ id, authorityId: s.auth.authority.id, privateCid: 'bridge-importer-private-cid', expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000) }, s.officerSign)
  return id
}

function associationInit (s: Setup, registrantId: string, device: TestKeyPair): AssociationRequestInit {
  return { id: crypto.randomUUID(), authorityId: s.auth.authority.id, registrantId, deviceKey: device.publicHex, submittedAt: toIsoZDatetime(Date.now()) }
}

function registrationInit (authorityId: string): RegistrationRequestInit {
  const payload: RegisterInit = {
    registrant: { id: crypto.randomUUID(), authorityId, expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000) },
    private: { expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000), details: [] }
  }
  return { id: crypto.randomUUID(), authorityId, payload, submittedAt: toIsoZDatetime(Date.now()) }
}

/** DG-1 exactly as `submitRegistrationRequest` evaluates it, through the schema's `Digest()`. */
function schemaDigest (s: Setup): (init: RegistrationRequestInit, requesterKey: string) => Promise<Uint8Array> {
  return async (init, requesterKey) => {
    const db = s.auth.ctx.db
    const cid = await db.prepare('select Digest(:p) as d').get({ p: JSON.stringify(init.payload) })
    const row = await db.prepare('select Digest(:id, :a, :k, :t, :b, :c, :s) as d')
      .get({ id: init.id, a: init.authorityId, k: requesterKey, t: init.issuerType ?? 'registrant', b: init.bridgeId ?? null, c: cid!.d as string, s: init.submittedAt })
    return digestToBytes(row!.d as string)
  }
}

/** Approves one registration request through the real accept ceremony. */
async function approveRegistration (s: Setup, requestId: string): Promise<void> {
  const tasks = new SignatureTasksEngine({ hash: 'bridge-importers', name: 'Bridge importers', relays: [], primaryAuthorityDomainName: 'test.example' }, s.auth.ctx)
  const task = (await tasks.getRequestedSignatures(true)).find((t) => t.signatureType === 'registrant' && (t as RegistrantSignatureTask).requestId === requestId) as RegistrantSignatureTask
  expect(task, 'registrant signature task').to.not.equal(undefined)
  await tasks.completeSignature(task, { isAccepted: true, signature: await s.officerSign(await tasks.getSignatureDigest(task)), sign: s.officerSign, decision: { checklist: ['id'] } })
}

async function assocStatus (s: Setup, id: string): Promise<unknown> {
  return (await s.auth.ctx.db.prepare('select Status from Registration.AssociationRequest where Id = :id').get({ id }))?.Status
}

async function routeOf (s: Setup, table: 'RegistrationRequest' | 'AssociationRequest', id: string): Promise<unknown> {
  return (await s.auth.ctx.db.prepare(`select Route from Registration.${table} where Id = :id`).get({ id }))?.Route
}

function fsAssociationDevice (root: string): FilesystemAssociationTransport {
  return new FilesystemAssociationTransport({
    rootDir: join(root, 'association'),
    computeDigest: async (init, key) => digestToBytes(computeAssociationRequestDigest(init, key)),
    computeAttestationDigest: async (answer) => digestToBytes(computeAssociationAttestationDigest(answer))
  })
}

// ---------------------------------------------------------------------------------------------
// REST registrar: registration endpoints + the association contract `bridge-intake.ts` reads.
// ---------------------------------------------------------------------------------------------

interface StagedDoc { version: 1, requestId: string, requesterKey: string, signature: Signature, stagedAt: string, cursor: string }
interface AssocDecision { requestId: string, status: string, challengeNonce?: string, reason?: string, decidedAt: string }

class RegistrarServer {
  readonly associationRequests: Array<StagedDoc & { init: AssociationRequestInit }> = []
  readonly attestations: Array<StagedDoc & { answer: AssociationAttestationAnswer }> = []
  readonly associationDecisions: AssocDecision[] = []
  /** Every POST /association-decisions the server saw, including refused ones. */
  readonly associationPosts: AssocDecision[] = []
  failAssociationPosts = false
  private server?: Server
  origin = ''

  async start (): Promise<void> {
    this.server = createServer((req, res) => { void this.route(req, res) })
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve))
    this.origin = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`
  }

  async stop (): Promise<void> { await new Promise<void>((resolve) => this.server?.close(() => resolve())) }

  /** The device side: stages a signed request / answer the way the registrar's own intake would. */
  async stageRequest (init: AssociationRequestInit, device: TestKeyPair): Promise<void> {
    const signature = await signerFor(device)(digestToBytes(computeAssociationRequestDigest(init, device.publicHex)))
    this.associationRequests.push({ version: 1, requestId: init.id, init, requesterKey: device.publicHex, signature, stagedAt: new Date().toISOString(), cursor: String(this.associationRequests.length + 1) })
  }

  async stageAnswer (answer: AssociationAttestationAnswer, device: TestKeyPair): Promise<void> {
    const signature = await signerFor(device)(digestToBytes(computeAssociationAttestationDigest(answer)))
    this.attestations.push({ version: 1, requestId: answer.requestId, answer, requesterKey: device.publicHex, signature, stagedAt: new Date().toISOString(), cursor: String(this.attestations.length + 1) })
  }

  private async route (req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as AssocDecision : undefined
    const path = (req.url ?? '').split('?')[0]
    const send = (status: number, json: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)) }
    if (req.method === 'GET' && path === '/staged-requests') { send(200, { staged: [] }); return }
    if (req.method === 'GET' && path === '/registration-decisions') { send(200, { notices: [] }); return }
    if (req.method === 'GET' && path === '/staged-association-requests') { send(200, { staged: this.associationRequests }); return }
    if (req.method === 'GET' && path === '/staged-association-attestations') { send(200, { staged: this.attestations }); return }
    if (req.method === 'GET' && path === '/association-decisions') {
      send(200, { notices: this.associationDecisions.map((d, i) => ({ ...d, cursor: String(i + 1) })) }); return
    }
    if (req.method === 'POST' && path === '/association-decisions') {
      this.associationPosts.push(body!)
      if (this.failAssociationPosts) { send(503, {}); return }
      this.associationDecisions.push(body!)
      send(200, { cursor: String(this.associationDecisions.length) }); return
    }
    send(404, {})
  }

  readonly fetch: typeof fetch = async (input, init) => fetch(String(input).replace(PUBLIC_URL, this.origin), init)
}

function restBinding (s: Setup, srv: RegistrarServer): ReturnType<typeof createRestRegistrationSyncBinding> {
  return createRestRegistrationSyncBinding({
    getEngine: s.deps.getEngine,
    loadTransport: () => class extends RestRegistrationTransport {
      constructor (o: { baseUrl: string }) { super({ baseUrl: o.baseUrl, fetchImpl: srv.fetch }) }
    },
    fetchJson: async (url, init) => srv.fetch(url, init === undefined ? undefined : { method: init.method, body: init.body, headers: { 'content-type': 'application/json' } }),
    createSigner: async () => s.officerSign
  })
}

describe('bridge importers — REST association, drop folder and phone flow against the real engines', function () {
  this.timeout(180_000)
  let server: RegistrarServer | undefined
  afterEach(async () => { await server?.stop(); server = undefined })

  it('REST association: sync #1 imports (Route rest) and posts the challenge; sync #2 associates; a peer-route row is untouched; a re-sync posts nothing', async () => {
    const s = await setup()
    server = new RegistrarServer()
    await server.start()
    const srv = server
    const binding = restBinding(s, srv)

    const device = randomTestKeyPair()
    const init = associationInit(s, await newRegistrant(s), device)
    await srv.stageRequest(init, device)
    // A peer-delivered (no route) pending request in the same database.
    const peerDevice = randomTestKeyPair()
    const peerInit = associationInit(s, await newRegistrant(s), peerDevice)
    await s.assoc.submitAssociationRequest(peerInit, peerDevice.publicHex, await signerFor(peerDevice)(digestToBytes(computeAssociationRequestDigest(peerInit, peerDevice.publicHex))))

    const first = await binding.syncNow({ authorityId: s.auth.authority.id })
    expect(first.imported).to.equal(1)
    expect(first.errorItemIds).to.deep.equal([])
    expect(await routeOf(s, 'AssociationRequest', init.id)).to.equal('rest')
    expect(await assocStatus(s, init.id)).to.equal('c')
    expect(srv.associationDecisions).to.have.length(1)
    const challenge = srv.associationDecisions[0]!
    expect(challenge).to.include({ requestId: init.id, status: 'c' })
    expect(challenge.challengeNonce).to.be.a('string').and.not.equal('')
    // The REST pass never challenged (nor posted) the peer-route request.
    expect(await assocStatus(s, peerInit.id)).to.equal('p')
    expect(await routeOf(s, 'AssociationRequest', peerInit.id)).to.equal(null)
    expect(srv.associationPosts.map((d) => d.requestId)).to.not.include(peerInit.id)

    await srv.stageAnswer({ requestId: init.id, nonce: challenge.challengeNonce!, attestation: attestation() }, device)
    const second = await binding.syncNow({ authorityId: s.auth.authority.id })
    expect(second.errorItemIds).to.deep.equal([])
    expect(await assocStatus(s, init.id)).to.equal('a')
    expect(await s.assoc.getAssociation(init.registrantId, device.publicHex)).to.not.equal(undefined)
    expect(srv.associationDecisions.map((d) => [d.requestId, d.status])).to.deep.equal([[init.id, 'c'], [init.id, 'a']])
    expect(await assocStatus(s, peerInit.id)).to.equal('p')

    // Re-sync: every decision the bridge already holds stays unposted.
    const postsBefore = srv.associationPosts.length
    const third = await binding.syncNow({ authorityId: s.auth.authority.id })
    expect(third).to.include({ imported: 0, pending: 0 })
    expect(srv.associationPosts).to.have.length(postsBefore)
  })

  it('REST association: a failed decision POST is retried on the next sync', async () => {
    const s = await setup()
    server = new RegistrarServer()
    await server.start()
    const srv = server
    const binding = restBinding(s, srv)
    const device = randomTestKeyPair()
    const init = associationInit(s, await newRegistrant(s), device)
    await srv.stageRequest(init, device)

    srv.failAssociationPosts = true
    const first = await binding.syncNow({ authorityId: s.auth.authority.id })
    expect(await assocStatus(s, init.id)).to.equal('c')
    expect(srv.associationDecisions).to.deep.equal([])
    expect(srv.associationPosts.length).to.be.greaterThan(0)
    expect(first.errorItemIds).to.include(init.id)

    srv.failAssociationPosts = false
    const second = await binding.syncNow({ authorityId: s.auth.authority.id })
    expect(second.errorItemIds).to.deep.equal([])
    expect(srv.associationDecisions.map((d) => [d.requestId, d.status])).to.deep.equal([[init.id, 'c']])
    // The retried challenge carries the nonce the engine holds.
    expect(srv.associationDecisions[0]!.challengeNonce).to.equal((await s.assoc.getAssociationRequest(init.id))?.challengeNonce)
  })

  it('drop folder: registration and association round trips through createFilesystemBridgeSyncBinding over <root>/registration and <root>/association', async () => {
    const s = await setup()
    const root = await mkdtemp(join(tmpdir(), 'bridge-importers-fs-'))
    tempDirs.push(root)
    const binding = createFilesystemBridgeSyncBinding({ getEngine: s.deps.getEngine, openBridge: () => openFilesystemBridge(root), createSigner: async () => s.officerSign })

    const regSubmitter = new FilesystemRegistrationTransport({ rootDir: join(root, 'registration'), computeDigest: schemaDigest(s) })
    const approveInit = registrationInit(s.auth.authority.id)
    const rejectInit = registrationInit(s.auth.authority.id)
    const k1 = randomTestKeyPair()
    const k2 = randomTestKeyPair()
    await regSubmitter.submitRequest(approveInit, k1.publicHex, signerFor(k1))
    await regSubmitter.submitRequest(rejectInit, k2.publicHex, signerFor(k2))

    const assocDevice = fsAssociationDevice(root)
    const device = randomTestKeyPair()
    const init = associationInit(s, await newRegistrant(s), device)
    await assocDevice.submitRequest(init, device.publicHex, signerFor(device))

    const first = await binding.syncNow({ authorityId: s.auth.authority.id })
    expect(first.imported).to.equal(3)
    expect(first.errorItemIds).to.deep.equal([])
    expect(await routeOf(s, 'RegistrationRequest', approveInit.id)).to.equal('filesystem')
    expect(await routeOf(s, 'AssociationRequest', init.id)).to.equal('filesystem')
    const challenge = (await assocDevice.pollDecisions()).find((n) => n.requestId === init.id && n.status === 'c')
    expect(challenge?.challengeNonce).to.be.a('string')
    expect(await regSubmitter.pollDecisions()).to.deep.equal([])

    await approveRegistration(s, approveInit.id)
    await s.reg.rejectRegistrationRequest(rejectInit.id, { checklist: ['id'], rejectionReason: 'Not on the roll' }, s.officerSign)
    await assocDevice.submitAttestation({ requestId: init.id, nonce: challenge!.challengeNonce!, attestation: attestation() }, device.publicHex, signerFor(device))

    const second = await binding.syncNow({ authorityId: s.auth.authority.id })
    expect(second.errorItemIds).to.deep.equal([])
    expect((await regSubmitter.pollDecisions()).map((n) => [n.requestId, n.status])).to.have.deep.members([[approveInit.id, 'a'], [rejectInit.id, 'r']])
    expect(await readdir(join(root, 'registration', 'decisions'))).to.have.length(2)
    expect(await assocStatus(s, init.id)).to.equal('a')
    expect((await assocDevice.pollDecisions()).map((n) => [n.requestId, n.status])).to.deep.equal([[init.id, 'c'], [init.id, 'a']])

    // Re-sync writes nothing new.
    await binding.syncNow({ authorityId: s.auth.authority.id })
    expect(await readdir(join(root, 'registration', 'decisions'))).to.have.length(2)
    expect(await assocDevice.pollDecisions()).to.have.length(2)
  })

  it('phone: picked files in (garbage + other authority counted), one decision bundle out, unpacked into the folder; association takes two round trips', async () => {
    const s = await setup()
    const root = await mkdtemp(join(tmpdir(), 'bridge-importers-phone-'))
    tempDirs.push(root)
    const regSubmitter = new FilesystemRegistrationTransport({ rootDir: join(root, 'registration'), computeDigest: schemaDigest(s) })
    const assocDevice = fsAssociationDevice(root)

    const approveInit = registrationInit(s.auth.authority.id)
    const rejectInit = registrationInit(s.auth.authority.id)
    const foreignInit = registrationInit('some-other-authority')
    for (const i of [approveInit, rejectInit, foreignInit]) {
      const k = randomTestKeyPair()
      await regSubmitter.submitRequest(i, k.publicHex, signerFor(k))
    }
    const device = randomTestKeyPair()
    const init = associationInit(s, await newRegistrant(s), device)
    await assocDevice.submitRequest(init, device.publicHex, signerFor(device))

    const readFolder = async (dir: string): Promise<Array<{ name: string, text: string }>> => {
      let names: string[] = []
      try { names = await readdir(dir) } catch { return [] }
      return Promise.all(names.map(async (name) => ({ name, text: await readFile(join(dir, name), 'utf8') })))
    }
    const picked1 = [
      ...await readFolder(join(root, 'registration', 'requests')),
      ...await readFolder(join(root, 'association', 'requests')),
      { name: 'notes.txt', text: 'not json {' }
    ]
    expect(picked1).to.have.length(5)

    // Round trip 1: import, decide, export, unpack.
    const import1 = await importPickedBridgeFiles({ deps: s.deps, authorityId: s.auth.authority.id, files: picked1, sign: s.officerSign })
    expect(import1).to.include({ imported: 3, pending: 0, otherAuthority: 1 })
    expect(import1.unreadable).to.deep.equal({ 'not-json': 1 })
    expect(import1.errorItemIds).to.deep.equal([])
    expect(await routeOf(s, 'RegistrationRequest', approveInit.id)).to.equal('filesystem')
    expect(await assocStatus(s, init.id)).to.equal('c')

    await approveRegistration(s, approveInit.id)
    await s.reg.rejectRegistrationRequest(rejectInit.id, { checklist: ['id'], rejectionReason: 'Not on the roll' }, s.officerSign)

    const export1 = await buildFilesystemDecisionExport(s.deps, s.auth.authority.id)
    expect(export1).to.include({ registrationCount: 2, associationCount: 1 })
    expect(await unpackDecisionBundle(root, export1.text, { expectAuthorityId: s.auth.authority.id })).to.deep.equal({ written: 3, alreadyPresent: 0 })
    let refusal: unknown
    try { await unpackDecisionBundle(root, export1.text, { expectAuthorityId: 'some-other-authority' }) } catch (err) { refusal = err }
    expect(refusal).to.be.instanceOf(Error)

    expect((await regSubmitter.pollDecisions()).map((n) => [n.requestId, n.status])).to.have.deep.members([[approveInit.id, 'a'], [rejectInit.id, 'r']])
    const challenge = (await assocDevice.pollDecisions()).find((n) => n.requestId === init.id && n.status === 'c')
    expect(challenge?.challengeNonce).to.equal((await s.assoc.getAssociationRequest(init.id))?.challengeNonce)

    // Round trip 2: the device's answer comes back in; the decision goes out.
    await assocDevice.submitAttestation({ requestId: init.id, nonce: challenge!.challengeNonce!, attestation: attestation() }, device.publicHex, signerFor(device))
    const picked2 = await readFolder(join(root, 'association', 'attestations'))
    expect(picked2).to.have.length(1)
    const import2 = await importPickedBridgeFiles({ deps: s.deps, authorityId: s.auth.authority.id, files: picked2, sign: s.officerSign })
    expect(import2.errorItemIds).to.deep.equal([])
    expect(await assocStatus(s, init.id)).to.equal('a')

    const export2 = await buildFilesystemDecisionExport(s.deps, s.auth.authority.id)
    expect(export2).to.include({ registrationCount: 2, associationCount: 1 })
    expect(await unpackDecisionBundle(root, export2.text, { expectAuthorityId: s.auth.authority.id })).to.deep.equal({ written: 1, alreadyPresent: 2 })
    expect((await assocDevice.pollDecisions()).map((n) => [n.requestId, n.status])).to.deep.equal([[init.id, 'c'], [init.id, 'a']])
    expect(await s.assoc.getAssociation(init.registrantId, device.publicHex)).to.not.equal(undefined)
  })
  it('phone: with Encrypted Intake off nothing is stored and every request is an error; once it is on, the same files import', async () => {
    const s = await setup({ intake: false })
    const root = await mkdtemp(join(tmpdir(), 'bridge-importers-intake-'))
    tempDirs.push(root)
    const regSubmitter = new FilesystemRegistrationTransport({ rootDir: join(root, 'registration'), computeDigest: schemaDigest(s) })
    const inits = [registrationInit(s.auth.authority.id), registrationInit(s.auth.authority.id)]
    for (const i of inits) {
      const k = randomTestKeyPair()
      await regSubmitter.submitRequest(i, k.publicHex, signerFor(k))
    }
    const dir = join(root, 'registration', 'requests')
    const picked = await Promise.all((await readdir(dir)).map(async (name) => ({ name, text: await readFile(join(dir, name), 'utf8') })))
    expect(picked).to.have.length(2)

    const off = await importPickedBridgeFiles({ deps: s.deps, authorityId: s.auth.authority.id, files: picked, sign: s.officerSign })
    expect(off).to.include({ imported: 0 })
    expect(off.errorItemIds).to.have.members(inits.map((i) => i.id))
    for (const i of inits) expect(await s.reg.getRegistrationRequest(i.id), `${i.id} stored while intake is off`).to.equal(undefined)

    await provisionTestIntakeRecipient(s.auth.ctx, s.auth.authority.id)
    const on = await importPickedBridgeFiles({ deps: s.deps, authorityId: s.auth.authority.id, files: picked, sign: s.officerSign })
    expect(on).to.include({ imported: 2, pending: 0 })
    expect(on.errorItemIds).to.deep.equal([])
    for (const i of inits) expect(await routeOf(s, 'RegistrationRequest', i.id)).to.equal('filesystem')
  })
})
