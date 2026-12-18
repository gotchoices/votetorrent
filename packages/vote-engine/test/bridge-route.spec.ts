/**
 * bridge-route.spec.ts — the delivery route on intake requests, against the real engines.
 *
 *   - `Route` is recorded on submit (registration and association) and read back;
 *     `listRequestIdsByRoute` lists one route's requests only.
 *   - `processPendingAssociationRequests` handles one route per pass: a bridge-route pass touches
 *     only that bridge's requests and publishes only to that bridge; the default pass (no route)
 *     touches only peer/direct rows. A challenge therefore always goes back the way its request
 *     came.
 *   - a re-association (sentinel registrant) request cannot arrive over a bridge.
 *   - `parseBridgeStagedFile` reads the transports' own staged files; `formatDecisionBundle` /
 *     `unpackDecisionBundle` carry a phone's decisions into a bridge root, idempotently.
 */
import 'reflect-metadata'
import { expect } from 'chai'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import { REASSOCIATION_UNRESOLVED_REGISTRANT_ID } from '@votetorrent/vote-core'
import type { AssociationRequestInit, DeviceAttestation, RegisterInit, RegistrationRequestInit, Signature } from '@votetorrent/vote-core'
import { createTestNetwork, addTestAuthority, makeTestSignCallback, provisionTestIntakeRecipient } from './fixtures/test-context.js'
import type { TestAuthorityContext } from './fixtures/test-context.js'
import { randomTestKeyPair, type TestKeyPair } from './fixtures/keys.js'
import { AssociationEngine } from '../src/association/association-engine.js'
import { RegistrationEngine } from '../src/registration/registration-engine.js'
import type { IAssociationRequestIntake, AssociationDecisionDocument, StagedAssociationRequest, StagedAttestation } from '../src/association/transport/filesystem-association-transport.js'
import { computeAssociationAttestationDigest, computeAssociationRequestDigest } from '../src/association/transport/association-request-digest.js'
import { BridgeBundleError, formatDecisionBundle, parseBridgeStagedFile, parseDecisionBundle } from '../src/bridge/bridge-files.js'
import { openFilesystemBridge, unpackDecisionBundle } from '../src/bridge/filesystem-bridge.js'
import { FilesystemAssociationTransport } from '../src/association/transport/filesystem-association-transport.js'
import { FilesystemRegistrationTransport } from '../src/registration/transport/filesystem-registration-transport.js'
import { toIsoZDatetime } from '../src/signing/ceremony-helpers.js'
import { digestToBytes } from '../src/utils.js'
import type { EngineContext } from '../src/types.js'

const tempDirs: string[] = []
after(async () => { await Promise.all(tempDirs.map(async (d) => rm(d, { recursive: true, force: true }))) })

async function tempRoot (label: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `bridge-route-${label}-`))
  tempDirs.push(root)
  return root
}

function signerFor (key: TestKeyPair): (digest: Uint8Array) => Promise<Signature> {
  return async (digest) => ({ signature: bytesToHex(secp256k1.sign(digest, hexToBytes(key.privateHex))), signerKey: key.publicHex, signerUserId: '' })
}

function attestation (): DeviceAttestation {
  return { publicKey: `route-device-${crypto.randomUUID()}`, deviceId: `route-device-id-${crypto.randomUUID()}`, attestationTime: Date.now(), certificateChain: ['cert-a', 'cert-b'] }
}

interface Setup { auth: TestAuthorityContext, engine: AssociationEngine, officerSign: (d: Uint8Array) => Promise<Signature> }

async function setup (): Promise<Setup> {
  const auth = await addTestAuthority(await createTestNetwork())
  return { auth, engine: new AssociationEngine(auth.ctx), officerSign: makeTestSignCallback(auth.user) }
}

async function newRegistrant (s: Setup): Promise<string> {
  const id = `route-registrant-${crypto.randomUUID()}`
  await new RegistrationEngine(s.auth.ctx).createRegistrant(
    { id, authorityId: s.auth.authority.id, privateCid: 'route-private-cid', expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000) },
    s.officerSign
  )
  return id
}

async function signedRequest (s: Setup, registrantId: string, device: TestKeyPair): Promise<StagedAssociationRequest> {
  const init: AssociationRequestInit = { id: crypto.randomUUID(), authorityId: s.auth.authority.id, registrantId, deviceKey: device.publicHex, submittedAt: toIsoZDatetime(Date.now()) }
  const signature = await signerFor(device)(digestToBytes(computeAssociationRequestDigest(init, device.publicHex)))
  return { version: 1, requestId: init.id, init, requesterKey: device.publicHex, signature, stagedAt: new Date().toISOString(), cursor: '' }
}

/** An in-memory intake that records what the driver publishes to it. */
function captureIntake (attestations: StagedAttestation[] = []): IAssociationRequestIntake & { published: Array<Omit<AssociationDecisionDocument, 'version'>> } {
  const published: Array<Omit<AssociationDecisionDocument, 'version'>> = []
  return {
    published,
    readStagedRequests: async () => [],
    readStagedAttestations: async () => attestations,
    publishDecision: async (d) => { published.push(d); return String(published.length) }
  }
}

async function status (s: Setup, id: string): Promise<unknown> {
  return (await s.auth.ctx.db.prepare('select Status from Registration.AssociationRequest where Id = :id').get({ id }))?.Status
}

function schemaRegistrationDigest (ctx: EngineContext) {
  return async (init: RegistrationRequestInit, requesterKey: string): Promise<Uint8Array> => {
    const cid = await ctx.db.prepare('select Digest(:p) as d').get({ p: JSON.stringify(init.payload) })
    const row = await ctx.db
      .prepare('select Digest(:id, :a, :k, :t, :b, :c, :s) as d')
      .get({ id: init.id, a: init.authorityId, k: requesterKey, t: init.issuerType ?? 'registrant', b: init.bridgeId ?? null, c: cid!.d as string, s: init.submittedAt })
    return digestToBytes(row!.d as string)
  }
}

function registrationInit (authorityId: string): RegistrationRequestInit {
  const payload: RegisterInit = {
    registrant: { id: crypto.randomUUID(), authorityId, expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000) },
    private: { expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000), details: [] }
  }
  return { id: crypto.randomUUID(), authorityId, payload, submittedAt: toIsoZDatetime(Date.now()) }
}

describe('intake delivery route — recorded on submit, scoping the association driver', function () {
  this.timeout(120_000)

  it('records Route on both request tables and lists one route at a time', async () => {
    const s = await setup()
    await provisionTestIntakeRecipient(s.auth.ctx, s.auth.authority.id)
    const reg = new RegistrationEngine(s.auth.ctx)
    const digest = schemaRegistrationDigest(s.auth.ctx)
    const voter = randomTestKeyPair()
    const ids: Record<string, string> = {}
    for (const route of ['rest', 'filesystem', undefined] as const) {
      const init = registrationInit(s.auth.authority.id)
      const sig = await signerFor(voter)(await digest(init, voter.publicHex))
      await reg.submitRegistrationRequest(init, voter.publicHex, sig, route === undefined ? undefined : { route })
      ids[route ?? 'none'] = init.id
    }
    expect((await reg.getRegistrationRequest(ids.rest!))?.route).to.equal('rest')
    expect((await reg.getRegistrationRequest(ids.filesystem!))?.route).to.equal('filesystem')
    expect((await reg.getRegistrationRequest(ids.none!))?.route).to.equal(undefined)
    expect(await reg.listRequestIdsByRoute(s.auth.authority.id, 'filesystem')).to.deep.equal([ids.filesystem])
    expect(await reg.listRequestIdsByRoute(s.auth.authority.id, 'rest')).to.deep.equal([ids.rest])

    const init = registrationInit(s.auth.authority.id)
    const sig = await signerFor(voter)(await digest(init, voter.publicHex))
    let refused: unknown
    try { await reg.submitRegistrationRequest(init, voter.publicHex, sig, { route: 'carrier-pigeon' as never }) } catch (err) { refused = err }
    expect(String(refused)).to.match(/unknown route/)
    expect(await reg.getRegistrationRequest(init.id)).to.equal(undefined)

    const assocRequest = await signedRequest(s, await newRegistrant(s), randomTestKeyPair())
    await s.engine.submitAssociationRequest(assocRequest.init, assocRequest.requesterKey, assocRequest.signature, { route: 'filesystem' })
    expect((await s.engine.getAssociationRequest(assocRequest.requestId))?.route).to.equal('filesystem')
    expect(await s.engine.listRequestIdsByRoute(s.auth.authority.id, 'filesystem')).to.deep.equal([assocRequest.requestId])
    expect(await s.engine.listRequestIdsByRoute(s.auth.authority.id, 'rest')).to.deep.equal([])
  })

  it('a bridge pass challenges only its own requests and publishes only to its own bridge; the default pass leaves bridge rows alone', async () => {
    const s = await setup()
    const bridgeDevice = randomTestKeyPair()
    const peerDevice = randomTestKeyPair()
    const viaBridge = await signedRequest(s, await newRegistrant(s), bridgeDevice)
    const viaPeer = await signedRequest(s, await newRegistrant(s), peerDevice)
    await s.engine.submitAssociationRequest(viaBridge.init, viaBridge.requesterKey, viaBridge.signature, { route: 'rest' })
    await s.engine.submitAssociationRequest(viaPeer.init, viaPeer.requesterKey, viaPeer.signature)

    // The default (peer) pass: only the routeless request is challenged, and only it is published.
    const peer = captureIntake()
    expect((await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, peer)).challengesIssued).to.equal(1)
    expect(peer.published.map((d) => d.requestId)).to.deep.equal([viaPeer.requestId])
    expect(await status(s, viaBridge.requestId)).to.equal('p')

    // A filesystem pass sees nothing of the REST bridge's request.
    const fs = captureIntake()
    expect((await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, fs, { route: 'filesystem' })).challengesIssued).to.equal(0)
    expect(fs.published).to.deep.equal([])

    // The REST pass challenges its own request and publishes only that.
    const rest = captureIntake()
    expect((await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, rest, { route: 'rest' })).challengesIssued).to.equal(1)
    expect(rest.published.map((d) => [d.requestId, d.status])).to.deep.equal([[viaBridge.requestId, 'c']])
    const nonce = rest.published[0]!.challengeNonce!

    // The bridge device's answer, offered to the PEER pass, is not that pass's to decide.
    const answer = { requestId: viaBridge.requestId, nonce, attestation: attestation() }
    const answerSig = await signerFor(bridgeDevice)(digestToBytes(computeAssociationAttestationDigest(answer)))
    const staged: StagedAttestation = { version: 1, requestId: answer.requestId, answer, requesterKey: bridgeDevice.publicHex, signature: answerSig, stagedAt: new Date().toISOString(), cursor: '1' }
    const peerAgain = captureIntake([staged])
    expect(await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, peerAgain)).to.include({ associated: 0, rejected: 0 })
    expect(peerAgain.published).to.deep.equal([])
    expect(await status(s, viaBridge.requestId)).to.equal('c')

    // Offered to the REST pass, it associates and the decision goes to the REST bridge.
    const restAgain = captureIntake([staged])
    expect(await s.engine.processPendingAssociationRequests(s.auth.authority.id, s.officerSign, restAgain, { route: 'rest' })).to.include({ associated: 1, rejected: 0 })
    expect(restAgain.published.map((d) => [d.requestId, d.status])).to.deep.equal([[viaBridge.requestId, 'a']])
    expect(await status(s, viaBridge.requestId)).to.equal('a')
  })

  it('refuses a re-association (sentinel registrant) request that names a bridge route, writing no row', async () => {
    const s = await setup()
    const device = randomTestKeyPair()
    const init: AssociationRequestInit = { id: crypto.randomUUID(), authorityId: s.auth.authority.id, registrantId: REASSOCIATION_UNRESOLVED_REGISTRANT_ID, deviceKey: device.publicHex, submittedAt: toIsoZDatetime(Date.now()) }
    const signature = await signerFor(device)(digestToBytes(computeAssociationRequestDigest(init, device.publicHex)))
    let refused: unknown
    try { await s.engine.submitAssociationRequest(init, device.publicHex, signature, { route: 'filesystem' }) } catch (err) { refused = err }
    expect(String(refused)).to.match(/re-association request cannot arrive over a bridge/)
    expect(await s.engine.getAssociationRequest(init.id)).to.equal(undefined)
  })
})

describe('bridge files — staged-file parsing and the phone decision bundle', function () {
  this.timeout(60_000)

  it('parses each staged document the drop-folder transports write, and refuses malformed files with a fixed code', async () => {
    const s = await setup()
    const root = await tempRoot('parse')
    const device = randomTestKeyPair()
    const regTransport = new FilesystemRegistrationTransport({ rootDir: join(root, 'registration'), computeDigest: schemaRegistrationDigest(s.auth.ctx) })
    const assocTransport = new FilesystemAssociationTransport({
      rootDir: join(root, 'association'),
      computeDigest: async (init, key) => digestToBytes(computeAssociationRequestDigest(init, key)),
      computeAttestationDigest: async (answer) => digestToBytes(computeAssociationAttestationDigest(answer))
    })
    const regInit = registrationInit(s.auth.authority.id)
    await regTransport.submitRequest(regInit, device.publicHex, signerFor(device))
    const assocInit: AssociationRequestInit = { id: crypto.randomUUID(), authorityId: s.auth.authority.id, registrantId: 'r-1', deviceKey: device.publicHex, submittedAt: toIsoZDatetime(Date.now()) }
    await assocTransport.submitRequest(assocInit, device.publicHex, signerFor(device))
    await assocTransport.submitAttestation({ requestId: assocInit.id, nonce: 'n-1', attestation: attestation() }, device.publicHex, signerFor(device))

    const readOne = async (dir: string): Promise<{ name: string, text: string }> => {
      const name = (await readdir(dir)).find((f) => f.endsWith('.json'))!
      return { name, text: await readFile(join(dir, name), 'utf8') }
    }
    const reg = await readOne(join(root, 'registration', 'requests'))
    const parsedReg = parseBridgeStagedFile(reg.text, reg.name)
    expect(parsedReg.kind).to.equal('registration-request')
    if (parsedReg.kind === 'registration-request') {
      expect(parsedReg.doc.requestId).to.equal(regInit.id)
      expect(parsedReg.doc.cursor).to.equal(reg.name.slice(0, 16))
    }
    const req = await readOne(join(root, 'association', 'requests'))
    expect(parseBridgeStagedFile(req.text).kind).to.equal('association-request')
    const att = await readOne(join(root, 'association', 'attestations'))
    const parsedAtt = parseBridgeStagedFile(att.text)
    expect(parsedAtt.kind).to.equal('association-attestation')

    expect(parseBridgeStagedFile('not json')).to.deep.equal({ kind: 'refused', reason: 'not-json' })
    expect(parseBridgeStagedFile(JSON.stringify({ version: 2, requestId: 'x' }))).to.deep.equal({ kind: 'refused', reason: 'unknown-version' })
    expect(parseBridgeStagedFile(JSON.stringify({ version: 1, requestId: '../etc' }))).to.deep.equal({ kind: 'refused', reason: 'bad-request-id' })
    const mismatched = JSON.parse(reg.text) as { init: { id: string } }
    mismatched.init.id = 'other-id'
    expect(parseBridgeStagedFile(JSON.stringify(mismatched)).kind).to.equal('refused')
    const unsigned = JSON.parse(req.text) as Record<string, unknown>
    delete unsigned.signature
    expect(parseBridgeStagedFile(JSON.stringify(unsigned))).to.include({ kind: 'refused', reason: 'missing-member' })
  })

  it('a phone bundle unpacks into the bridge root as decision files the registrar reads, and a second unpack writes nothing', async () => {
    const root = await tempRoot('unpack')
    const { text, fileName, bundle } = formatDecisionBundle({
      authorityId: 'auth-1',
      registration: [{ requestId: 'reg-1', status: 'a', decidedAt: '2026-12-09T00:00:00.000Z' }, { requestId: 'reg-2', status: 'r', reason: 'Not on the roll', decidedAt: '2026-12-09T00:00:01.000Z' }],
      association: [{ requestId: 'assoc-1', status: 'c', challengeNonce: 'nonce-1', decidedAt: '2026-12-09T00:00:02.000Z' }],
      now: new Date('2026-12-09T05:06:07.890Z')
    })
    expect(fileName).to.equal('votetorrent-decisions-20261209T050607Z.json')
    expect(parseDecisionBundle(text)).to.deep.equal(bundle)

    expect(await unpackDecisionBundle(root, text, { expectAuthorityId: 'auth-1' })).to.deep.equal({ written: 3, alreadyPresent: 0 })
    const bridge = openFilesystemBridge(root)
    const reg = await bridge.registration.pollDecisions()
    expect(reg.map((n) => [n.requestId, n.status, n.reason])).to.deep.equal([['reg-1', 'a', undefined], ['reg-2', 'r', 'Not on the roll']])
    const assoc = await bridge.association.pollDecisions()
    expect(assoc.map((n) => [n.requestId, n.status, n.challengeNonce])).to.deep.equal([['assoc-1', 'c', 'nonce-1']])

    expect(await unpackDecisionBundle(root, text)).to.deep.equal({ written: 0, alreadyPresent: 3 })
    expect(await bridge.registration.pollDecisions()).to.have.length(2)

    let wrongAuthority: unknown
    try { await unpackDecisionBundle(root, text, { expectAuthorityId: 'auth-2' }) } catch (err) { wrongAuthority = err }
    expect(String(wrongAuthority)).to.match(/different authority/)
    for (const [bad, code] of [['{', 'not-json'], ['{"version":1}', 'not-a-bundle']] as const) {
      let err: unknown
      try { parseDecisionBundle(bad) } catch (e) { err = e }
      expect(err).to.be.instanceOf(BridgeBundleError)
      expect((err as BridgeBundleError).code).to.equal(code)
    }
    const badEntry = JSON.parse(text) as { registration: Array<{ status: string }> }
    badEntry.registration[0]!.status = 'approved'
    let entryErr: unknown
    try { parseDecisionBundle(JSON.stringify(badEntry)) } catch (e) { entryErr = e }
    expect((entryErr as BridgeBundleError).code).to.equal('bad-entry')
  })
})
