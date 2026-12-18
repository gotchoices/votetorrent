/**
 * bridge-filesystem-registration.spec.ts — the FILESYSTEM registration bridge, end to end, against
 * the REAL engine on a database prepared the production way (`createTestNetwork()` goes through
 * `NetworksEngine.create()`, so both the core schema and the separate `Registration` schema exist).
 *
 * What the existing transport specs do NOT cover and this one does:
 *   - a staged drop-file is IMPORTED into `Registration.RegistrationRequest` by the real
 *     `RegistrationEngine.submitRegistrationRequest` (the schema's SignatureValid / BridgeIdValid
 *     CHECKs run, not a test-local digest issuer);
 *   - a bridge-issued request (IssuerType 'bridge', a registered `Registration.RegistrationBridgeKey`)
 *     next to a registrant-issued one;
 *   - an officer approves one through the real accept ceremony (SignatureTasksEngine -> register())
 *     and rejects the other (rejectRegistrationRequest);
 *   - the decisions go back out through `publishRegistrationDecision(<the filesystem transport>)`
 *     and the external side reads them with `pollDecisions()`;
 *   - a tampered staged file is refused at import.
 *
 * The external registration system is simulated by a SECOND `FilesystemRegistrationTransport`
 * instance over the same directory (the submitter side). Its `computeDigest` evaluates the schema's
 * own `Digest()` function (the authority's database is used only as the function host, the same way
 * association-request-processing.spec.ts computes its digests) — never a TypeScript re-implementation.
 */
import 'reflect-metadata'
import { expect } from 'chai'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import type { RegisterInit, RegistrantSignatureTask, RegistrationRequestInit, Signature } from '@votetorrent/vote-core'
import { createTestNetwork, addTestAuthority, makeTestSignCallback, provisionTestIntakeRecipient } from './fixtures/test-context.js'
import type { TestAuthorityContext } from './fixtures/test-context.js'
import { randomTestKeyPair } from './fixtures/keys.js'
import type { TestKeyPair } from './fixtures/keys.js'
import { RegistrationEngine } from '../src/registration/registration-engine.js'
import { SignatureTasksEngine } from '../src/tasks/signature-tasks-engine.js'
import { FilesystemRegistrationTransport } from '../src/registration/transport/filesystem-registration-transport.js'
import type { RequestDigestFn } from '../src/registration/transport/filesystem-registration-transport.js'
import { toIsoZDatetime } from '../src/signing/ceremony-helpers.js'
import { digestToBytes } from '../src/utils.js'
import type { EngineContext } from '../src/types.js'

const tempDirs: string[] = []
after(async () => { await Promise.all(tempDirs.map(async (d) => rm(d, { recursive: true, force: true }))) })

function signerFor (key: TestKeyPair): (digest: Uint8Array) => Promise<Signature> {
  return async (digest) => ({ signature: bytesToHex(secp256k1.sign(digest, hexToBytes(key.privateHex))), signerKey: key.publicHex, signerUserId: '' })
}

/** DG-1 exactly as `submitRegistrationRequest` evaluates it, through the schema's `Digest()`. */
function schemaDigest (ctx: EngineContext): RequestDigestFn {
  return async (init, requesterKey) => {
    const cid = await ctx.db.prepare('select Digest(:p) as d').get({ p: JSON.stringify(init.payload) })
    const row = await ctx.db
      .prepare('select Digest(:id, :a, :k, :t, :b, :c, :s) as d')
      .get({ id: init.id, a: init.authorityId, k: requesterKey, t: init.issuerType ?? 'registrant', b: init.bridgeId ?? null, c: cid!.d as string, s: init.submittedAt })
    return digestToBytes(row!.d as string)
  }
}

function makeInit (authorityId: string, extra?: Partial<RegistrationRequestInit>): RegistrationRequestInit {
  const payload: RegisterInit = {
    registrant: { id: crypto.randomUUID(), authorityId, expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000) },
    private: { expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000), details: [] }
  }
  return { id: crypto.randomUUID(), authorityId, payload, submittedAt: toIsoZDatetime(Date.now()), ...extra }
}

async function count (ctx: EngineContext, sql: string, params: Record<string, unknown> = {}): Promise<number> {
  const row = await ctx.db.prepare(sql).get(params as Record<string, string>)
  return Number(row?.n ?? 0)
}

/** The authority's import pass: every staged document goes through the real intake path. */
async function importStaged (auth: TestAuthorityContext, intake: FilesystemRegistrationTransport): Promise<{ imported: string[], refused: string[] }> {
  const engine = new RegistrationEngine(auth.ctx)
  const imported: string[] = []
  const refused: string[] = []
  for (const doc of await intake.readStagedRequests()) {
    if (await engine.getRegistrationRequest(doc.requestId)) continue
    try {
      await engine.submitRegistrationRequest(doc.init, doc.requesterKey, doc.signature)
      imported.push(doc.requestId)
    } catch {
      refused.push(doc.requestId)
    }
  }
  return { imported, refused }
}

describe('filesystem registration bridge — end to end against the real engine and the Registration schema', function () {
  this.timeout(120_000)

  it('imports a registrant-issued and a bridge-issued staged request, approves one, rejects the other, and the external side reads both decisions', async () => {
    const auth = await addTestAuthority(await createTestNetwork())
    await provisionTestIntakeRecipient(auth.ctx, auth.authority.id)
    const regEngine = new RegistrationEngine(auth.ctx)

    // The authority registers the external system's bridge key (an officer 'vrg' act).
    const bridgeKey = randomTestKeyPair()
    const bridgeId = crypto.randomUUID()
    await regEngine.registerBridgeKey({ id: bridgeId, authorityId: auth.authority.id, label: 'County roll export', key: bridgeKey.publicHex }, makeTestSignCallback(auth.user))
    expect(await count(auth.ctx, 'select count(*) as n from Registration.RegistrationBridgeKey where Id = :id', { id: bridgeId })).to.equal(1)

    const root = await mkdtemp(join(tmpdir(), 'bridge-fs-registration-'))
    tempDirs.push(root)
    const external = new FilesystemRegistrationTransport({ rootDir: root, computeDigest: schemaDigest(auth.ctx) })
    const intake = new FilesystemRegistrationTransport({ rootDir: root })

    const voter = randomTestKeyPair()
    const selfInit = makeInit(auth.authority.id)
    const bridgeInit = makeInit(auth.authority.id, { issuerType: 'bridge', bridgeId })
    await external.submitRequest(selfInit, voter.publicHex, signerFor(voter))
    await external.submitRequest(bridgeInit, bridgeKey.publicHex, signerFor(bridgeKey))

    const { imported, refused } = await importStaged(auth, intake)
    expect(refused).to.deep.equal([])
    expect(imported).to.have.members([selfInit.id, bridgeInit.id])

    // Rows land in the Registration schema, and the core schema has no such table.
    const rows: Array<Record<string, unknown>> = []
    for (const id of [bridgeInit.id, selfInit.id]) {
      rows.push((await auth.ctx.db.prepare('select Id, IssuerType, BridgeId, Status from Registration.RegistrationRequest where Id = :id').get({ id }))!)
    }
    expect(rows.map((r) => [r.Id, r.IssuerType, r.BridgeId, r.Status])).to.deep.equal([
      [bridgeInit.id, 'bridge', bridgeId, 'p'],
      [selfInit.id, 'registrant', null, 'p']
    ])
    let mainError: unknown
    try { await auth.ctx.db.prepare('select count(*) as n from main.RegistrationRequest').get({}) } catch (err) { mainError = err }
    expect(mainError, 'main.RegistrationRequest must not exist').to.be.instanceOf(Error)

    // Officer approves the bridge-issued request through the real accept ceremony ...
    const tasks = new SignatureTasksEngine({ hash: 'bridge-fs', name: 'Bridge FS', relays: [], primaryAuthorityDomainName: 'test.example' }, auth.ctx)
    const all = await tasks.getRequestedSignatures(true)
    const task = all.find((t) => t.signatureType === 'registrant' && (t as RegistrantSignatureTask).requestId === bridgeInit.id) as RegistrantSignatureTask | undefined
    expect(task, 'a registrant signature task for the bridge-issued request').to.not.equal(undefined)
    expect(task!.issuerType).to.equal('bridge')
    const officerSign = makeTestSignCallback(auth.user)
    await tasks.completeSignature(task!, { isAccepted: true, signature: await officerSign(await tasks.getSignatureDigest(task!)), sign: officerSign, decision: { checklist: ['id', 'roll'] } })

    // ... and rejects the registrant-issued one.
    await regEngine.rejectRegistrationRequest(selfInit.id, { checklist: ['id'], rejectionReason: 'Not on the county roll' }, officerSign)

    // Approval produced the CORE rows: Registrant + RegistrantPrivate (main schema, not Registration).
    const approvedId = bridgeInit.payload.registrant.id
    expect(await count(auth.ctx, 'select count(*) as n from Registrant where Id = :id', { id: approvedId })).to.equal(1)
    expect(await count(auth.ctx, 'select count(*) as n from RegistrantPrivate where RegistrantId = :id', { id: approvedId })).to.equal(1)
    expect(await count(auth.ctx, 'select count(*) as n from Registrant where Id = :id', { id: selfInit.payload.registrant.id })).to.equal(0)
    expect(await count(auth.ctx, 'select count(*) as n from ElectionRegistrant where RegistrantId = :id', { id: approvedId }), 'approval does not enroll in an election').to.equal(0)

    // FINDING (pinned): the engine's closure-aware drain `publishRegistrationDecision` cannot drive
    // the filesystem bridge. It probes `Registration.RegistrationDecision` back through its own
    // database after the publisher returns (registration-engine.ts, 'publisher-db-mismatch'), and a
    // drop-file publisher writes a FILE, not that row. The file IS written before the refusal.
    let drainError: { code?: string } | undefined
    try {
      await regEngine.publishRegistrationDecision({ authorityId: auth.authority.id, publishDecision: async (d) => intake.publishDecision(d as Parameters<typeof intake.publishDecision>[0]) }, bridgeInit.id)
    } catch (err) { drainError = err as { code?: string } }
    expect(drainError?.code).to.equal('publisher-db-mismatch')
    expect(await count(auth.ctx, 'select count(*) as n from Registration.RegistrationDecision where RequestId = :id', { id: bridgeInit.id })).to.equal(0)

    // The write-back the off-strand bridges actually use (the same shape the workflows REST sync
    // pass posts): the decided request as the engine reads it, published through the bridge.
    for (const id of [selfInit.id]) {
      const local = await regEngine.getRegistrationRequest(id)
      expect(local?.status).to.equal('r')
      await intake.publishDecision({ requestId: id, status: 'r', reason: local!.rejectionReason, decidedAt: local!.decidedAt! })
    }

    const notices = await external.pollDecisions()
    const byId = new Map(notices.map((n) => [n.requestId, n]))
    expect(byId.get(bridgeInit.id)?.status).to.equal('a')
    expect(byId.get(selfInit.id)?.status).to.equal('r')
    expect(byId.get(selfInit.id)?.reason).to.equal('Not on the county roll')
    expect(notices.filter((n) => n.requestId === bridgeInit.id)).to.have.length(1)
    const approved = await regEngine.getRegistrationRequest(bridgeInit.id)
    expect(approved?.status).to.equal('a')
  })

  it('refuses a tampered staged file at import and a bridge-issued file signed by an unregistered key, writing no row', async () => {
    const auth = await addTestAuthority(await createTestNetwork())
    await provisionTestIntakeRecipient(auth.ctx, auth.authority.id)
    const root = await mkdtemp(join(tmpdir(), 'bridge-fs-registration-tamper-'))
    tempDirs.push(root)
    const external = new FilesystemRegistrationTransport({ rootDir: root, computeDigest: schemaDigest(auth.ctx) })
    const intake = new FilesystemRegistrationTransport({ rootDir: root })

    const voter = randomTestKeyPair()
    const tampered = makeInit(auth.authority.id)
    await external.submitRequest(tampered, voter.publicHex, signerFor(voter))
    // Edit the staged document on disk after signing: the registrant id in the payload changes.
    const dir = join(root, 'requests')
    const file = (await readdir(dir)).find((f) => f.endsWith(`-${tampered.id}.json`))!
    const doc = JSON.parse(await readFile(join(dir, file), 'utf8')) as { init: RegistrationRequestInit }
    doc.init.payload.registrant.id = crypto.randomUUID()
    await writeFile(join(dir, file), JSON.stringify(doc))

    // A bridge-issued request naming a bridge id that was never registered.
    const rogue = randomTestKeyPair()
    const unregistered = makeInit(auth.authority.id, { issuerType: 'bridge', bridgeId: crypto.randomUUID() })
    await external.submitRequest(unregistered, rogue.publicHex, signerFor(rogue))

    // A genuine one alongside, so the pass is shown to import what is valid.
    const genuine = makeInit(auth.authority.id)
    await external.submitRequest(genuine, voter.publicHex, signerFor(voter))

    const { imported, refused } = await importStaged(auth, intake)
    expect(imported).to.deep.equal([genuine.id])
    expect(refused).to.have.members([tampered.id, unregistered.id])
    expect(await count(auth.ctx, 'select count(*) as n from Registration.RegistrationRequest where Id in (:a, :b)', { a: tampered.id, b: unregistered.id })).to.equal(0)
  })
})
