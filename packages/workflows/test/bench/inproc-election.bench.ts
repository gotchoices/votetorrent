/**
 * inproc-election.bench.ts — one whole election, N voters, in ONE process and ONE shared Quereus DB:
 * no network, no cadre, no strand sync, no libp2p. Every party runs the CLI's own verb bodies
 * (vote-cli `run*`) over its own deps, the way the daemon would, minus the ctl socket and the node.
 *
 * Run (from packages/workflows):
 *   INPROC_N=256 TS_NODE_PROJECT=./tsconfig.test.json npx mocha --node-option=import=./register-ts-node.mjs \
 *     --node-option=experimental-specifier-resolution=node test/bench/inproc-election.bench.ts
 *
 * Knobs: INPROC_N (voters, default 8), INPROC_REG_BATCH (voters per officer sync round, default 32),
 * INPROC_SEND_WAVE (voters sending together, default 16), INPROC_POOL_QUIET_MS (default 1000),
 * INPROC_OUT (result dir, default <os tmpdir>/inproc-election), INPROC_HEAPPROF=1 (live-heap profiles at start / registered / end; run node with --expose-gc).
 * INPROC_HEAPSNAP=registered,end (full V8 heap snapshots at those checkpoints, for a by-constructor diff).
 *
 * What is real: the shared DB and its schema CHECKs, every engine, every secp256k1/P-256 signature, the
 * 2-keyholder DKG, the CLI file vault and file kv per voter (token-gated keys), the CLI verb bodies for
 * register / stage-association / answer-challenge / read-decision / cast and officer enable-intake /
 * peer-sync / registrations / approve, the shared sendSavedVote pool agent and the block commit, the tally,
 * publish, voter results and certify. What is not: see STUBS below; they are written into the JSON.
 */
import 'reflect-metadata'
import { expect } from 'chai'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { randomBytes } from 'node:crypto'
import { ElectionType, UserKeyType, type Signature, type User } from '@votetorrent/vote-core'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import { randomTestKeyPair } from '../../../vote-engine/test/fixtures/keys.js'
import { UserEngine } from '../../../vote-engine/src/user/user-engine.js'

// vote-engine fixtures and engines (src)
import { runDkgToQuiescence, seedDkgElection } from '../../../vote-engine/test/fixtures/dkg-keyholders.js'
import { makeTestSignCallback, testKeyPairFor } from '../../../vote-engine/test/fixtures/test-context.js'
import { NetworkEngine } from '../../../vote-engine/src/network/network-engine.js'
import { ElectionsEngine } from '../../../vote-engine/src/elections/elections-engine.js'
import { AssociationEngine } from '../../../vote-engine/src/association/association-engine.js'
import { RegistrationEngine } from '../../../vote-engine/src/registration/registration-engine.js'
import { KeyReleaseEngine } from '../../../vote-engine/src/key-release/key-release-engine.js'
import { ElectionResultsEngine } from '../../../vote-engine/src/results/election-results-engine.js'
import { TallyPublicationEngine } from '../../../vote-engine/src/tally/tally-publication.js'
import { IntakeEngine } from '../../../vote-engine/src/intake/intake-engine.js'
import { SignatureTasksEngine } from '../../../vote-engine/src/tasks/signature-tasks-engine.js'
import { PoolRendezvous, createInMemoryRendezvousClient } from '../../../vote-engine/src/pool/pool-rendezvous.js'
import { advanceElectionClockTo, electionNow, enableVirtualElectionClock } from '../../../vote-engine/src/clock/election-clock.js'
import { releasingKeysAt } from '../../../vote-engine/src/key-release/release-window.js'
import { installNativeCryptoBackends } from '../../../vote-engine/src/crypto/install-native.js'
import type { NodeStyleCrypto } from '../../../vote-engine/src/crypto/native-backends.js'
import * as nodeCrypto from 'node:crypto'

// workflows (src)
import { createVoteSendingPort, VOTE_SENDING_PORT_ENGINE } from '../../src/voter/vote-sending-port.js'
import { createVoterStrandPort } from '../../src/voter/strand-port-adapter.js'
import { sendSavedVote } from '../../src/voter/vote-sending.js'
import { digestBytesFromBase64Url } from '../../src/voter/vote-casting.js'
import { createPeerStagingTransports } from '../../src/authority/peer-staging-transports.js'
import { createStrandPort, type StrandSqlDatabase } from '../../src/authority/strand-port-adapter.js'
import { proposeBallot, submitBallot } from '../../src/authority/ballot-confirmation.js'
import { findBallotSignatureTask, signTask } from '../../src/authority/signature-task.js'
import { certifyElection } from '../../src/authority/certification.js'

// vote-cli verb bodies and seams (src)
import { runRegister } from '../../../vote-cli/src/verbs/voter/register.js'
import { runStageAssociation } from '../../../vote-cli/src/verbs/voter/stage-association.js'
import { runAnswerChallenge } from '../../../vote-cli/src/verbs/voter/answer-challenge.js'
import { runReadDecision } from '../../../vote-cli/src/verbs/voter/read-decision.js'
import { runCast } from '../../../vote-cli/src/verbs/voter/cast.js'
import { ensureVoterDeviceId, ensureVoterIdentity, VOTER_KVOTE_ALIAS, type VoterDeps, type VoterVoteDeps } from '../../../vote-cli/src/verbs/voter/voter-deps.js'
import { createLastAttemptStore, createVoterAttemptStore } from '../../../vote-cli/src/verbs/voter/voter-attempt-store.js'
import { runPeerSync } from '../../../vote-cli/src/verbs/officer/peer-sync.js'
import { runApprove } from '../../../vote-cli/src/verbs/officer/approve.js'
import { runRegistrations } from '../../../vote-cli/src/verbs/officer/registrations.js'
import { runEnableIntake } from '../../../vote-cli/src/verbs/officer/enable-intake.js'
import type { IntakeDeps } from '../../../vote-cli/src/verbs/officer/intake-deps.js'
import { buildOfficerAssociationVerifier } from '../../../vote-cli/src/attestation/policy.js'
import { createTokenAttestationProducer } from '../../../vote-cli/src/attestation/token-attestation-producer.js'
import { createStaticApprovalContext, NO_APPROVAL } from '../../../vote-cli/src/approval/token.js'
import { TOKEN_SIGNING_KEY_POLICY, TOKEN_SIGNING_PUBLIC_KEY_POLICY, tokenSigningPublicKeyAlias } from '../../../vote-cli/src/approval/signer.js'
import { AUTHORITY_SIGNING_ALIAS } from '../../../vote-cli/src/network/authority-user.js'
import { openDeviceVault, type DeviceVault } from '../../../vote-cli/src/vault/device-vault.js'
import { openFileKv } from '../../../vote-cli/src/vault/file-kv.js'
import { SecretRegistry, redact } from '../../../vote-cli/src/secrecy/redact.js'
import { CLI_VOTE_PROMPT, createCliVoteRecordPorts, createRedactingVoteSendDebug } from '../../../vote-cli/src/voter/vote-record-seams.js'
import { readAgreedResults } from '../../../vote-cli/src/proof/results-agreement.js'

const N = Number(process.env.INPROC_N ?? '8')
const REG_BATCH = Number(process.env.INPROC_REG_BATCH ?? '32')
const SEND_WAVE = Number(process.env.INPROC_SEND_WAVE ?? '16')
const POOL_QUIET_MS = Number(process.env.INPROC_POOL_QUIET_MS ?? '1000')
const OUT_DIR = process.env.INPROC_OUT ?? join(tmpdir(), 'inproc-election')
/** INPROC_NATIVE_CRYPTO=1: OpenSSL behind the signature, digest and ECDH seams, as a `vt` daemon installs it. */
const NATIVE_CRYPTO = process.env.INPROC_NATIVE_CRYPTO === '1'
const PARTY = 'inproc-bench'

const STUBS = [
  'network join: no cadre admission, no strand open, no first sync; each voter is given {db: the one shared DB, user: its identity} (the CLI opens its own NetworksEngine per daemon)',
  'replication: every party reads and writes the same in-memory DB, so a write is visible to all at once (no cohort commit, no transfer)',
  'pool send: sendSavedVote with an in-memory PoolRendezvous client in place of runVoteSend (which dials the officer rendezvous over libp2p); no matchmaking topic; no reachability probe',
  'keyholders: seat accept, DKG and key release via the vote-engine test fixtures (same engines, in-memory key vault), not the keyholder CLI verbs',
  'election and ballot: fixture election (seedDkgElection, its timeline in days) and ballot via the workflows propose/submit/sign-task functions, signed by the fixture officer key directly (not the officer create-election / ballot-submit / task-sign verbs)',
  'tally, publish, results, certify: the engines/workflows those verbs call, without the verbs\' argument and file handling',
  'officer and voter identity: the fixture officer key put in the officer file vault under the CLI alias; voter identities via the CLI ensureVoterIdentity',
  'virtual election clock advanced in-process (clock-advance), wall time for everything else',
  'timestamps: the network requires no timestamp authority (numberRequiredTSAs 0, as vt founds one), so the tally counts without witnessed time'
]

// ---------------------------------------------------------------------------------------------
// helpers

const now = (): number => performance.now()
const ms = (t0: number): number => Math.round((performance.now() - t0) * 10) / 10
const sleep = (t: number): Promise<void> => new Promise((r) => setTimeout(r, t))

function tokenArg (bytes: Uint8Array): { approvalToken: string } {
  return { approvalToken: Buffer.from(bytes).toString('base64url') }
}

function errCode (e: unknown): string {
  const err = e as { name?: unknown, code?: unknown, failedName?: unknown } | null
  const code = typeof err?.code === 'string' ? err.code : ''
  const name = typeof err?.name === 'string' ? err.name : typeof e
  const failed = typeof err?.failedName === 'string' ? `/${err.failedName}` : ''
  const blockers = Array.isArray((err as { blockers?: unknown } | null)?.blockers) ? `[${((err as { blockers: string[] }).blockers).join(',')}]` : ''
  return `${name}:${code}${failed}${blockers}`.slice(0, 160)
}

interface Sample { i: number, ms: number }
const steps = new Map<string, Sample[]>()
function rec (step: string, i: number, t: number): void {
  let a = steps.get(step)
  if (a === undefined) { a = []; steps.set(step, a) }
  a.push({ i, ms: t })
}

function summarize (samples: Sample[]): Record<string, number> {
  const v = samples.map((s) => s.ms).sort((a, b) => a - b)
  const q = (p: number): number => v[Math.min(v.length - 1, Math.floor(p * v.length))] ?? 0
  const byI = [...samples].sort((a, b) => a.i - b.i)
  const tenth = Math.max(1, Math.floor(byI.length / 10))
  const mean = (xs: Sample[]): number => Math.round((xs.reduce((s, x) => s + x.ms, 0) / Math.max(1, xs.length)) * 10) / 10
  return {
    n: v.length,
    totalMs: Math.round(v.reduce((s, x) => s + x, 0)),
    medianMs: q(0.5),
    p95Ms: q(0.95),
    maxMs: v[v.length - 1] ?? 0,
    first10pctMeanMs: mean(byI.slice(0, tenth)),
    last10pctMeanMs: mean(byI.slice(-tenth))
  }
}

const failures: Array<{ i: number, step: string, code: string }> = []

class MemLocalStorage {
  private readonly m = new Map<string, unknown>()
  async getItem<T> (k: string): Promise<T | undefined> { return this.m.get(k) as T | undefined }
  async setItem<T> (k: string, v: T): Promise<void> { this.m.set(k, v) }
  async removeItem (k: string): Promise<void> { this.m.delete(k) }
  async clear (): Promise<void> { this.m.clear() }
}

// ---------------------------------------------------------------------------------------------
// memory sampler

const mem = { rssPeakMB: 0, heapUsedPeakMB: 0, samples: [] as Array<{ tS: number, phase: string, rssMB: number, heapMB: number }> }
let currentPhase = 'boot'
const memT0 = now()
function sampleMem (): void {
  const m = process.memoryUsage()
  const rss = Math.round(m.rss / 1048576)
  const heap = Math.round(m.heapUsed / 1048576)
  mem.rssPeakMB = Math.max(mem.rssPeakMB, rss)
  mem.heapUsedPeakMB = Math.max(mem.heapUsedPeakMB, heap)
  mem.samples.push({ tS: Math.round((now() - memT0) / 100) / 10, phase: currentPhase, rssMB: rss, heapMB: heap })
  if (rss > 12_000) {
    // eslint-disable-next-line no-console
    console.log(`INPROC-MEMSTOP rssMB=${rss} phase=${currentPhase}`)
    process.exit(3)
  }
}

// ---- opt-in live-heap profile (INPROC_HEAPPROF=1): V8 sampling heap profiler, live objects only ----
// heapCheckpoint(label) forces a GC (when --expose-gc) and writes heapprof-n<N>-<label>.heapprofile (Chrome format).
const HEAPPROF = process.env.INPROC_HEAPPROF === '1'
let heapSession: any = null
async function heapProfStart (): Promise<void> {
  if (!HEAPPROF) return
  const { Session } = await import('node:inspector/promises')
  heapSession = new Session()
  heapSession.connect()
  await heapSession.post('HeapProfiler.enable')
  await heapSession.post('HeapProfiler.startSampling', { samplingInterval: Number(process.env.INPROC_HEAPPROF_INTERVAL ?? '32768') })
}
// INPROC_HEAPSNAP=registered,end (any of start/registered/end) writes a full V8 heap snapshot at those checkpoints,
// heapsnap-n<N>-<label>.heapsnapshot, for a by-constructor diff between two voter counts. Independent of INPROC_HEAPPROF.
const HEAPSNAP = new Set((process.env.INPROC_HEAPSNAP ?? '').split(',').map(s => s.trim()).filter(Boolean))
async function heapCheckpoint (label: string): Promise<void> {
  const snap = HEAPSNAP.has(label)
  if (!snap && (!HEAPPROF || heapSession === null)) return
  const g = (globalThis as any).gc
  if (typeof g === 'function') { g(); g() }
  const m = process.memoryUsage()
  if (HEAPPROF && heapSession !== null) {
    const r = await heapSession.post('HeapProfiler.getSamplingProfile')
    writeFileSync(join(OUT_DIR, `heapprof-n${N}-${label}.heapprofile`), JSON.stringify(r.profile), { mode: 0o600 })
  }
  if (snap) {
    const { writeHeapSnapshot } = await import('node:v8')
    const t0 = performance.now()
    const file = writeHeapSnapshot(join(OUT_DIR, `heapsnap-n${N}-${label}.heapsnapshot`))
    // eslint-disable-next-line no-console
    console.log(`INPROC-HEAPSNAP n=${N} label=${label} file=${file} ms=${Math.round(performance.now() - t0)}`)
  }
  // eslint-disable-next-line no-console
  console.log(`INPROC-HEAPPROF n=${N} label=${label} heapUsedMB=${Math.round(m.heapUsed / 1048576)} externalMB=${Math.round(m.external / 1048576)} arrayBuffersMB=${Math.round(m.arrayBuffers / 1048576)} gc=${typeof g === 'function'}`)
}

// ---------------------------------------------------------------------------------------------
// the voter

interface Voter {
  i: number
  dir: string
  token: Uint8Array
  device: DeviceVault
  secrets: SecretRegistry
  kv: ReturnType<typeof openFileKv>
  user: User | null
  deps: VoterDeps
  voteDeps: VoterVoteDeps
  failed: boolean
}

// ---- opt-in SQL timer (INPROC_SQLPROF=1): ms per statement text, bucketed by officer sync ----
const SQLPROF = process.env.INPROC_SQLPROF === '1'
let sqlBucket = 'other'
const sqlProf = new Map<string, Map<string, { n: number, ms: number }>>()
const sqlRec = (bucket: string, sql: string, t: number): void => {
  let b = sqlProf.get(bucket); if (b === undefined) { b = new Map(); sqlProf.set(bucket, b) }
  const k = sql.replace(/\s+/g, ' ').trim().slice(0, 220)
  const e = b.get(k) ?? { n: 0, ms: 0 }; e.n++; e.ms += t; b.set(k, e)
}
const installSqlProf = (db: any): void => {
  if (!SQLPROF) return
  const DbP = Object.getPrototypeOf(db)
  const st = db.prepare('select 1'); const StP = Object.getPrototypeOf(st); try { st.finalize?.() } catch { /* ignore */ }
  const wrapP = (P: any, m: string, sqlOf: (self: any, a: any[]) => string): void => {
    const orig = P[m]
    P[m] = async function (this: any, ...a: any[]) { const b = sqlBucket; const t0 = performance.now(); try { return await orig.apply(this, a) } finally { sqlRec(b, m + ': ' + sqlOf(this, a), performance.now() - t0) } }
  }
  const wrapIt = (P: any, m: string, sqlOf: (self: any, a: any[]) => string): void => {
    const orig = P[m]
    P[m] = async function * (this: any, ...a: any[]) { const b = sqlBucket; const t0 = performance.now(); try { yield * orig.apply(this, a) } finally { sqlRec(b, m + ': ' + sqlOf(this, a), performance.now() - t0) } }
  }
  const stSql = (self: any): string => String(self.sql ?? self.originalSql ?? self._sql ?? '?')
  const own = (m: string): any => Object.prototype.hasOwnProperty.call(db, m) ? db : DbP
  wrapP(own('exec'), 'exec', (_s, a) => String(a[0])); wrapP(own('get'), 'get', (_s, a) => 'db.' + String(a[0])); wrapIt(own('eval'), 'eval', (_s, a) => String(a[0]))
  wrapP(DbP, 'commit', () => 'COMMIT')
  wrapP(StP, 'run', stSql); wrapP(StP, 'get', stSql); wrapIt(StP, 'all', stSql)
  // commit anatomy (nested inside 'exec: COMMIT'; double-counted in totalMs)
  const tm = db.transactionManager
  if (process.env.INPROC_SQLPROBE === '2') { console.error('[sqlprobe]', db?.constructor?.name, 'tm', typeof tm, 'gdc', typeof db.getDeferredConstraints, 'rga', typeof db.runGlobalAssertions, 'own', Object.keys(db).slice(0, 40).join(','), 'proto', Object.getOwnPropertyNames(Object.getPrototypeOf(db)).slice(0, 60).join(',')); process.exit(0) }
  if (tm !== undefined) for (const m of ['commitOpenConnections']) wrapP(tm, m, () => 'commit.' + m)
  for (const m of ['runGlobalAssertions', 'runPostCommitWatchers']) if (typeof db[m] === 'function') wrapP(db, m, () => 'commit.' + m)
  const dq = db.getDeferredConstraints?.()
  if (dq !== undefined) {
    const QP = Object.getPrototypeOf(dq)
    wrapP(QP, 'runDeferredRows', () => 'commit.runDeferredRows')
    const entryTable = new WeakMap<object, string>()
    const origClone = QP.cloneAll
    QP.cloneAll = function (this: any, ...a: any[]) {
      const store = origClone.apply(this, a)
      for (const [table, constraints] of store) for (const [, rows] of constraints) for (const e of rows) entryTable.set(e, table)
      return store
    }
    wrapP(QP, 'evaluateEntry', (_s, a) => 'deferred: ' + (entryTable.get(a[1]) ?? '?') + '.' + String(a[1]?.constraintName))
  }
}
const sqlProfReport = (): unknown => {
  if (!SQLPROF) return undefined
  const r: Record<string, unknown> = {}
  for (const [b, m] of sqlProf) {
    const tot = [...m.values()].reduce((x, e) => x + e.ms, 0)
    r[b] = { totalMs: Math.round(tot), top: [...m].sort((x, y) => y[1].ms - x[1].ms).slice(0, 25).map(([k, e]) => ({ ms: Math.round(e.ms), n: e.n, sql: k })) }
  }
  return r
}

describe(`in-process election, ${N} voters (no network)`, function () {
  this.timeout(0)

  it('runs found -> DKG -> register/approve -> cast -> pool send -> release -> tally -> publish -> results -> certify', async () => {
    process.umask(0o077)
    const nativeCrypto = NATIVE_CRYPTO ? installNativeCryptoBackends(nodeCrypto as unknown as NodeStyleCrypto) : 'off'
    if (nativeCrypto !== 'off') expect(nativeCrypto.refusals, 'native crypto installed').to.deep.equal({})
    mkdirSync(OUT_DIR, { recursive: true, mode: 0o700 })
    const work = join(OUT_DIR, `work-n${N}`)
    rmSync(work, { recursive: true, force: true })
    mkdirSync(work, { recursive: true, mode: 0o700 })
    const memTimer = setInterval(sampleMem, 1000)
    memTimer.unref()
    const phases: Record<string, number> = {}
    const phase = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      currentPhase = name
      const t0 = now()
      try { return await fn() } finally { phases[name] = ms(t0); sampleMem() }
    }
    await heapProfStart()
    await heapCheckpoint('start')
    const tAll = now()
    enableVirtualElectionClock()

    // ---- officer: network, authority, election, two keyholder seats (fixture) ----
    // No timestamp authority required, as `vt` founds a network (network-init.ts): the fixture's default names one
    // with no pinned certificate, and the tally then refuses as timestamp-policy-invalid before counting anything.
    const elec = await phase('setup.network+election+seats', () => seedDkgElection({
      keyholders: ['kh-a', 'kh-b'],
      threshold: 2,
      network: { policies: { timestampAuthorities: [], numberRequiredTSAs: 0, electionType: ElectionType.adhoc } }
    }))
    const auth = elec.auth
    const db = auth.ctx.db
    installSqlProf(db)
    const officerCtx = auth.ctx
    const officerUser = auth.user
    const authorityId = auth.authority.id
    const electionId = elec.electionId
    const NET = /^[0-9a-f]{32}$/.test(auth.ref.hash) ? auth.ref.hash : Buffer.from(auth.ref.hash).toString('hex').padEnd(32, '0').slice(0, 32)
    const AUTH8 = /^[0-9a-f]{8}$/.test(authorityId.slice(-8)) ? authorityId.slice(-8) : '0a0b0c0d'
    const officerSign = makeTestSignCallback(officerUser)

    // ---- officer: ballot (propose, submit, sign its confirmation task) ----
    await phase('setup.ballot', async () => {
      const ballot = await proposeBallot({
        electionEngine: elec.electionEngine,
        draft: {
          authorityId,
          description: 'inproc ballot',
          districts: [],
          questions: [{ code: 'q1', title: 'q1', instructions: 'Choose one option.', type: 'select', options: [{ code: 'opt-a', title: 'A' }, { code: 'opt-b', title: 'B' }], optionRange: { min: 1, max: 1 }, sequence: 0, required: true } as never]
        },
        ballotId: 'ballot-inproc',
        electionId,
        now: Date.now()
      })
      await submitBallot({ electionEngine: elec.electionEngine, ballotId: ballot.id, sign: officerSign })
      const tasks = new SignatureTasksEngine(auth.ref, officerCtx)
      const task = findBallotSignatureTask(await tasks.getRequestedSignatures(true), ballot.id)
      if (task !== undefined) await signTask({ tasksEngine: tasks, task, createSigner: async () => officerSign })
    })

    // The fixture officer key expires a day after creation; the virtual clock goes ~32 days ahead, so the
    // officer adds a second, ten-year key now (signed by the first) for publish and certify, as `vt officer add-key` would.
    const longKey = randomTestKeyPair()
    await phase('setup.officer-add-key', async () => {
      await new UserEngine(officerUser, officerCtx).addKey({ key: longKey.publicHex, type: UserKeyType.mobile, expiration: Date.now() + 10 * 365 * 86_400_000 }, officerSign)
    })
    const officerLongSign = async (digest: Uint8Array): Promise<Signature> => ({ signature: bytesToHex(secp256k1.sign(digest, hexToBytes(longKey.privateHex))), signerKey: longKey.publicHex, signerUserId: officerUser.id })

    // ---- officer: the CLI file vault with the officer key, and the intake deps (as intakeDepsFor builds them) ----
    const officerToken = new Uint8Array(randomBytes(32))
    const officerDevice = openDeviceVault({ home: join(work, 'officer') })
    {
      const kp = testKeyPairFor(officerUser.id)
      await officerDevice.vault.withApproval(createStaticApprovalContext(officerToken)).putSecret(AUTHORITY_SIGNING_ALIAS, Buffer.from(kp.privateHex, 'hex'), TOKEN_SIGNING_KEY_POLICY)
      await officerDevice.vault.putSecret(tokenSigningPublicKeyAlias(AUTHORITY_SIGNING_ALIAS), Buffer.from(kp.publicHex, 'utf8'), TOKEN_SIGNING_PUBLIC_KEY_POLICY)
    }
    const posture = Object.freeze({ kind: 'token' as const, partyId: PARTY })
    const officerEngines = new Map<string, unknown>()
    const verifier = buildOfficerAssociationVerifier({ posture })
    const openOfficer = async (): Promise<{ db: typeof db, authorityId: string, strandId: string }> => {
      if (officerCtx.intakeOpener === undefined && officerCtx.user !== undefined) officerCtx.intakeOpener = new IntakeEngine(officerCtx).createOpener(officerDevice.vault)
      return { db, authorityId, strandId: NET }
    }
    const intakeDeps: IntakeDeps = {
      partyId: PARTY,
      posture,
      open: openOfficer as IntakeDeps['open'],
      getEngine: (async <T>(name: string): Promise<T> => {
        await openOfficer()
        let e = officerEngines.get(name)
        if (e === undefined) {
          if (name === 'intake') e = new IntakeEngine(officerCtx)
          else if (name === 'registration') e = new RegistrationEngine(officerCtx)
          else if (name === 'signatureTasksEngine') e = new SignatureTasksEngine(auth.ref, officerCtx)
          else if (name === 'association') e = new AssociationEngine(officerCtx, verifier.verifier as never)
          else throw new Error('unknown-engine')
          officerEngines.set(name, e)
        }
        return e as T
      }) as IntakeDeps['getEngine'],
      attestationCounts: () => verifier.counts(),
      intakeVault: officerDevice.vault,
      createTransports: (t) => createPeerStagingTransports({
        strandId: NET,
        openStrand: async () => createStrandPort(db as unknown as StrandSqlDatabase),
        opener: t.opener,
        decisionSigner: t.decisionSigner
      }) as never,
      officer: async () => ({ userId: officerUser.id, signerKey: officerUser.activeKeys[0]!.key })
    } as IntakeDeps
    const officerArgs = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ authority: AUTH8, network: NET, ...tokenArg(officerToken), ...extra })

    await phase('setup.enable-intake', async () => { await runEnableIntake(intakeDeps, officerArgs()) })
    await phase('setup.dkg', () => runDkgToQuiescence(elec.participants, electionId))

    // ---- voters ----
    const ls = new MemLocalStorage()
    const makeVoter = (i: number): Voter => {
      const dir = join(work, `v${i}`)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const device = openDeviceVault({ home: dir })
      const secretsDir = join(dir, 'secrets')
      mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
      const kv = openFileKv({ path: join(dir, 'async-storage.json') })
      const secrets = new SecretRegistry()
      const v = { i, dir, token: new Uint8Array(randomBytes(32)), device, secrets, kv, user: null as User | null, failed: false } as Voter
      const engines = new Map<string, unknown>()
      const getEngine = async <T>(name: string): Promise<T> => {
        const est = { db, user: v.user ?? undefined }
        let e = engines.get(name)
        if (e === undefined) {
          if (name === 'network') e = new NetworkEngine(auth.ref, ls as never, est as never)
          else if (name === 'elections') e = new ElectionsEngine(est as never)
          else if (name === 'association') e = new AssociationEngine(est as never)
          else if (name === 'registration') e = new RegistrationEngine(est as never)
          else if (name === 'keyRelease') e = new KeyReleaseEngine(est as never)
          else if (name === 'electionResults') e = new ElectionResultsEngine(est as never)
          else if (name === 'tallyPublication') e = new TallyPublicationEngine(est as never)
          else if (name === VOTE_SENDING_PORT_ENGINE) e = createVoteSendingPort(db as never)
          else throw new Error('unknown-engine')
          engines.set(name, e)
        }
        return e as T
      }
      const port = createVoterStrandPort(db as never)
      v.deps = {
        partyId: PARTY,
        secrets,
        kv,
        attemptStore: createVoterAttemptStore(kv),
        lastAttemptStore: createLastAttemptStore(kv),
        node: null as never,
        networksEngine: null as never,
        joinBootstrapStore: null as never,
        rememberJoinedNetwork: async () => undefined,
        cadre: null as never,
        lockKey: v,
        vault: device.vault,
        user: () => v.user,
        saveUser: async (u: User) => { v.user = u },
        now: electionNow,
        producerForRead: async () => createTokenAttestationProducer({ vault: device.vault, token: NO_APPROVAL, alias: VOTER_KVOTE_ALIAS, deviceId: await ensureVoterDeviceId(v.deps) }),
        openVoterNetwork: async (hash: string) => ({ getEngine: getEngine as never, port, strandId: hash })
      } as VoterDeps
      v.voteDeps = {
        partyId: PARTY,
        kv,
        keys: device.keys,
        vault: device.vault,
        secrets,
        secretsDir,
        node: null,
        now: electionNow,
        redact: (text: string) => redact(text, secrets),
        authPromptCount: () => device.vault.authPromptCount,
        openNetwork: async () => ({ est: { db, user: v.user ?? undefined } as never, getEngine: getEngine as never, readRendezvousAddrs: async () => [] }),
        producer: async (approval) => createTokenAttestationProducer({ vault: device.vault, token: approval, alias: VOTER_KVOTE_ALIAS, deviceId: await ensureVoterDeviceId(v.deps) })
      } as VoterVoteDeps
      return v
    }

    const registrantFileOf = (i: number): string => {
      const f = join(work, `v${i}`, 'registrant.json')
      const d = String(1 + (i % 28)).padStart(2, '0')
      const m = String(1 + (Math.floor(i / 28) % 12)).padStart(2, '0')
      writeFileSync(f, JSON.stringify({ firstName: `Ada${i}`, lastName: `Voter${i}`, dob: `${1940 + (Math.floor(i / 336) % 60)}-${m}-${d}`, email: `voter${i}@example.org`, phone: `555${String(i).padStart(7, '0')}`, addressLine1: `${i} Main St` }), { mode: 0o600 })
      return f
    }

    const voters: Voter[] = []
    const step = async (v: Voter, name: string, fn: () => Promise<unknown>): Promise<unknown> => {
      if (v.failed) return undefined
      const t0 = now()
      try {
        const r = await fn()
        rec(name, v.i, ms(t0))
        return r
      } catch (e) {
        v.failed = true
        failures.push({ i: v.i, step: name, code: errCode(e) })
        return undefined
      }
    }
    const officerSyncs: Array<{ round: number, registeredBefore: number, imported: number, pending: number, ms: number, phases: unknown }> = []
    const officerSync = async (round: number, registeredBefore: number): Promise<void> => {
      const t0 = now()
      sqlBucket = `sync${round}`
      const r = await runPeerSync(intakeDeps, officerArgs()) as { imported: number, pending: number, phases: unknown, errors: number }
      sqlBucket = 'other'
      officerSyncs.push({ round, registeredBefore, imported: r.imported, pending: r.pending, ms: ms(t0), phases: r.phases })
    }
    const registrationsRounds: Array<{ round: number, pending: number, ms: number }> = []

    currentPhase = 'register'
    const tReg = now()
    for (let b = 0; b * REG_BATCH < N; b++) {
      const batch: Voter[] = []
      for (let i = b * REG_BATCH; i < Math.min(N, (b + 1) * REG_BATCH); i++) {
        const v = makeVoter(i)
        voters.push(v)
        batch.push(v)
      }
      const before = b * REG_BATCH
      for (const v of batch) await step(v, 'identity', () => ensureVoterIdentity(v.deps, createStaticApprovalContext(v.token)))
      for (const v of batch) await step(v, 'register', () => runRegister(v.deps, { network: NET, registrantFile: registrantFileOf(v.i), election: electionId, ...tokenArg(v.token) }))
      for (const v of batch) await step(v, 'stage-association', () => runStageAssociation(v.deps, { network: NET, ...tokenArg(v.token) }))
      await officerSync(b * 3, before)
      {
        const t0 = now()
        const list = await runRegistrations(intakeDeps, { authority: AUTH8, network: NET, status: 'p' }) as { rows: Array<{ requestId: string, status: string }> }
        registrationsRounds.push({ round: b, pending: list.rows.length, ms: ms(t0) })
        let k = 0
        for (const row of list.rows) {
          const t1 = now()
          try {
            await runApprove(intakeDeps, officerArgs({ request: row.requestId, checklist: 'id' }))
            rec('officer.approve', before + k, ms(t1))
          } catch (e) {
            failures.push({ i: before + k, step: 'officer.approve', code: errCode(e) })
          }
          k++
        }
      }
      await officerSync(b * 3 + 1, before)
      for (const v of batch) await step(v, 'answer-challenge', () => runAnswerChallenge(v.deps, { network: NET, waitMs: '5000', ...tokenArg(v.token) }))
      await officerSync(b * 3 + 2, before)
      for (const v of batch) await step(v, 'read-decision', () => runReadDecision(v.deps, { network: NET, waitFor: 'registered', waitMs: '5000' }))
      sampleMem()
    }
    phases['register.total'] = ms(tReg)
    await heapCheckpoint('registered')
    if (HEAPPROF || HEAPSNAP.size > 0) console.log(`INPROC-STMTS n=${N} at=registered open=${(db as any).statements?.size}`) // eslint-disable-line no-console
    const associations = Number((await db.prepare('select count(*) as n from Association').get())?.n ?? 0)

    // ---- voting opens: cast ----
    const tl = JSON.parse(String((await db.prepare('select Timeline from ElectionRevision where ElectionId = :e').get({ e: electionId }))!.Timeline)) as Record<string, number>
    advanceElectionClockTo(tl.votingStarts! + 60_000)
    await phase('cast.total', async () => {
      for (const v of voters) await step(v, 'cast', () => runCast(v.voteDeps, { network: NET, election: electionId, choiceIndex: String(v.i % 2), ...tokenArg(v.token) }))
    })

    // ---- pool send in waves (sendSavedVote, the CLI send's inner call, over an in-memory rendezvous) ----
    const rendezvous = new PoolRendezvous()
    const sendOutcomes: Record<string, number> = {}
    const sendOne = async (v: Voter): Promise<void> => {
      await step(v, 'send', async () => {
        const approval = createStaticApprovalContext(v.token)
        const sink = createRedactingVoteSendDebug(v.voteDeps, () => undefined)
        const ports = createCliVoteRecordPorts({ kv: v.kv, keys: v.device.keys, approval, debug: sink })
        const load = await ports.receipt.loadVoteReceipt(electionId, null)
        if (load.kind !== 'saved') throw Object.assign(new Error('no-saved-vote'), { code: `load-${load.kind}` })
        const opened = await ports.receipt.revealVoteReceipt(electionId, load.envelope, CLI_VOTE_PROMPT)
        if (opened.kind !== 'ok') throw Object.assign(new Error('record'), { code: `open-${opened.kind}` })
        const producer = await v.voteDeps.producer(approval)
        const port = createVoteSendingPort(db as never)
        const r = await sendSavedVote({
          port,
          sentStore: ports.sentStore,
          record: opened.record,
          rendezvous: createInMemoryRendezvousClient(rendezvous, `peer-${v.i}`),
          signConsent: async (digest, signal) => (await producer.signDeviceKeyDigest(digestBytesFromBase64Url(digest), { prompt: CLI_VOTE_PROMPT, signal })).signature,
          cancelSign: async () => undefined,
          canPrompt: () => true,
          matchmaking: null,
          poolQuietMs: POOL_QUIET_MS,
          nowMs: electionNow
        }, sink)
        const key = r.ok ? r.ballots.map((b) => b.status.phase === 'not-sent' ? `not-sent:${b.status.reason}` : b.status.phase).join(',') : `fail:${r.reason}`
        sendOutcomes[key] = (sendOutcomes[key] ?? 0) + 1
        if (!r.ok || r.ballots.some((b) => b.status.phase !== 'sent')) throw Object.assign(new Error('send'), { code: key })
      })
    }
    const waves: Array<{ wave: number, size: number, ms: number }> = []
    await phase('send.total', async () => {
      const ready = voters.filter((v) => !v.failed)
      for (let w = 0; w * SEND_WAVE < ready.length; w++) {
        const t0 = now()
        const group = ready.slice(w * SEND_WAVE, (w + 1) * SEND_WAVE)
        await Promise.all(group.map(sendOne))
        waves.push({ wave: w, size: group.length, ms: ms(t0) })
      }
    })
    const blocks = await db.prepare('select count(*) as n, sum(EntryCount) as e, max(EntryCount) as mx, min(EntryCount) as mn from VoteBlock where ElectionId = :e').get({ e: electionId })

    // ---- release, tally, publish ----
    advanceElectionClockTo(releasingKeysAt(tl)! + 60_000)
    await phase('release.total', async () => {
      for (const p of elec.participants) {
        const t0 = now()
        await new KeyReleaseEngine({ db }, { vault: p.vault }).releaseKeyShare(electionId, p.signer)
        rec('keyholder.release', elec.participants.indexOf(p), ms(t0))
      }
    })
    // No jump to tallyingStarts: the fixture election's Date equals tallyingStarts, and ElectionsEngine.getElections
    // lists only elections whose Date has not passed, so the voters' results read must happen before it.
    const results = await phase('tally', () => new ElectionResultsEngine(officerCtx).getElectionResults(electionId)) as unknown as {
      status: string, reason?: string, blockCount?: number, totals?: { valid: number, invalid: number, excluded: number },
      ballots?: Array<{ questions: Array<{ code: string, options: Array<{ code: string, count: number }> }> }>, tally?: unknown
    }
    let publishOutcome = 'skipped'
    if (results.status === 'tallied') {
      publishOutcome = await phase('publish', async () => {
        try {
          const out = await new TallyPublicationEngine(officerCtx).publishElectionTally(results.tally as never, { userId: officerUser.id, signingPublicKey: longKey.publicHex, sign: officerLongSign })
          return (out as { outcome: string }).outcome
        } catch (e) { return `error:${errCode(e)}:${String((e as Error).message).replace(/[0-9a-f]{16,}/g, '<hex>').slice(0, 140)}` }
      })
    }

    // ---- voters read the results (a sample) ----
    const sample = [...new Set([0, Math.floor(N / 2), N - 1, ...Array.from({ length: 5 }, () => Math.floor(Math.random() * N))])].filter((i) => !voters[i]!.failed)
    const resultsReads: Array<{ i: number, ms: number, agreement?: unknown }> = []
    await phase('results.sample', async () => {
      for (const i of sample) {
        const v = voters[i]!
        const t0 = now()
        try {
          const { getEngine, est } = await v.voteDeps.openNetwork(NET)
          const agreed = await readAgreedResults({ getEngine: getEngine as never, est, electionId, waitMs: 0, requirePublished: true })
          resultsReads.push({ i, ms: ms(t0), agreement: (agreed as { agreement?: unknown }).agreement })
          rec('results', i, ms(t0))
        } catch (e) {
          failures.push({ i, step: 'results', code: errCode(e) })
        }
      }
    })

    // ---- certify ----
    let certify = 'skipped'
    if (tl.certificationStarts !== undefined) {
      advanceElectionClockTo(tl.certificationStarts + 60_000)
      certify = await phase('certify', async () => {
        try {
        const r = await certifyElection({
          electionEngine: elec.electionEngine as never,
          authorityId,
          outcome: 'positive',
          statement: 'counted',
          certificationStartsMs: tl.certificationStarts!,
          now: electionNow(),
          createSigner: async () => officerLongSign
        })
        return r.ok ? 'certified' : `refused:${r.refusal}`
        } catch (e) { return `error:${errCode(e)}:${String((e as Error).message).replace(/[0-9a-f]{16,}/g, '<hex>').slice(0, 140)}` }
      })
    }
    phases['all'] = ms(tAll)
    clearInterval(memTimer)
    sampleMem()

    // ---- result ----
    const optionCounts: Record<string, number> = {}
    for (const b of results.ballots ?? []) for (const q of b.questions) for (const o of q.options) optionCounts[`${q.code}/${o.code}`] = o.count
    const registered = voters.filter((v) => !v.failed).length
    const expectedA = voters.filter((v) => !v.failed && v.i % 2 === 0).length
    const expectedB = voters.filter((v) => !v.failed && v.i % 2 === 1).length
    const stepSummary: Record<string, Record<string, number>> = {}
    for (const [k, s] of steps) stepSummary[k] = summarize(s)
    const out = {
      kind: 'inproc-election',
      n: N,
      regBatch: REG_BATCH,
      sendWave: SEND_WAVE,
      poolQuietMs: POOL_QUIET_MS,
      nativeCrypto: nativeCrypto === 'off' ? 'off' : 'on',
      startedAtUtc: new Date(Date.now() - phases.all!).toISOString(),
      node: process.version,
      stubs: STUBS,
      phasesMs: phases,
      steps: stepSummary,
      officerSyncs,
      sqlProf: sqlProfReport(),
      registrationsRounds,
      sendWaves: waves,
      sendOutcomes,
      blocks,
      associations,
      tally: {
        status: results.status,
        reason: results.reason,
        blockCount: results.blockCount,
        totals: results.totals,
        optionCounts,
        expected: { 'q1/opt-a': expectedA, 'q1/opt-b': expectedB, valid: expectedA + expectedB },
        correct: results.totals?.valid === expectedA + expectedB && optionCounts['q1/opt-a'] === expectedA && optionCounts['q1/opt-b'] === expectedB
      },
      publish: publishOutcome,
      resultsReads,
      certify,
      votersOk: registered,
      failures: failures.slice(0, 200),
      failureCount: failures.length,
      failureCodes: failures.reduce<Record<string, number>>((m, f) => { const k = `${f.step} ${f.code}`; m[k] = (m[k] ?? 0) + 1; return m }, {}),
      memory: { rssPeakMB: mem.rssPeakMB, heapUsedPeakMB: mem.heapUsedPeakMB, samples: mem.samples.filter((_, k) => k % Math.max(1, Math.floor(mem.samples.length / 300)) === 0) },
      perVoter: Object.fromEntries([...steps].map(([k, s]) => [k, s.sort((a, b) => a.i - b.i).map((x) => x.ms)]))
    }
    if (process.env.INPROC_PLANS === '1') {
      const pick = await db.get(`select A.Nonce as nonce, A.Digest as digest, A.AuthorityId as aid from AdminSigning A where A.Scope = 'vrg'`) as any
      const reg = await db.get(`select Id as rid from Registrant`) as any
      const params = { nonce: pick?.nonce, digest: pick?.digest, rid: reg?.rid, aid: pick?.aid }
      const qs: Record<string, string> = {
        curAssoc: `select 1 as x from AdminSignature ASig join AdminSigning A on A.Nonce = ASig.SigningNonce join Registrant R on R.Id = :rid where A.Nonce = :nonce and A.Scope = 'vrg' and A.AuthorityId = R.AuthorityId and A.Digest = :digest`,
        curChal: `select 1 as x from AdminSignature ASig join AdminSigning A on A.Nonce = ASig.SigningNonce where A.Nonce = :nonce and A.AuthorityId = :aid and A.Scope = 'vrg' and A.Digest = :digest`,
        newAssoc: `select 1 as x from AdminSigning A where A.Nonce = :nonce and A.Scope = 'vrg' and A.Digest = :digest and A.AuthorityId = (select R.AuthorityId from Registrant R where R.Id = :rid) and exists (select 1 from AdminSignature ASig where ASig.SigningNonce = A.Nonce)`,
        newChal: `select 1 as x from AdminSigning A where A.Nonce = :nonce and A.AuthorityId = :aid and A.Scope = 'vrg' and A.Digest = :digest and exists (select 1 from AdminSignature ASig where ASig.SigningNonce = A.Nonce)`,
        swapAssoc: `select 1 as x from AdminSigning A join AdminSignature ASig on ASig.SigningNonce = A.Nonce join Registrant R on R.Id = :rid where A.Nonce = :nonce and A.Scope = 'vrg' and A.AuthorityId = R.AuthorityId and A.Digest = :digest`
      }
      const plans: Record<string, unknown> = { params: { hasNonce: !!params.nonce, hasRid: !!params.rid }, counts: {} }
      for (const t of ['AdminSigning', 'AdminSignature', 'Registrant']) (plans.counts as any)[t] = (await db.get(`select count(*) as c from ${t}`) as any)?.c
      for (const [k, q] of Object.entries(qs)) {
        const rows: string[] = []
        for await (const r of db.eval(`select op, detail, object_name, est_rows from query_plan(:q)`, { q } as any) as any) rows.push(`${r.op} | ${r.object_name ?? ''} | ${String(r.detail).slice(0, 140)} | rows=${r.est_rows}`)
        const t0 = now(); let hit: unknown
        for (let r = 0; r < 20; r++) hit = await db.get(q, params as any)
        plans[k] = { plan: rows, msPer: ms(t0) / 20, hit: hit !== undefined }
      }
      writeFileSync(join(OUT_DIR, `plans-n${N}.json`), JSON.stringify(plans, null, 1) + '\n', { mode: 0o600 })
    }
    await heapCheckpoint('end')
    if (HEAPPROF || HEAPSNAP.size > 0) console.log(`INPROC-STMTS n=${N} at=end open=${(db as any).statements?.size}`) // eslint-disable-line no-console
    const file = join(OUT_DIR, `inproc-n${N}.json`)
    writeFileSync(file, JSON.stringify(out, null, 1) + '\n', { mode: 0o600 })
    // eslint-disable-next-line no-console
    console.log(`INPROC-DONE n=${N} all=${phases.all}ms votersOk=${registered} failures=${failures.length} tally=${results.status} valid=${results.totals?.valid} correct=${out.tally.correct} rssPeakMB=${mem.rssPeakMB} file=${file}`)
    // eslint-disable-next-line no-console
    console.log('INPROC-PHASES ' + JSON.stringify(phases))
    // eslint-disable-next-line no-console
    console.log('INPROC-STEPS ' + JSON.stringify(stepSummary))
    // eslint-disable-next-line no-console
    if (failures.length > 0) console.log('INPROC-FAILURES ' + JSON.stringify(out.failureCodes))
    for (const v of voters) { v.device.close(); v.kv.close?.() }
    officerDevice.close()
    rmSync(work, { recursive: true, force: true })
    void sleep
    expect(out.tally.correct).to.equal(true)
  })
})
