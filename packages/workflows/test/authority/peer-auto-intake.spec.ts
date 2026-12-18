// peer-auto-intake.spec.ts: the peer binding's automatic intake (`intakeOnly`), its signing-work read
// (`readSigningWork`), and the "already imported" rule for two officers' phones importing the same
// staged row. Every engine is a stateful recording fake; no key, share or signature value appears.
import { expect } from 'chai'
import type { IKeyVault, StagingDecisionSigner, StagingOpener } from '@votetorrent/vote-engine/rn'
import type { Signature } from '@votetorrent/vote-core'
import { createPeerSyncBinding } from '../../src/authority/officer.js'
import type { PeerStagingTransports } from '../../src/authority/officer.js'

const vaultMarker = { __vault: 'marker' } as unknown as IKeyVault
const openerMarker = { __opener: true } as unknown as StagingOpener
const sigMarker = { __sig: true } as unknown as Signature

interface Staged {
  requests?: Array<{ requestId: string; authorityId: string }>
  associationRequests?: Array<{ requestId: string; authorityId: string }>
  attestations?: string[]
}

function rig(
  staged: Staged,
  rows: { registration?: string[]; association?: Record<string, string>; routes?: Record<string, string> } = {},
) {
  const regRows = new Set(rows.registration ?? [])
  const assocRows = new Map<string, string>(Object.entries(rows.association ?? {}))
  // A bridge-route row carries `route`; a peer row omits the key (the engine never sets it to null).
  const assocRoutes = new Map<string, string>(Object.entries(rows.routes ?? {}))
  const calls: string[] = []
  const signersSeen: StagingDecisionSigner[] = []
  let transportsOpened = 0
  let transportsClosed = 0
  // Behaviour switches a test flips.
  const failRegInsert = new Map<string, 'race' | 'fail'>()
  const failAssocInsert = new Map<string, 'race' | 'fail'>()
  let unpublished: string[] = []

  const report = <T>(delivered: T[]) => ({ delivered, unreadable: [] as never[] })
  const createTransports = (d: { opener: StagingOpener; decisionSigner: StagingDecisionSigner }): PeerStagingTransports => {
    transportsOpened += 1
    signersSeen.push(d.decisionSigner)
    const close = async () => {
      transportsClosed += 1
    }
    return {
      strandId: 'n1',
      registration: {
        readStagedRequestsReport: async () =>
          report(
            (staged.requests ?? []).map((r) => ({
              requestId: r.requestId,
              init: { authorityId: r.authorityId },
              requesterKey: 'rk',
              signature: sigMarker,
            })),
          ),
        publishDecision: async () => {
          calls.push('publishDecision')
          return 'cid'
        },
        close,
      },
      association: {
        readStagedRequestsReport: async () =>
          report(
            (staged.associationRequests ?? []).map((r) => ({
              requestId: r.requestId,
              init: { authorityId: r.authorityId },
              requesterKey: 'rk',
              signature: sigMarker,
            })),
          ),
        readStagedAttestationsReport: async () =>
          report((staged.attestations ?? []).map((requestId) => ({ requestId, answer: {}, requesterKey: 'rk', signature: sigMarker }))),
        close,
      },
    } as unknown as PeerStagingTransports
  }

  const engines: Record<string, unknown> = {
    intake: { createOpener: () => openerMarker },
    registration: {
      getRegistrationRequest: async (id: string) => (regRows.has(id) ? { status: 'p' } : undefined),
      submitRegistrationRequest: async (init: { authorityId: string }, _k: string, _s: Signature) => {
        const id = [...(staged.requests ?? [])].find((r) => r.authorityId === init.authorityId && !regRows.has(r.requestId))!.requestId
        const mode = failRegInsert.get(id)
        if (mode === 'race') {
          regRows.add(id) // another officer's import replicated in first
          throw new Error('duplicate key')
        }
        if (mode === 'fail') throw new Error('refused')
        calls.push(`submitRegistrationRequest:${id}`)
        regRows.add(id)
        return id
      },
      listUnpublishedRegistrationDecisions: async () => {
        calls.push('listUnpublishedRegistrationDecisions')
        return unpublished
      },
      publishRegistrationDecision: async () => {
        calls.push('publishRegistrationDecision')
        return {}
      },
      completeDuplicateClosures: async () => {
        calls.push('completeDuplicateClosures')
        return { completed: [], failed: [] }
      },
    },
    association: {
      getAssociationRequest: async (id: string) => (assocRows.has(id) ? { status: assocRows.get(id)! } : undefined),
      listAssociationRequests: async (_a: string, status?: string) =>
        [...assocRows.entries()]
          .filter(([, s]) => s === status)
          .map(([requestId]) => (assocRoutes.has(requestId) ? { requestId, route: assocRoutes.get(requestId)! } : { requestId })),
      submitAssociationRequest: async (init: { authorityId: string }) => {
        const id = [...(staged.associationRequests ?? [])].find((r) => r.authorityId === init.authorityId && !assocRows.has(r.requestId))!.requestId
        const mode = failAssocInsert.get(id)
        if (mode === 'race') {
          assocRows.set(id, 'p')
          throw new Error('duplicate key')
        }
        if (mode === 'fail') throw new Error('refused')
        calls.push(`submitAssociationRequest:${id}`)
        assocRows.set(id, 'p')
        return id
      },
      submitAssociationAttestation: async () => {
        calls.push('submitAssociationAttestation')
      },
      processPendingAssociationRequests: async () => {
        calls.push('processPendingAssociationRequests')
        return { challengesIssued: 0, associated: 0, rejected: 0 }
      },
      processPendingReassociations: async () => {
        calls.push('processPendingReassociations')
        return {}
      },
    },
  }

  let createSignerCalls = 0
  const binding = createPeerSyncBinding({
    getEngine: async <T>(name: string) => engines[name] as T,
    createTransports,
    createSigner: async () => {
      createSignerCalls += 1
      return async () => sigMarker
    },
    resolveVault: () => vaultMarker,
  })

  return {
    binding,
    calls,
    regRows,
    assocRows,
    failRegInsert,
    failAssocInsert,
    signersSeen,
    setUnpublished: (ids: string[]) => {
      unpublished = ids
    },
    createSignerCalls: () => createSignerCalls,
    transports: () => ({ opened: transportsOpened, closed: transportsClosed }),
  }
}

const SIGNING_CALLS = [
  'publishDecision',
  'publishRegistrationDecision',
  'completeDuplicateClosures',
  'processPendingAssociationRequests',
  'processPendingReassociations',
]

describe('peer binding automatic intake (@votetorrent/workflows/authority)', function () {
  this.timeout(20_000)

  it('A1 intakeOnly imports this authority\'s staged requests and attestations and never signs', async () => {
    const r = rig(
      {
        requests: [
          { requestId: 'reg-1', authorityId: 'a1' },
          { requestId: 'reg-other', authorityId: 'a2' },
        ],
        associationRequests: [{ requestId: 'as-1', authorityId: 'a1' }],
        attestations: ['as-c'],
      },
      { association: { 'as-c': 'c' } },
    )
    const report = await r.binding.intakeOnly({ authorityId: 'a1' })

    expect(r.calls).to.include('submitRegistrationRequest:reg-1')
    expect(r.calls).to.include('submitAssociationRequest:as-1')
    expect(r.calls).to.include('submitAssociationAttestation')
    expect(r.regRows.has('reg-other')).to.equal(false)
    expect(report.imported).to.equal(3)
    expect(report.pending).to.equal(0)
    expect(report.errorItemIds).to.deep.equal([])

    for (const signing of SIGNING_CALLS) expect(r.calls).to.not.include(signing)
    expect(r.createSignerCalls()).to.equal(0)
    // The transports' decision signer refuses: a defect that tried to sign would fail loudly.
    let refused: unknown
    try {
      await r.signersSeen[0]!.sign(new Uint8Array(32))
    } catch (err) {
      refused = err
    }
    expect((refused as Error).message).to.include('intakeOnly must never sign')
    expect(r.transports()).to.deep.equal({ opened: 1, closed: 2 })
  })

  it('A2 a request another officer imported first is skipped as already imported, a real failure is reported', async () => {
    const r = rig({
      requests: [
        { requestId: 'reg-race', authorityId: 'a1' },
        { requestId: 'reg-fail', authorityId: 'a1' },
      ],
      associationRequests: [
        { requestId: 'as-race', authorityId: 'a1' },
        { requestId: 'as-fail', authorityId: 'a1' },
      ],
    })
    r.failRegInsert.set('reg-race', 'race')
    r.failRegInsert.set('reg-fail', 'fail')
    r.failAssocInsert.set('as-race', 'race')
    r.failAssocInsert.set('as-fail', 'fail')

    const report = await r.binding.intakeOnly({ authorityId: 'a1' })
    expect([...report.errorItemIds].sort()).to.deep.equal(['as-fail', 'reg-fail'])
    expect(report.imported).to.equal(0)
    expect(report.pending).to.equal(2)

    // The same rule holds for the officer's own sync.
    r.failRegInsert.clear()
    r.failAssocInsert.clear()
    const r2 = rig({ requests: [{ requestId: 'reg-race', authorityId: 'a1' }] })
    r2.failRegInsert.set('reg-race', 'race')
    const syncReport = await r2.binding.syncNow({ authorityId: 'a1' })
    expect(syncReport.errorItemIds).to.deep.equal([])
  })

  it('A3 readSigningWork lists pending and answered association requests and unpublished decisions, signing nothing', async () => {
    const r = rig({ attestations: ['as-answered'] }, { association: { 'as-p': 'p', 'as-answered': 'c', 'as-waiting': 'c', 'as-done': 'a' } })
    r.setUnpublished(['reg-decided'])
    const work = await r.binding.readSigningWork({ authorityId: 'a1' })
    expect(work.associationRequestIds.sort()).to.deep.equal(['as-answered', 'as-p'])
    expect(work.unpublishedDecisionIds).to.deep.equal(['reg-decided'])
    expect(r.createSignerCalls()).to.equal(0)
    for (const signing of SIGNING_CALLS) expect(r.calls).to.not.include(signing)
    expect(r.transports()).to.deep.equal({ opened: 1, closed: 2 })

    // Nothing challenged: no transport is opened at all.
    const quiet = rig({}, { association: { 'as-p': 'p' } })
    const quietWork = await quiet.binding.readSigningWork({ authorityId: 'a1' })
    expect(quietWork).to.deep.equal({ associationRequestIds: ['as-p'], unpublishedDecisionIds: [] })
    expect(quiet.transports().opened).to.equal(0)
  })

  it('A3b readSigningWork leaves out bridge-route requests, which their own bridge pass signs', async () => {
    const r = rig(
      { attestations: ['as-peer-c', 'as-fs-c'] },
      {
        association: { 'as-peer': 'p', 'as-rest': 'p', 'as-fs': 'p', 'as-peer-c': 'c', 'as-fs-c': 'c' },
        routes: { 'as-rest': 'rest', 'as-fs': 'filesystem', 'as-fs-c': 'filesystem' },
      },
    )
    const work = await r.binding.readSigningWork({ authorityId: 'a1' })
    expect(work.associationRequestIds.sort()).to.deep.equal(['as-peer', 'as-peer-c'])

    // Only bridge rows challenged: no transport is opened.
    const bridgeOnly = rig({}, { association: { 'as-fs-c': 'c' }, routes: { 'as-fs-c': 'filesystem' } })
    expect((await bridgeOnly.binding.readSigningWork({ authorityId: 'a1' })).associationRequestIds).to.deep.equal([])
    expect(bridgeOnly.transports().opened).to.equal(0)
  })

  it('A4 readCounts counts an automatic intake failure until the officer\'s own sync redoes the intake', async () => {
    const r = rig({ requests: [{ requestId: 'reg-fail', authorityId: 'a1' }] })
    r.failRegInsert.set('reg-fail', 'fail')
    await r.binding.intakeOnly({ authorityId: 'a1' })
    expect((await r.binding.readCounts({ authorityId: 'a1' })).failed).to.equal(1)

    r.failRegInsert.clear()
    await r.binding.syncNow({ authorityId: 'a1' })
    expect(await r.binding.readCounts({ authorityId: 'a1' })).to.deep.equal({ pending: 0, synced: 1, failed: 0 })
  })

  it('A5 the officer\'s own sync still publishes decisions and runs both association drivers', async () => {
    const r = rig({})
    r.setUnpublished(['reg-decided'])
    await r.binding.syncNow({ authorityId: 'a1' })
    expect(r.calls).to.include('publishRegistrationDecision')
    expect(r.calls).to.include('processPendingAssociationRequests')
    expect(r.calls).to.include('processPendingReassociations')
  })

  it('A6 both new passes require an authority', async () => {
    const r = rig({})
    for (const run of [() => r.binding.intakeOnly({} as never), () => r.binding.readSigningWork({} as never)]) {
      let caught: unknown
      try {
        await run()
      } catch (err) {
        caught = err
      }
      expect((caught as Error).message).to.equal('peer sync requires an authority')
    }
    expect(r.transports().opened).to.equal(0)
  })
})
