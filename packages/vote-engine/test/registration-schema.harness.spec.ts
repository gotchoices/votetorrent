/**
 * registration-schema.harness.spec.ts — the registration intake tables live in their own Quereus schema,
 * `Registration` (vote-core/schema/registration.qsql, REGISTRATION_SCHEMA_SQL), on the real network strand.
 *
 * Sereus applies only the core schema (as `App`) on a strand; the engine applies `Registration` itself once
 * the strand is open (`ensureRegistrationSchema`, which NetworksEngine.open() and the harness's openStrand
 * call). This file measures, on two members of one party over the real cadre-core / optimystic stack, that
 * the second schema behaves like the first:
 *
 *   (a) after openSharedStrand both nodes hold every Registration table and view, and none of them exists
 *       in `App` (or `main`);
 *   (b) an AuthorityIntakePolicy row written through the real engine path (IntakeEngine.setIntakePolicy)
 *       on node-A reaches node-B, and one written on node-B reaches node-A;
 *   (c) a cross-schema CHECK (`AuthorityIdValid`, which reads App's Authority with
 *       `with schema Registration, App, main`) still refuses a row naming a non-existent Authority, on
 *       both nodes; control: the same row with the real authority is refused by a DIFFERENT constraint;
 *   (d) node-A restarting its strand keeps the rows; a handle that only hydrated (Registration not yet
 *       declared on it) already holds every Registration table, and re-declaring the shipped schema on it
 *       diffs to exactly the seven `create view` statements (the strand restores tables, not views), so
 *       re-applying on open emits no table DDL; after that apply the diff is empty;
 *   (e) cadre-core change watching: node-B's StrandDatabase.watchTables(['Registration.AuthorityIntakePolicy'])
 *       wakes on a Registration write node-A makes after its restart; control: a watch on a Registration
 *       table nobody writes does not wake.
 *
 * Opt-in (`RUN_P2P_HARNESS=1`); skipped otherwise.
 */

import { expect } from 'chai'
import type { Database } from '@quereus/quereus'
import {
  startTwoNodeHarness,
  describeP2PHarness,
  pollUntil,
  HARNESS_TIMEOUTS,
  type TwoNodeHarness
} from './harness/two-node-strand.js'
import { bootHarnessNetwork, assertForeignOrigin, type HarnessWorkflowNetwork } from './fixtures/harness-workflows.js'
import { IntakeEngine, intakeQueryPortFromDb, readIntakePolicyFrom } from '../src/intake/index.js'
import { REGISTRATION_SCHEMA_SQL } from '../src/database/schema-sql.js'
import { REGISTRATION_SCHEMA_NAME, registerDbPlugins, declareViewsInMain } from '../src/database/initialize.js'
import { makeTestSignCallback } from './fixtures/test-context.js'

/** The 18 objects registration.qsql moved out of votetorrent.qsql (pinned, then checked against the SQL). */
const REGISTRATION_TABLES = [
  'RegistrationBridgeKey', 'AuthorityIntakePolicy', 'RegistrationRequest', 'RegistrationRequestStaging',
  'RegistrationDecision', 'AssociationRequest', 'AssociationRequestStaging', 'AssociationAttestationStaging',
  'AssociationDecision', 'AttestationChallenge', 'AttestationVerdict'
] as const
const REGISTRATION_VIEWS = [
  'RegistrationRequestStatus', 'RegistrationRequestIssuer', 'AssociationRequestStatus', 'RegistrationDecisionStatus',
  'AssociationMatchMethod', 'ReassociationMode', 'AttestationVerdictResult'
] as const

/** REGISTRATION_SCHEMA_SQL without its trailing `apply schema Registration;`: the declaration alone. */
const REGISTRATION_DECLARE_ONLY_SQL = REGISTRATION_SCHEMA_SQL.replace(/apply\s+schema\s+Registration\s*;\s*$/, '')

async function rows (db: Database, sql: string, params: Record<string, unknown> = {}): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for await (const r of db.eval(sql, params as any)) out.push({ ...r })
  return out
}

function missingRegistrationObjects (db: Database): string[] {
  const schema = db.schemaManager.getSchema(REGISTRATION_SCHEMA_NAME)
  if (schema === undefined) return ['<schema Registration>']
  return [
    ...REGISTRATION_TABLES.filter((t) => schema.getTable(t) === undefined).map((t) => `table ${t}`),
    ...REGISTRATION_VIEWS.filter((v) => schema.getView(v) === undefined).map((v) => `view ${v}`)
  ]
}

function intakeObjectsIn (db: Database, schemaName: string): string[] {
  const schema = db.schemaManager.getSchema(schemaName)
  if (schema === undefined) return []
  return [...REGISTRATION_TABLES, ...REGISTRATION_VIEWS].filter((n) => schema.getTable(n) !== undefined || schema.getView(n) !== undefined)
}

async function refusal (p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (err) {
    return (err as Error).message
  }
  return ''
}

describeP2PHarness('the Registration schema on a network strand (two members)', function () {
  this.timeout(HARNESS_TIMEOUTS.suiteMs * 2)

  let harness: TwoNodeHarness
  let network: HarnessWorkflowNetwork
  let authorityId: string
  let dbA2: Database
  const urlA = (peer: string): string => `https://bridge.harness.test/a/${peer}`
  const urlB = (peer: string): string => `https://bridge.harness.test/b/${peer}`

  before(async function () {
    this.timeout(HARNESS_TIMEOUTS.suiteMs)
    // The pinned lists are exactly what the shipped declaration holds.
    const declared = [...REGISTRATION_SCHEMA_SQL.matchAll(/^\t(table|view) (\w+)/gm)].map((m) => `${m[1]} ${m[2]}`).sort()
    const pinned = [...REGISTRATION_TABLES.map((t) => `table ${t}`), ...REGISTRATION_VIEWS.map((v) => `view ${v}`)].sort()
    expect(declared, 'registration.qsql declares exactly the pinned 11 tables and 7 views').to.deep.equal(pinned)
    expect(REGISTRATION_DECLARE_ONLY_SQL).to.not.equal(REGISTRATION_SCHEMA_SQL)
    expect(REGISTRATION_DECLARE_ONLY_SQL).to.not.match(/apply\s+schema/)

    harness = await startTwoNodeHarness()
  })

  after(async function () {
    this.timeout(HARNESS_TIMEOUTS.startMs)
    await harness?.stop()
  })

  it('(a) after openSharedStrand both nodes hold every Registration table, and no intake object is in App', async function () {
    this.timeout(HARNESS_TIMEOUTS.addStrandMs * 2 + 15_000)
    const { dbA, dbB } = await harness.openSharedStrand()
    for (const [who, db] of [['node-A', dbA], ['node-B', dbB]] as const) {
      expect(db.declaredSchemaManager.hasDeclaredSchema(REGISTRATION_SCHEMA_NAME), `${who} declared Registration`).to.equal(true)
      expect(missingRegistrationObjects(db), `${who}: Registration objects missing`).to.deep.equal([])
      expect(db.schemaManager.getSchema('App'), `${who} has an App schema`).to.not.equal(undefined)
      expect(intakeObjectsIn(db, 'App'), `${who}: intake objects found in App`).to.deep.equal([])
      expect(intakeObjectsIn(db, 'main'), `${who}: intake objects found in main`).to.deep.equal([])
      // The tripwire the qualification relies on: an unqualified intake read fails, a qualified one reads.
      const unqualified = await refusal(rows(db, 'select count(*) as n from AuthorityIntakePolicy'))
      expect(unqualified, `${who}: unqualified read must fail`).to.match(/not found/i)
      expect(await rows(db, 'select count(*) as n from Registration.AuthorityIntakePolicy')).to.have.length(1)
    }
  })

  it('(b) an intake row written through the engine on node-A reaches node-B, and one written on node-B reaches node-A', async function () {
    this.timeout(HARNESS_TIMEOUTS.suiteMs)
    network = await bootHarnessNetwork(harness)
    authorityId = network.auth.authority.id
    const peerA = harness.nodeA.peerId
    const peerB = harness.nodeB.peerId
    expect(missingRegistrationObjects(network.dbA), 'network strand, node-A').to.deep.equal([])
    expect(missingRegistrationObjects(network.dbB), 'network strand, node-B').to.deep.equal([])

    // A -> B
    const viewA = await new IntakeEngine(network.ctxA).setIntakePolicy(
      { authorityId, restBridgeUrl: urlA(peerA), reassociationMode: 'manual' },
      makeTestSignCallback(network.net.user)
    )
    expect(viewA.revision).to.equal(1)
    const onB = await pollUntil(
      async () => readIntakePolicyFrom(intakeQueryPortFromDb(network.dbB), authorityId),
      (v) => v.revision === 1,
      { timeoutMs: HARNESS_TIMEOUTS.replicationMs, label: '(b) node-A policy reaches node-B' }
    )
    expect(onB.restBridgeUrl).to.equal(urlA(peerA))
    await assertForeignOrigin(network, { table: 'AuthorityIntakePolicy', keyColumn: 'AuthorityId', keyValue: authorityId, reader: 'node-B', writer: 'node-A' })

    // B -> A
    const viewB = await new IntakeEngine(network.ctxB).setIntakePolicy(
      { authorityId, restBridgeUrl: urlB(peerB), reassociationMode: 'automatic' },
      makeTestSignCallback(network.net.user)
    )
    expect(viewB.revision).to.equal(2)
    const onA = await pollUntil(
      async () => readIntakePolicyFrom(intakeQueryPortFromDb(network.dbA), authorityId),
      (v) => v.revision === 2,
      { timeoutMs: HARNESS_TIMEOUTS.replicationMs, label: '(b) node-B policy reaches node-A' }
    )
    expect(onA.restBridgeUrl).to.equal(urlB(peerB))
    expect(onA.reassociationMode).to.equal('automatic')
    // Writer identity for the B -> A row: node-B wrote node-B's URL, node-A never did.
    expect(network.ledgerB.wroteRowWith('AuthorityIntakePolicy', urlB(peerB)), 'node-B wrote revision 2').to.equal(true)
    expect(network.ledgerA.wroteRowWith('AuthorityIntakePolicy', urlB(peerB)), 'node-A never wrote revision 2').to.equal(false)
    const rowsOnA = await rows(network.dbA, 'select Revision from Registration.AuthorityIntakePolicy where AuthorityId = :a order by Revision', { a: authorityId })
    expect(rowsOnA.map((r) => Number(r.Revision))).to.deep.equal([1, 2])
  })

  it('(c) a cross-schema CHECK refuses an intake row naming a non-existent Authority, on both nodes', async function () {
    this.timeout(30_000)
    const insert = (db: Database, id: string): Promise<void> => db.exec(
      `insert into Registration.AuthorityIntakePolicy (AuthorityId, Revision, RestBridgeUrl, ReassociationMode, SetAt)
       with context SigningNonce = 'no-such-session', Tid = 1
       values (:authorityId, 99, null, 'manual', :setAt)`,
      { authorityId: id, setAt: new Date().toISOString() } as any
    )
    for (const [who, db] of [['node-A', network.dbA], ['node-B', network.dbB]] as const) {
      const bogus = await refusal(insert(db, 'no-such-authority'))
      expect(bogus, `${who}: a non-existent Authority is refused`).to.match(/CHECK constraint failed/)
      expect(bogus, `${who}: refused by the cross-schema AuthorityIdValid`).to.match(/AuthorityIdValid/)
      // Control: the real authority passes AuthorityIdValid and is refused by MutationValid (no signed session).
      const real = await refusal(insert(db, authorityId))
      expect(real, `${who}: the real authority with no session is still refused`).to.match(/CHECK constraint failed/)
      expect(real, `${who}: ...but not by AuthorityIdValid`).to.not.match(/AuthorityIdValid/)
    }
    const after = await rows(network.dbA, 'select Revision from Registration.AuthorityIntakePolicy where AuthorityId = :a order by Revision', { a: authorityId })
    expect(after.map((r) => Number(r.Revision))).to.deep.equal([1, 2])
  })

  it('(d) node-A restarting its strand keeps the rows; the hydrated catalog holds every Registration table and only the views are re-created', async function () {
    this.timeout(HARNESS_TIMEOUTS.addStrandMs * 4 + 30_000)
    const hash = network.hash

    // 1. An app restart as the harness models it (stop, forget, open; openStrand re-applies Registration).
    const reopened = await harness.nodeA.reopenStrand!(hash)
    expect(missingRegistrationObjects(reopened)).to.deep.equal([])
    const kept = await rows(reopened, 'select Revision, RestBridgeUrl from Registration.AuthorityIntakePolicy where AuthorityId = :a order by Revision', { a: authorityId })
    expect(kept.map((r) => Number(r.Revision)), 'rows kept across the restart').to.deep.equal([1, 2])
    expect((await readIntakePolicyFrom(intakeQueryPortFromDb(reopened), authorityId)).revision).to.equal(2)
    const diffAfterOpen: unknown[] = []
    for await (const d of reopened.eval(`diff schema ${REGISTRATION_SCHEMA_NAME}`)) diffAfterOpen.push(d)
    expect(diffAfterOpen, 'diff schema Registration after open').to.deep.equal([])

    // 2. A second restart stopped BEFORE the engine declares Registration: the handle has only hydrated.
    await harness.nodeA.node.stopStrand(hash)
    ;(harness.nodeA.node as any).sAppConfigs?.delete?.(hash)
    harness.nodeA.resetStrandCaches!()
    const hydrated = await harness.nodeA.dbFactory(hash)
    expect(hydrated.declaredSchemaManager.hasDeclaredSchema(REGISTRATION_SCHEMA_NAME), 'not yet declared on this handle').to.equal(false)
    expect(
      REGISTRATION_TABLES.filter((t) => hydrated.schemaManager.getSchema(REGISTRATION_SCHEMA_NAME)?.getTable(t) === undefined),
      'every Registration table hydrated from strand storage'
    ).to.deep.equal([])
    await registerDbPlugins(hydrated)
    await hydrated.exec(REGISTRATION_DECLARE_ONLY_SQL)
    // Measured 2026-12-08: the strand restores the Registration TABLES (and their rows) from storage, but
    // not its VIEWS (the seven code-list views hold no rows; the catalog does not persist them). So the
    // diff on a hydrated handle is exactly the seven `create view` statements: re-applying on open creates
    // those views and emits no table or index DDL.
    const diff: Array<{ ddl?: string }> = []
    for await (const d of hydrated.eval(`diff schema ${REGISTRATION_SCHEMA_NAME}`)) diff.push(d as { ddl?: string })
    const ddl = diff.map((d) => String(d.ddl ?? JSON.stringify(d)))
    console.log(`[registration-schema] (d) diff on the hydrated handle: ${ddl.length} statement(s)`)
    expect(ddl.filter((d) => !/^create view Registration\.\w+ as /i.test(d)), 'diff holds only create view statements (no table DDL)').to.deep.equal([])
    expect(ddl.map((d) => /^create view Registration\.(\w+) /i.exec(d)![1]).sort(), 'the views the diff re-creates').to.deep.equal([...REGISTRATION_VIEWS].sort())
    await hydrated.exec(`apply schema ${REGISTRATION_SCHEMA_NAME};`)
    const diffAfterApply: unknown[] = []
    for await (const d of hydrated.eval(`diff schema ${REGISTRATION_SCHEMA_NAME}`)) diffAfterApply.push(d)
    expect(diffAfterApply, 'diff schema Registration after the re-apply').to.deep.equal([])
    expect(missingRegistrationObjects(hydrated), 'every Registration table and view after the re-apply').to.deep.equal([])
    await declareViewsInMain(hydrated)
    const keptAgain = await rows(hydrated, 'select Revision from Registration.AuthorityIntakePolicy where AuthorityId = :a order by Revision', { a: authorityId })
    expect(keptAgain.map((r) => Number(r.Revision))).to.deep.equal([1, 2])
    dbA2 = hydrated
  })

  it('(e) cadre-core watchTables on node-B wakes on a Registration write node-A makes after its restart', async function () {
    this.timeout(HARNESS_TIMEOUTS.replicationMs + 30_000)
    const strandB: any = harness.nodeB.node.getStrand(network.hash)
    expect(strandB?.database?.watchTables, 'node-B StrandDatabase.watchTables').to.be.a('function')
    let wakes = 0
    let controlWakes = 0
    const watch = strandB.database.watchTables(['Registration.AuthorityIntakePolicy'], async () => { wakes++ }, { label: 'harness-registration-e', coalesceMs: 20 })
    const control = strandB.database.watchTables(['Registration.AttestationVerdict'], async () => { controlWakes++ }, { label: 'harness-registration-e-control', coalesceMs: 20 })
    try {
      // a watch may run once on start; count from here
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      const base = wakes
      const controlBase = controlWakes
      const t0 = Date.now()
      const view = await new IntakeEngine({ db: dbA2, user: network.net.user }).setIntakePolicy(
        { authorityId, restBridgeUrl: urlA(`${harness.nodeA.peerId}/after-restart`), reassociationMode: 'manual' },
        makeTestSignCallback(network.net.user)
      )
      expect(view.revision).to.equal(3)
      await pollUntil(async () => wakes, (n) => n > base, { timeoutMs: HARNESS_TIMEOUTS.replicationMs, label: '(e) node-B Registration watch wake' })
      console.log(`[registration-schema] (e) node-B woke ${Date.now() - t0} ms after node-A's Registration commit`)
      const onB = await pollUntil(
        async () => readIntakePolicyFrom(intakeQueryPortFromDb(network.dbB), authorityId),
        (v) => v.revision === 3,
        { timeoutMs: HARNESS_TIMEOUTS.replicationMs, label: '(e) revision 3 reaches node-B' }
      )
      expect(onB.restBridgeUrl).to.include('after-restart')
      expect(controlWakes, 'a watch on an untouched Registration table does not wake').to.equal(controlBase)
    } finally {
      watch.dispose()
      control.dispose()
    }
  })
})
