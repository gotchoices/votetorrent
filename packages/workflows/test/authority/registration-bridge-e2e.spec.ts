/**
 * registration-bridge-e2e.spec.ts — the REST registration bridge, end to end.
 *
 * An external registration system's REST API is played by a local `node:http` server
 * (listen(0) on 127.0.0.1). Requests reach it through the REAL `RestRegistrationTransport`
 * (a voter-issued request and a bridge-issued one, signed by a key registered in
 * `Registration.RegistrationBridgeKey`). The authority side is the REAL workflows sync pass
 * (`createRestRegistrationSyncBinding`) over the REAL `RegistrationEngine` on a database prepared
 * the production way (vote-engine's `createTestNetwork()` -> `NetworksEngine.create()`, so the
 * separate `Registration` schema exists and its SignatureValid / BridgeIdValid CHECKs run).
 *
 * Two seams are injected, both only to reach the loopback server:
 *   - `isValidRestBridgeUrl` refuses private/loopback hosts, so the configured bridge URL is a
 *     public-looking origin and every HTTP call is re-pointed at 127.0.0.1 by a fetch wrapper
 *     (`fetchJson` for the pass's own calls, `fetchImpl` for the transport's) — the bytes still
 *     cross a real socket;
 *   - the intake-policy read returns that URL instead of reading a cosigned
 *     `Registration.AuthorityIntakePolicy` row (the policy write path is covered by intake-policy specs).
 */
import 'reflect-metadata'
import { expect } from 'chai'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import type { RegisterInit, RegistrantSignatureTask, RegistrationRequestInit, Signature } from '@votetorrent/vote-core'
import { createRestRegistrationSyncBinding } from '../../src/authority/registration-bridge.js'
import { createTestNetwork, addTestAuthority, makeTestSignCallback, provisionTestIntakeRecipient } from '../../../vote-engine/test/fixtures/test-context.js'
import type { TestAuthorityContext } from '../../../vote-engine/test/fixtures/test-context.js'
import { randomTestKeyPair, type TestKeyPair } from '../../../vote-engine/test/fixtures/keys.js'
import { RegistrationEngine } from '../../../vote-engine/src/registration/registration-engine.js'
import { SignatureTasksEngine } from '../../../vote-engine/src/tasks/signature-tasks-engine.js'
import { RestRegistrationTransport } from '../../../vote-engine/src/registration/transport/rest-registration-transport.js'
import { toIsoZDatetime } from '../../../vote-engine/src/signing/ceremony-helpers.js'

const PUBLIC_URL = 'https://registrar.example.org'

interface Staged { requestId: string, init: RegistrationRequestInit, requesterKey: string, signature: Signature }
interface Posted { requestId: string, status: string, reason?: string, decidedAt: string }

/** The external registration system: stores staged requests, accepts decisions, serves both. */
class RegistrarServer {
  readonly staged: Staged[] = []
  readonly decisions: Posted[] = []
  private server?: Server
  origin = ''
  constructor (private readonly auth: TestAuthorityContext) {}

  async start (): Promise<void> {
    this.server = createServer((req, res) => { void this.route(req, res) })
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve))
    this.origin = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`
  }

  async stop (): Promise<void> { await new Promise<void>((resolve) => this.server?.close(() => resolve())) }

  /** DG-1 as the engine evaluates it, through the schema's own `Digest()` function. */
  private async digest (init: RegistrationRequestInit, requesterKey: string): Promise<string> {
    const db = this.auth.ctx.db
    const cid = await db.prepare('select Digest(:p) as d').get({ p: JSON.stringify(init.payload) })
    const row = await db.prepare('select Digest(:id, :a, :k, :t, :b, :c, :s) as d')
      .get({ id: init.id, a: init.authorityId, k: requesterKey, t: init.issuerType ?? 'registrant', b: init.bridgeId ?? null, c: cid!.d as string, s: init.submittedAt })
    return row!.d as string
  }

  private async route (req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {}
    const path = (req.url ?? '').split('?')[0]
    const send = (status: number, json: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)) }
    if (req.method === 'POST' && path === '/registration-requests/digest') {
      const init = body.init as RegistrationRequestInit
      send(200, { digest: await this.digest(init, body.requesterKey as string), submittedAt: init.submittedAt }); return
    }
    if (req.method === 'POST' && path === '/registration-requests') {
      const init = body.init as RegistrationRequestInit
      this.staged.push({ requestId: init.id, init, requesterKey: body.requesterKey as string, signature: body.signature as Signature })
      send(200, { requestId: init.id }); return
    }
    if (req.method === 'GET' && path === '/staged-requests') { send(200, { staged: this.staged }); return }
    if (req.method === 'GET' && path === '/registration-decisions') {
      send(200, { notices: this.decisions.map((d, i) => ({ ...d, cursor: String(i + 1) })) }); return
    }
    if (req.method === 'POST' && path === '/registration-decisions') { this.decisions.push(body as unknown as Posted); send(200, {}); return }
    send(404, {})
  }

  /** Re-points the configured public origin at the loopback server; the call still crosses a socket. */
  readonly fetch: typeof fetch = async (input, init) => fetch(String(input).replace(PUBLIC_URL, this.origin), init)
}

function signerFor (key: TestKeyPair): (digest: Uint8Array) => Promise<Signature> {
  return async (digest) => ({ signature: bytesToHex(secp256k1.sign(digest, hexToBytes(key.privateHex))), signerKey: key.publicHex, signerUserId: '' })
}

function makeInit (authorityId: string, extra?: Partial<RegistrationRequestInit>): RegistrationRequestInit {
  const payload: RegisterInit = {
    registrant: { id: crypto.randomUUID(), authorityId, expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000) },
    private: { expiration: toIsoZDatetime(Date.now() + 365 * 86_400_000), details: [] }
  }
  return { id: crypto.randomUUID(), authorityId, payload, submittedAt: toIsoZDatetime(Date.now()), ...extra }
}

async function count (auth: TestAuthorityContext, sql: string, params: Record<string, string>): Promise<number> {
  return Number((await auth.ctx.db.prepare(sql).get(params))?.n ?? 0)
}

describe('REST registration bridge — workflows sync pass against the real engine and the Registration schema', function () {
  this.timeout(120_000)
  let server: RegistrarServer | undefined
  afterEach(async () => { await server?.stop(); server = undefined })

  it('imports voter- and bridge-issued requests, posts the approval and the rejection back once, and the submitter reads them', async () => {
    const auth = await addTestAuthority(await createTestNetwork())
    await provisionTestIntakeRecipient(auth.ctx, auth.authority.id)
    const regEngine = new RegistrationEngine(auth.ctx)
    server = new RegistrarServer(auth)
    await server.start()
    const srv = server

    const bridgeKey = randomTestKeyPair()
    const bridgeId = crypto.randomUUID()
    await regEngine.registerBridgeKey({ id: bridgeId, authorityId: auth.authority.id, label: 'State registrar', key: bridgeKey.publicHex }, makeTestSignCallback(auth.user))

    // External side: a voter submits through the registrar, and the registrar issues one itself.
    const submitter = new RestRegistrationTransport({ baseUrl: PUBLIC_URL, fetchImpl: srv.fetch })
    const voter = randomTestKeyPair()
    const selfInit = makeInit(auth.authority.id)
    const bridgeInit = makeInit(auth.authority.id, { issuerType: 'bridge', bridgeId })
    await submitter.submitRequest(selfInit, voter.publicHex, signerFor(voter))
    await submitter.submitRequest(bridgeInit, bridgeKey.publicHex, signerFor(bridgeKey))
    // A staged document tampered at rest on the registrar (payload edited after signing).
    const tampered = makeInit(auth.authority.id)
    await submitter.submitRequest(tampered, voter.publicHex, signerFor(voter))
    srv.staged[2]!.init.payload.registrant.id = crypto.randomUUID()

    const binding = createRestRegistrationSyncBinding({
      getEngine: async <T>(name: string): Promise<T> => {
        if (name === 'intake') return { readIntakePolicy: async () => ({ restBridgeUrl: PUBLIC_URL }) } as T
        if (name === 'registration') return regEngine as unknown as T
        throw new Error(`unexpected engine ${name}`)
      },
      loadTransport: () => class extends RestRegistrationTransport {
        constructor (o: { baseUrl: string }) { super({ baseUrl: o.baseUrl, fetchImpl: srv.fetch }) }
      },
      fetchJson: async (url, init) => srv.fetch(url, init === undefined ? undefined : { method: init.method, body: init.body, headers: { 'content-type': 'application/json' } })
    })

    // Pass 1: import. The tampered document is refused by the schema and reported, nothing else.
    const first = await binding.syncNow({ authorityId: auth.authority.id })
    expect(first.imported).to.equal(2)
    expect(first.errorItemIds).to.deep.equal([tampered.id])
    expect(srv.decisions).to.deep.equal([])
    expect(await count(auth, 'select count(*) as n from Registration.RegistrationRequest where Id = :id', { id: tampered.id })).to.equal(0)
    const bridgeRow = await auth.ctx.db.prepare('select IssuerType, BridgeId, Status from Registration.RegistrationRequest where Id = :id').get({ id: bridgeInit.id })
    expect([bridgeRow?.IssuerType, bridgeRow?.BridgeId, bridgeRow?.Status]).to.deep.equal(['bridge', bridgeId, 'p'])
    expect((await regEngine.getRegistrationRequest(selfInit.id))?.status).to.equal('p')

    // Officer decisions through the real engine.
    const tasks = new SignatureTasksEngine({ hash: 'bridge-rest', name: 'Bridge REST', relays: [], primaryAuthorityDomainName: 'test.example' }, auth.ctx)
    const task = (await tasks.getRequestedSignatures(true)).find((t) => t.signatureType === 'registrant' && (t as RegistrantSignatureTask).requestId === selfInit.id) as RegistrantSignatureTask
    const officerSign = makeTestSignCallback(auth.user)
    await tasks.completeSignature(task, { isAccepted: true, signature: await officerSign(await tasks.getSignatureDigest(task)), sign: officerSign, decision: { checklist: ['id'] } })
    await regEngine.rejectRegistrationRequest(bridgeInit.id, { checklist: ['id'], rejectionReason: 'Duplicate roll entry' }, officerSign)
    expect(await count(auth, 'select count(*) as n from Registrant where Id = :id', { id: selfInit.payload.registrant.id })).to.equal(1)
    expect(await count(auth, 'select count(*) as n from Registrant where Id = :id', { id: bridgeInit.payload.registrant.id })).to.equal(0)

    // Pass 2: both decisions posted back with the engine's own DecidedAt / reason.
    const second = await binding.syncNow({ authorityId: auth.authority.id })
    expect(second.imported).to.equal(0)
    const byId = new Map(srv.decisions.map((d) => [d.requestId, d]))
    expect(srv.decisions).to.have.length(2)
    expect(byId.get(selfInit.id)?.status).to.equal('a')
    expect(byId.get(bridgeInit.id)).to.include({ status: 'r', reason: 'Duplicate roll entry' })
    expect(byId.get(selfInit.id)?.decidedAt).to.equal((await regEngine.getRegistrationRequest(selfInit.id))?.decidedAt)

    // Pass 3: nothing is re-posted.
    await binding.syncNow({ authorityId: auth.authority.id })
    expect(srv.decisions).to.have.length(2)

    // The submitter side reads the outcome.
    const notices = await submitter.pollDecisions()
    expect(notices.map((n) => [n.requestId, n.status])).to.have.deep.members([[selfInit.id, 'a'], [bridgeInit.id, 'r']])
  })

  it('refuses a staged request addressed to a different authority and one whose bridge key is not registered', async () => {
    const auth = await addTestAuthority(await createTestNetwork())
    await provisionTestIntakeRecipient(auth.ctx, auth.authority.id)
    const regEngine = new RegistrationEngine(auth.ctx)
    server = new RegistrarServer(auth)
    await server.start()
    const srv = server
    const submitter = new RestRegistrationTransport({ baseUrl: PUBLIC_URL, fetchImpl: srv.fetch })
    const rogue = randomTestKeyPair()
    const unregistered = makeInit(auth.authority.id, { issuerType: 'bridge', bridgeId: crypto.randomUUID() })
    await submitter.submitRequest(unregistered, rogue.publicHex, signerFor(rogue))
    const elsewhere = makeInit('some-other-authority')
    await submitter.submitRequest(elsewhere, rogue.publicHex, signerFor(rogue))

    const binding = createRestRegistrationSyncBinding({
      getEngine: async <T>(name: string): Promise<T> => (name === 'intake' ? { readIntakePolicy: async () => ({ restBridgeUrl: PUBLIC_URL }) } : regEngine) as T,
      loadTransport: () => class extends RestRegistrationTransport {
        constructor (o: { baseUrl: string }) { super({ baseUrl: o.baseUrl, fetchImpl: srv.fetch }) }
      },
      fetchJson: async (url, init) => srv.fetch(url, init === undefined ? undefined : { method: init.method, body: init.body, headers: { 'content-type': 'application/json' } })
    })
    const report = await binding.syncNow({ authorityId: auth.authority.id })
    expect(report.imported).to.equal(0)
    expect(report.errorItemIds).to.deep.equal([unregistered.id])
    expect(await count(auth, 'select count(*) as n from Registration.RegistrationRequest where Id = :id', { id: unregistered.id })).to.equal(0)
  })
})
