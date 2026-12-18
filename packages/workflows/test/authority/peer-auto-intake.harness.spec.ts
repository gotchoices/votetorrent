/**
 * peer-auto-intake.harness.spec.ts: automatic peer intake across two real CadreNodes.
 *
 * node-A is the voter: it stages a sealed, requester-signed registration request on the network
 * strand. node-B is the officer's phone: it watches the three staging tables with cadre-core's
 * `StrandDatabase.watchTables` (the feed the Authority app's strand change hub subscribes to) and,
 * on each wake, runs the real peer binding's `intakeOnly` over the real staging transports and the
 * real registration, association and intake engines. Nobody calls `syncNow`.
 *
 *   H-1 a request node-A stages reaches node-B's `Registration.RegistrationRequest` with no tap, and
 *       nothing on node-B asks for a signature (the binding's signer throws if it is ever made);
 *       the row was written by node-B's own import (write ledger), not replicated from node-A.
 *   H-2 control: with node-B's watch stopped, a second staged request reaches node-B's staging
 *       table but stays out of its inbox; one `intakeOnly` then brings it in, so the watch is what
 *       drove H-1.
 *
 * Node evidence only, not device proof. Opt-in (`RUN_P2P_HARNESS=1`); skipped otherwise.
 */
import { expect } from 'chai'
import {
  startTwoNodeHarness,
  describeP2PHarness,
  pollUntil,
  HARNESS_TIMEOUTS,
  type TwoNodeHarness,
} from '../../../vote-engine/test/harness/two-node-strand.js'
import {
  bootHarnessNetwork,
  regMakeInit,
  regDigest,
  makeRequesterSigner,
  type HarnessWorkflowNetwork,
} from '../../../vote-engine/test/fixtures/harness-workflows.js'
import { makeTestSignCallback } from '../../../vote-engine/test/fixtures/test-context.js'
import { InMemoryTestKeyVault } from '../../../vote-engine/src/crypto/vault.js'
import { IntakeEngine, createIntakeSealer, intakeQueryPortFromDb, resolveIntakeRecipients } from '../../../vote-engine/src/intake/index.js'
import { RegistrationEngine } from '../../../vote-engine/src/registration/registration-engine.js'
import { AssociationEngine } from '../../../vote-engine/src/association/association-engine.js'
import { P2pRegistrationTransport } from '../../../vote-engine/src/registration/transport/p2p-registration-transport.js'
import { createPeerSyncBinding, createPeerStagingTransports } from '../../src/authority/officer.js'
import type { PeerSyncBindingHandle } from '../../src/authority/officer.js'
import { createRegistrationRequestDigestFn } from '../../src/voter/strand-port-adapter.js'

/** The staging tables the app's RegistrationIntakeHost subscribes to. */
const STAGING_TABLES = [
  'Registration.RegistrationRequestStaging',
  'Registration.AssociationRequestStaging',
  'Registration.AssociationAttestationStaging',
]

describeP2PHarness('automatic peer intake on the officer node (two nodes)', function () {
  let harness: TwoNodeHarness | undefined
  let network: HarnessWorkflowNetwork
  let authorityId: string
  let binding: PeerSyncBindingHandle
  let vaultB: InMemoryTestKeyVault
  let signerRequests = 0
  let requesterSigner: ReturnType<typeof makeRequesterSigner>

  /** node-B's watch: one `intakeOnly` at a time, at most one more queued (the app runner's rule). */
  let wakes = 0
  let intakeRuns = 0
  let intakeFailures = 0
  let running: Promise<void> | undefined
  let again = false
  let watch: { dispose(): void } | undefined

  function requestIntake(): void {
    if (running) {
      again = true
      return
    }
    running = (async () => {
      do {
        again = false
        intakeRuns += 1
        try {
          await binding.intakeOnly({ authorityId })
        } catch {
          intakeFailures += 1
        }
      } while (again)
    })().finally(() => {
      running = undefined
    })
  }

  async function inboxHas(requestId: string): Promise<boolean> {
    const row = await network.dbB
      .prepare('select Id from Registration.RegistrationRequest where Id = :id')
      .get({ id: requestId })
    return row !== undefined
  }

  async function stagedOnB(requestId: string): Promise<boolean> {
    const row = await network.dbB
      .prepare('select RequestId from Registration.RegistrationRequestStaging where RequestId = :id')
      .get({ id: requestId })
    return row !== undefined
  }

  /** node-A stages the way the Voter app does: the digest is the strand's own `Digest()` tuple, which
   * the inbox table's SignatureValid check recomputes (the fixture's `regDigest` is staging-only). */
  async function voterStages(requestId: string): Promise<void> {
    const transportA = new P2pRegistrationTransport({
      openStrand: network.portA,
      computeDigest: createRegistrationRequestDigestFn(await network.portA()),
      strandId: network.hash,
      sealer: createIntakeSealer({ port: intakeQueryPortFromDb(network.dbA), authorityId }),
    })
    await transportA.submitRequest(regMakeInit(authorityId, { id: requestId }), requesterSigner.publicHex, requesterSigner.sign)
  }

  /** When an intake reports errors: is the staged row unreadable on node-B, or does the import refuse it? */
  async function explainIntakeErrors(ids: readonly string[]): Promise<string> {
    if (ids.length === 0) return ''
    const transportB = new P2pRegistrationTransport({
      openStrand: network.portB,
      computeDigest: regDigest,
      strandId: network.hash,
      opener: new IntakeEngine(network.ctxB).createOpener(vaultB),
    })
    const report = await transportB.readStagedRequestsReport()
    const lines: string[] = [`unreadable=${JSON.stringify(report.unreadable.map((u: any) => ({ id: u.requestId, reason: u.reason })))}`]
    for (const doc of report.delivered.filter((d) => ids.includes(d.requestId))) {
      try {
        await new RegistrationEngine(network.ctxB).submitRegistrationRequest(doc.init, doc.requesterKey, doc.signature)
        lines.push(`${doc.requestId}: imports on retry`)
      } catch (err) {
        lines.push(`${doc.requestId}: ${(err as Error).name}: ${String((err as Error).message).slice(0, 300)}`)
      }
    }
    return lines.join('\n')
  }

  before(async function () {
    this.timeout(HARNESS_TIMEOUTS.suiteMs)
    harness = await startTwoNodeHarness()
    network = await bootHarnessNetwork(harness)
    authorityId = network.auth.authority.id
    requesterSigner = makeRequesterSigner()

    // The officer's decrypt key lives on node-B; node-A must see it as the seal recipient.
    vaultB = new InMemoryTestKeyVault()
    const reg = await new IntakeEngine(network.ctxB).registerOfficerEncryptionKey(
      authorityId,
      vaultB,
      makeTestSignCallback(network.net.user),
    )
    expect(reg.status).to.equal('registered')
    await pollUntil(
      async () => resolveIntakeRecipients(intakeQueryPortFromDb(network.dbA), authorityId),
      (set) => set.recipients.length === 1,
      { timeoutMs: HARNESS_TIMEOUTS.replicationMs, label: 'officer decrypt key reaches node-A' },
    )

    const engines: Record<string, unknown> = {
      intake: new IntakeEngine(network.ctxB),
      registration: new RegistrationEngine(network.ctxB),
      association: new AssociationEngine(network.ctxB),
    }
    binding = createPeerSyncBinding({
      getEngine: async <T>(name: string) => engines[name] as T,
      createTransports: ({ opener, decisionSigner }) =>
        createPeerStagingTransports({ strandId: network.hash, openStrand: network.portB, opener, decisionSigner }),
      resolveVault: () => vaultB,
      createSigner: async () => {
        signerRequests += 1
        throw new Error('peer-auto-intake harness: intake asked for a signer')
      },
    })

    const strandB: any = harness.nodeB.node.getStrand(network.hash)
    expect(strandB?.database?.watchTables, 'node-B StrandDatabase.watchTables').to.be.a('function')
    watch = strandB.database.watchTables(
      STAGING_TABLES,
      async () => {
        wakes += 1
        requestIntake()
      },
      { label: 'harness-auto-intake', coalesceMs: 50 },
    )
    // The app also runs one intake at start.
    requestIntake()
  })

  after(async function () {
    this.timeout(HARNESS_TIMEOUTS.startMs)
    watch?.dispose()
    await running
    await harness?.stop()
  })

  it('H-1 a request staged on the voter node reaches the officer node\'s inbox with no tap and no signature', async function () {
    this.timeout(HARNESS_TIMEOUTS.replicationMs + 30_000)
    await running
    const id = `auto-intake-h1-${harness!.runId}`
    expect(await inboxHas(id)).to.equal(false)
    const wakesBefore = wakes
    const runsBefore = intakeRuns

    const t0 = Date.now()
    await voterStages(id)
    await pollUntil(async () => inboxHas(id), (has) => has, {
      timeoutMs: HARNESS_TIMEOUTS.replicationMs,
      label: 'H-1: staged request reaches node-B inbox by itself',
    })
    console.log(`[peer-auto-intake] H-1 inbox row on node-B ${Date.now() - t0} ms after node-A staged it`)

    expect(wakes, 'node-B staging watch woke').to.be.greaterThan(wakesBefore)
    expect(intakeRuns, 'intake ran from the watch').to.be.greaterThan(runsBefore)
    expect(intakeFailures).to.equal(0)
    expect(signerRequests, 'automatic intake never asks for a signer').to.equal(0)
    // The inbox row is node-B's own import of the staged request, not a row replicated from node-A.
    expect(network.ledgerB.wroteRowWith('RegistrationRequest', id), 'node-B imported it').to.equal(true)
    expect(network.ledgerA.wroteRowWith('RegistrationRequest', id), 'node-A never wrote it').to.equal(false)
    expect(network.ledgerA.wroteRowWith('RegistrationRequestStaging', id), 'node-A staged it').to.equal(true)
  })

  it('H-2 control: with the watch stopped, a staged request waits in staging until an intake runs', async function () {
    this.timeout(HARNESS_TIMEOUTS.replicationMs + 30_000)
    watch?.dispose()
    watch = undefined
    await running
    const runsBefore = intakeRuns

    const id = `auto-intake-h2-${harness!.runId}`
    await voterStages(id)
    await pollUntil(async () => stagedOnB(id), (has) => has, {
      timeoutMs: HARNESS_TIMEOUTS.replicationMs,
      label: 'H-2: staged request reaches node-B staging',
    })
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    expect(await inboxHas(id), 'no watch, no intake: not in the inbox').to.equal(false)
    expect(intakeRuns).to.equal(runsBefore)

    const report = await binding.intakeOnly({ authorityId })
    expect(report.errorItemIds, await explainIntakeErrors(report.errorItemIds)).to.deep.equal([])
    expect(await inboxHas(id), 'one intake brings it in').to.equal(true)
    expect(signerRequests).to.equal(0)
  })
})
