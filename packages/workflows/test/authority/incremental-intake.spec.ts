// incremental-intake.spec.ts: the officer sync reads staged rows from where the last sync stopped
// (incremental-intake.ts). The stream helpers on their own, then the peer binding over a
// cursor-aware fake strand: a second sync reads only new rows and never looks up a settled one, an
// unsettled document is offered again, and every FULL_EVERY-th sync re-reads everything.
import { expect } from 'chai'
import type { IKeyVault, StagingDecisionSigner, StagingOpener, StagingUnreadableRow } from '@votetorrent/vote-engine/rn'
import type { Signature } from '@votetorrent/vote-core'
import { createPeerSyncBinding } from '../../src/authority/officer.js'
import type { PeerStagingTransports } from '../../src/authority/officer.js'
import { FULL_EVERY, beginReads, newStream, newStreams, readInto, settle } from '../../src/authority/incremental-intake.js'

const sigMarker = { __sig: true } as unknown as Signature
const cursorOf = (i: number): string => String(i).padStart(16, '0')

/** A staging table on a fake strand: rows get increasing cursors; reads honour `sinceCursor`. */
function table<T extends { requestId: string }>() {
  const rows: Array<{ cursor: string; doc: T }> = []
  const unreadable: StagingUnreadableRow[] = []
  const sinceSeen: Array<string | undefined> = []
  return {
    sinceSeen,
    add(doc: T): void {
      rows.push({ cursor: cursorOf(rows.length + unreadable.length + 1), doc })
    },
    addUnreadable(requestId: string, reason: string): void {
      unreadable.push({ requestId, cursor: cursorOf(rows.length + unreadable.length + 1), requesterKey: 'rk', stagedAt: 't', reason })
    },
    async read(since?: string) {
      sinceSeen.push(since)
      const delivered = rows.filter((r) => since === undefined || r.cursor > since)
      const bad = unreadable.filter((r) => since === undefined || r.cursor > since)
      const all = [...delivered.map((r) => r.cursor), ...bad.map((r) => r.cursor)].sort()
      return { delivered: delivered.map((r) => r.doc), unreadable: bad, highWaterCursor: all[all.length - 1] }
    },
  }
}

describe('incremental intake: stream helpers', () => {
  it('passes the high-water cursor back, keeps unsettled documents and drops settled ones', async () => {
    const t = table<{ requestId: string }>()
    const s = newStream<{ requestId: string }>()
    t.add({ requestId: 'a' })
    t.add({ requestId: 'b' })
    const first = await readInto(s, false, (c) => t.read(c), (d) => d.requestId)
    expect(first.docs.map((d) => d.requestId)).to.deep.equal(['a', 'b'])
    settle(s, 'a')
    t.add({ requestId: 'c' })
    const second = await readInto(s, false, (c) => t.read(c), (d) => d.requestId)
    expect(t.sinceSeen).to.deep.equal([undefined, cursorOf(2)])
    // b is still unsettled, so it is offered again with the new row c; a is not.
    expect(second.docs.map((d) => d.requestId)).to.deep.equal(['b', 'c'])
  })

  it('filters documents before they enter the stream', async () => {
    const t = table<{ requestId: string; mine: boolean }>()
    const s = newStream<{ requestId: string; mine: boolean }>()
    t.add({ requestId: 'a', mine: false })
    t.add({ requestId: 'b', mine: true })
    const read = await readInto(s, false, (c) => t.read(c), (d) => d.requestId, (d) => d.mine)
    expect(read.docs.map((d) => d.requestId)).to.deep.equal(['b'])
  })

  it('keeps reporting an unreadable row on later syncs without re-reading it', async () => {
    const t = table<{ requestId: string }>()
    const s = newStream<{ requestId: string }>()
    t.addUnreadable('x', 'malformed-row')
    expect((await readInto(s, false, (c) => t.read(c), (d) => d.requestId)).unreadable.map((r) => r.requestId)).to.deep.equal(['x'])
    expect((await readInto(s, false, (c) => t.read(c), (d) => d.requestId)).unreadable.map((r) => r.requestId)).to.deep.equal(['x'])
    expect(t.sinceSeen).to.deep.equal([undefined, cursorOf(1)])
  })

  it('a full read forgets the cursor, the settled ids and the unreadable rows', async () => {
    const t = table<{ requestId: string }>()
    const s = newStream<{ requestId: string }>()
    t.add({ requestId: 'a' })
    await readInto(s, false, (c) => t.read(c), (d) => d.requestId)
    settle(s, 'a')
    const full = await readInto(s, true, (c) => t.read(c), (d) => d.requestId)
    expect(t.sinceSeen[1]).to.equal(undefined)
    expect(full.docs.map((d) => d.requestId)).to.deep.equal(['a'])
  })

  it('makes every FULL_EVERY-th read a full one, starting with the first', () => {
    const streams = newStreams()
    const fulls = Array.from({ length: FULL_EVERY * 2 + 1 }, () => beginReads(streams))
    expect(fulls.filter(Boolean).length).to.equal(3)
    expect(fulls[0]).to.equal(true)
    expect(fulls[FULL_EVERY]).to.equal(true)
  })
})

describe('incremental intake: the peer binding', () => {
  function rig() {
    const regTable = table<{ requestId: string; init: { authorityId: string }; requesterKey: string; signature: Signature }>()
    const assocTable = table<{ requestId: string; init: { authorityId: string }; requesterKey: string; signature: Signature }>()
    const attTable = table<{ requestId: string; answer: object; requesterKey: string; signature: Signature }>()
    const regRows = new Set<string>()
    const assocRows = new Map<string, string>()
    const lookups: string[] = []
    const submitted: string[] = []
    const createTransports = (_d: { opener: StagingOpener; decisionSigner: StagingDecisionSigner }): PeerStagingTransports =>
      ({
        strandId: 'n1',
        registration: {
          readStagedRequestsReport: (since?: string) => regTable.read(since),
          publishDecision: async () => 'cid',
          close: async () => undefined,
        },
        association: {
          readStagedRequestsReport: (since?: string) => assocTable.read(since),
          readStagedAttestationsReport: (since?: string) => attTable.read(since),
          close: async () => undefined,
        },
      }) as unknown as PeerStagingTransports
    let nextReg: string[] = []
    const engines: Record<string, unknown> = {
      intake: { createOpener: () => ({}) as StagingOpener },
      registration: {
        getRegistrationRequest: async (id: string) => {
          lookups.push(`reg:${id}`)
          return regRows.has(id) ? { status: 'p' } : undefined
        },
        submitRegistrationRequest: async () => {
          const id = nextReg.shift()!
          submitted.push(`reg:${id}`)
          regRows.add(id)
          return id
        },
        listUnpublishedRegistrationDecisions: async () => [],
        publishRegistrationDecision: async () => ({}),
        completeDuplicateClosures: async () => ({ completed: [], failed: [] }),
      },
      association: {
        getAssociationRequest: async (id: string) => {
          lookups.push(`assoc:${id}`)
          return assocRows.has(id) ? { status: assocRows.get(id)! } : undefined
        },
        listAssociationRequests: async () => [],
        submitAssociationRequest: async (init: { authorityId: string; id: string }) => {
          submitted.push(`assoc:${init.id}`)
          assocRows.set(init.id, 'p')
          return init.id
        },
        submitAssociationAttestation: async (answer: { id: string }) => {
          submitted.push(`att:${answer.id}`)
          assocRows.set(answer.id, 'a')
        },
        processPendingAssociationRequests: async () => ({}),
        processPendingReassociations: async () => ({}),
      },
    }
    const binding = createPeerSyncBinding({
      getEngine: async <T>(name: string) => engines[name] as T,
      createTransports,
      resolveVault: () => ({}) as IKeyVault,
      createSigner: async () => async () => sigMarker,
    })
    const stageVoter = (id: string): void => {
      regTable.add({ requestId: id, init: { authorityId: 'auth-1' }, requesterKey: 'rk', signature: sigMarker })
      nextReg.push(id)
    }
    const stageAssoc = (id: string): void =>
      assocTable.add({ requestId: id, init: { authorityId: 'auth-1', id } as never, requesterKey: 'rk', signature: sigMarker })
    const stageAttestation = (id: string): void =>
      attTable.add({ requestId: id, answer: { id }, requesterKey: 'rk', signature: sigMarker })
    return { binding, regTable, assocRows, lookups, submitted, stageVoter, stageAssoc, stageAttestation, reset: () => (nextReg = []) }
  }

  it('a second sync reads from the cursor and never looks up a settled request again', async () => {
    const r = rig()
    r.stageVoter('r1')
    const first = await r.binding.syncNow({ authorityId: 'auth-1' })
    expect(first.imported).to.equal(1)
    r.stageVoter('r2')
    r.lookups.length = 0
    const second = await r.binding.syncNow({ authorityId: 'auth-1' })
    expect(second.imported).to.equal(1)
    expect(r.regTable.sinceSeen).to.deep.equal([undefined, cursorOf(1)])
    expect(r.lookups.filter((l) => l.startsWith('reg:'))).to.deep.equal(['reg:r2'])
    expect(second.pending).to.equal(0)
  })

  it('offers an attestation again until its request is challenged, then imports it once', async () => {
    const r = rig()
    r.stageAssoc('a1')
    r.stageAttestation('a1')
    await r.binding.syncNow({ authorityId: 'auth-1' }) // a1 imported as 'p'; its attestation is not actionable yet
    expect(r.submitted).to.deep.equal(['assoc:a1'])
    r.assocRows.set('a1', 'c') // the officer's challenge
    await r.binding.syncNow({ authorityId: 'auth-1' })
    expect(r.submitted).to.deep.equal(['assoc:a1', 'att:a1'])
    await r.binding.syncNow({ authorityId: 'auth-1' })
    expect(r.submitted).to.deep.equal(['assoc:a1', 'att:a1'])
  })

  it(`re-reads everything on every ${FULL_EVERY}th sync`, async () => {
    const r = rig()
    r.stageVoter('r1')
    for (let i = 0; i <= FULL_EVERY; i++) await r.binding.syncNow({ authorityId: 'auth-1' })
    const fullReads = r.regTable.sinceSeen.filter((s) => s === undefined).length
    expect(fullReads).to.equal(2)
  })

  it('keeps reporting the timings of each phase', async () => {
    const r = rig()
    const report = await r.binding.syncNow({ authorityId: 'auth-1' })
    expect(Object.keys(report.timings ?? {})).to.include.members(['open', 'regIntake', 'decisions', 'pending', 'close'])
  })
})
