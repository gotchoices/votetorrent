// The drop-folder bridge verbs (`bridge-fs-sync`, `bridge-fs-unpack`, `bridge-fs-export`) and `bridge-sync`'s argument
// allowlist, over fake engines and a real temporary bridge root. The engines are fakes: the
// end-to-end behaviour against the real engine is `packages/workflows/test/authority/
// bridge-importers-e2e.spec.ts`. Here: the argument refusals, the unattended (no token) signer that
// refuses and is counted, the output keys, and the bundle refusal codes.

import { expect } from 'chai'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FilesystemAssociationTransport, FilesystemRegistrationTransport, formatDecisionBundle, parseDecisionBundle } from '@votetorrent/vote-engine/filesystem-bridge'
import type { IntakeDeps } from '../src/verbs/officer/intake-deps.js'
import { OFFICER_BRIDGE_VERBS, runBridgeFsExport, runBridgeFsSync, runBridgeFsUnpack, runBridgeSync } from '../src/verbs/officer/bridge-verbs.js'
import { OFFICER_VERB_ENTRIES } from '../src/verbs/officer/registry.js'
import { PRODUCTION_PARTY_ID } from '../src/attestation/marker.js'

const PARTY = 'vt-27-v'
const HASH = randomBytes(16).toString('hex')
const AID8 = randomBytes(4).toString('hex')
const AUTH = AID8 + randomBytes(12).toString('hex')
const SIG = { signature: 'ab'.repeat(32), signerKey: 'cd'.repeat(33), signerUserId: '' }

type Coded = Error & { code?: string }

interface Row { status: string, route?: string, decidedAt?: string, challengeNonce?: string, receivedAt?: string }

interface World {
  registration: Map<string, Row>
  association: Map<string, Row>
  calls: string[]
}

function makeDeps(w: World, partyId = PARTY): IntakeDeps {
  const registration = {
    getRegistrationRequest: async (id: string) => w.registration.get(id),
    submitRegistrationRequest: async (init: { id: string }, _k: string, _s: unknown, o?: { route?: string }) => {
      w.calls.push(`reg-submit:${o?.route ?? 'none'}`)
      w.registration.set(init.id, { status: 'p', route: o?.route })
      return init.id
    },
    getDuplicateClosure: async () => undefined,
    listRequestIdsByRoute: async (_a: string, route: string) => [...w.registration].filter(([, r]) => r.route === route).map(([id]) => id)
  }
  const association = {
    getAssociationRequest: async (id: string) => w.association.get(id),
    submitAssociationRequest: async (init: { id: string }, _k: string, _s: unknown, o?: { route?: string }) => {
      w.calls.push(`assoc-submit:${o?.route ?? 'none'}`)
      w.association.set(init.id, { status: 'p', route: o?.route, receivedAt: new Date().toISOString() })
      return init.id
    },
    submitAssociationAttestation: async () => undefined,
    // Like the real driver: a failed signature leaves the request pending and the batch continues.
    processPendingAssociationRequests: async (_a: string, sign: (d: Uint8Array) => Promise<unknown>, _i: unknown, o?: { route?: string }) => {
      w.calls.push(`assoc-process:${o?.route ?? 'none'}`)
      let challengesIssued = 0
      for (const row of w.association.values()) {
        if (row.status !== 'p' || row.route !== o?.route) continue
        try { await sign(new Uint8Array(32)); row.status = 'c'; challengesIssued++ } catch { /* refused */ }
      }
      return { challengesIssued, associated: 0, rejected: 0 }
    },
    listRequestIdsByRoute: async (_a: string, route: string) => [...w.association].filter(([, r]) => r.route === route).map(([id]) => id)
  }
  const engines: Record<string, unknown> = { registration, association, intake: { readIntakePolicy: async () => ({ restBridgeUrl: null }) } }
  return {
    partyId,
    posture: { kind: 'production', partyId: PARTY },
    open: async () => ({ db: {} as never, authorityId: AUTH, strandId: HASH }),
    getEngine: async <T>(name: string): Promise<T> => {
      w.calls.push(`getEngine:${name}`)
      return engines[name] as T
    },
    attestationCounts: () => { throw new Error('fake: not used') },
    intakeVault: {} as never,
    createTransports: () => { throw new Error('fake: not used') },
    officer: async () => { throw new Error('fake: not used') }
  } as unknown as IntakeDeps
}

const world = (): World => ({ registration: new Map(), association: new Map(), calls: [] })

async function refused(p: Promise<unknown>): Promise<Coded> {
  try {
    await p
  } catch (err) {
    return err as Coded
  }
  throw new Error('expected a refusal')
}

describe('officer bridge verbs: bridge-fs-sync, bridge-fs-unpack, bridge-fs-export', function () {
  this.timeout(30_000)
  const dirs: string[] = []
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'vt-bridge-verbs-'))
    dirs.push(d)
    return d
  }
  after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
  const I = { network: HASH, authority: AID8 }

  it('B1 the three drop-folder verbs are registered beside bridge-sync', () => {
    expect(Object.keys(OFFICER_BRIDGE_VERBS)).to.deep.equal(['bridge-config', 'set-bridge-url', 'bridge-sync', 'bridge-fs-sync', 'bridge-fs-unpack', 'bridge-fs-export', 'set-reassociation-mode'])
    expect(OFFICER_VERB_ENTRIES).to.include.keys('bridge-fs-sync', 'bridge-fs-unpack', 'bridge-fs-export')
  })

  it('B2 argument refusals before any engine call: bad-arg, production-party, dir-required, dir-not-absolute, dir-missing', async () => {
    const w = world()
    const root = tmp()
    expect((await refused(runBridgeFsSync(makeDeps(w), { ...I, dir: root, extra: 'x' }))).code).to.equal('bad-arg')
    expect((await refused(runBridgeFsSync(makeDeps(w, PRODUCTION_PARTY_ID), { ...I, dir: root }))).code).to.equal('production-party')
    expect((await refused(runBridgeFsSync(makeDeps(w), { ...I }))).code).to.equal('dir-required')
    expect((await refused(runBridgeFsSync(makeDeps(w), { ...I, dir: 'relative/root' }))).code).to.equal('dir-not-absolute')
    expect((await refused(runBridgeFsSync(makeDeps(w), { ...I, dir: join(root, 'nope') }))).code).to.equal('dir-missing')
    expect((await refused(runBridgeFsUnpack(makeDeps(w), { ...I, dir: root, file: join(root, 'b.json'), tokenFile: '/x' }))).code).to.equal('bad-arg')
    expect((await refused(runBridgeSync(makeDeps(w), { ...I, dir: root }))).code).to.equal('bad-arg')
    expect(w.calls).to.deep.equal([])
  })

  it('B3 bridge-fs-sync without a token imports both kinds with route filesystem, counts the refused signature, and writes a held decision', async () => {
    const w = world()
    const root = tmp()
    const reg = new FilesystemRegistrationTransport({ rootDir: join(root, 'registration') })
    await reg.submitRequest({ id: 'reg-1', authorityId: AUTH, payload: { registrant: {}, private: {} }, submittedAt: new Date().toISOString() } as never, SIG.signerKey, SIG)
    await reg.submitRequest({ id: 'reg-other', authorityId: 'another-authority', payload: { registrant: {}, private: {} }, submittedAt: new Date().toISOString() } as never, SIG.signerKey, SIG)
    const assoc = new FilesystemAssociationTransport({ rootDir: join(root, 'association') })
    await assoc.submitRequest({ id: 'assoc-1', authorityId: AUTH, registrantId: 'r-1', deviceKey: SIG.signerKey, submittedAt: new Date().toISOString() }, SIG.signerKey, SIG)

    const out = await runBridgeFsSync(makeDeps(w), { ...I, dir: root })
    expect(Object.keys(out).sort()).to.deep.equal(['errors', 'imported', 'ms', 'pending', 'signingRefused', 'syncedAt'])
    expect(out).to.include({ imported: 2, errors: 0, signingRefused: 1 })
    expect(w.calls).to.include.members(['reg-submit:filesystem', 'assoc-submit:filesystem', 'assoc-process:filesystem'])
    expect(w.registration.has('reg-other')).to.equal(false)
    expect(w.association.get('assoc-1')?.status).to.equal('p')

    // The officer decided reg-1: the next sync writes its decision file once.
    w.registration.set('reg-1', { status: 'a', route: 'filesystem', decidedAt: new Date().toISOString() })
    await runBridgeFsSync(makeDeps(w), { ...I, dir: root })
    await runBridgeFsSync(makeDeps(w), { ...I, dir: root })
    expect((await reg.pollDecisions()).map((n) => [n.requestId, n.status])).to.deep.equal([['reg-1', 'a']])
  })

  it('B4 bridge-fs-unpack writes a bundle once, then reports it present; refuses other-authority, not-json, not-a-bundle, bad-entry and unreadable files', async () => {
    const w = world()
    const root = tmp()
    const at = new Date().toISOString()
    const bundle = formatDecisionBundle({
      authorityId: AUTH,
      registration: [{ requestId: 'reg-1', status: 'a', decidedAt: at }],
      association: [{ requestId: 'assoc-1', status: 'c', challengeNonce: 'n-1', decidedAt: at }]
    })
    const file = join(root, bundle.fileName)
    writeFileSync(file, bundle.text)
    expect(await runBridgeFsUnpack(makeDeps(w), { ...I, dir: root, file })).to.include({ written: 2, alreadyPresent: 0 })
    expect(await runBridgeFsUnpack(makeDeps(w), { ...I, dir: root, file })).to.include({ written: 0, alreadyPresent: 2 })
    expect(readdirSync(join(root, 'registration', 'decisions'))).to.have.length(1)

    const write = (name: string, text: string): string => { const p = join(root, name); writeFileSync(p, text); return p }
    const other = formatDecisionBundle({ authorityId: 'another-authority', registration: [], association: [] })
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ file: write('other.json', other.text) }, 'bundle-other-authority'],
      [{ file: write('garbage.json', 'not json {') }, 'bundle-not-json'],
      [{ file: write('empty.json', '{}') }, 'bundle-not-a-bundle'],
      [{ file: write('bad.json', JSON.stringify({ ...bundle.bundle, registration: [{ requestId: '../x', status: 'a', decidedAt: at }] })) }, 'bundle-bad-entry'],
      [{ file: join(root, 'missing.json') }, 'file-unreadable'],
      [{ file: 'relative.json' }, 'file-not-absolute'],
      [{}, 'file-required']
    ]
    for (const [extra, code] of cases) {
      expect((await refused(runBridgeFsUnpack(makeDeps(w), { ...I, dir: root, ...extra }))).code, code).to.equal(code)
    }
    expect(readdirSync(join(root, 'registration', 'decisions'))).to.have.length(1)
  })

  it('B5 bridge-fs-export writes the drop-folder decisions as a new 0600 bundle the unpack verb accepts; the reply never carries the authority id', async () => {
    const w = world()
    const out = tmp()
    const at = new Date().toISOString()
    w.registration.set('reg-a', { status: 'a', route: 'filesystem', decidedAt: at })
    w.registration.set('reg-p', { status: 'p', route: 'filesystem' })
    w.registration.set('reg-rest', { status: 'a', route: 'rest', decidedAt: at })
    w.association.set('assoc-c', { status: 'c', route: 'filesystem', challengeNonce: 'n-1', receivedAt: at })

    const r = await runBridgeFsExport(makeDeps(w), { ...I, out })
    expect(Object.keys(r).sort()).to.deep.equal(['association', 'file', 'ms', 'registration'])
    expect(r).to.include({ registration: 1, association: 1 })
    expect(JSON.stringify(r)).to.not.include(AUTH)
    const file = r.file as string
    expect(statSync(file).mode & 0o777).to.equal(0o600)
    const bundle = parseDecisionBundle(readFileSync(file, 'utf8'))
    expect(bundle.authorityId).to.equal(AUTH)
    expect(bundle.registration.map((d) => [d.requestId, d.status])).to.deep.equal([['reg-a', 'a']])
    expect(bundle.association.map((d) => [d.requestId, d.status, d.challengeNonce])).to.deep.equal([['assoc-c', 'c', 'n-1']])

    // The bundle round-trips through the unpack verb into a drop folder.
    const root = tmp()
    expect(await runBridgeFsUnpack(makeDeps(w), { ...I, dir: root, file })).to.include({ written: 2, alreadyPresent: 0 })

    // Refusals: argument shape before any engine call, and never an overwrite.
    const calls = w.calls.length
    expect((await refused(runBridgeFsExport(makeDeps(w), { ...I }))).code).to.equal('out-required')
    expect((await refused(runBridgeFsExport(makeDeps(w), { ...I, out: 'relative/out' }))).code).to.equal('out-not-absolute')
    expect((await refused(runBridgeFsExport(makeDeps(w), { ...I, out: join(out, 'nope') }))).code).to.equal('out-missing')
    expect((await refused(runBridgeFsExport(makeDeps(w), { ...I, out, dir: out }))).code).to.equal('bad-arg')
    expect(w.calls.length).to.equal(calls)
    // A second export in the same second names the same file: it is refused, never overwritten.
    const text = readFileSync(file, 'utf8')
    w.registration.set('reg-b', { status: 'r', route: 'filesystem', decidedAt: at })
    try {
      const r2 = await runBridgeFsExport(makeDeps(w), { ...I, out })
      expect(r2.file).to.not.equal(file)
    } catch (err) {
      expect((err as Coded).code).to.equal('file-exists')
    }
    expect(readFileSync(file, 'utf8')).to.equal(text)
  })
})
