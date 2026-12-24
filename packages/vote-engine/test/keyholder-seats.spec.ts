/**
 * keyholder-seats.spec.ts — `listKeyholderSeats`, the read the Authority's key-generation runner uses to
 * find which elections to drive: a seat on the current revision whose key generation is not finished,
 * only for the asked user ids, and none once a signature-valid ElectionKey is published.
 */
import { expect } from 'chai'
import { runDkgToQuiescence, seedDkgElection } from './fixtures/dkg-keyholders.js'

describe('KeyholderDkgEngine.listKeyholderSeats', function () {
  this.timeout(120_000)

  it('lists the asked users open seats, none for others, and none after the key is published', async () => {
    const seeded = await seedDkgElection({ keyholders: ['Alice', 'Bob', 'Carol'], threshold: 2 })
    const { electionId, revision, participants } = seeded
    const [alice, bob] = participants
    const engine = alice!.engine

    expect(await engine.listKeyholderSeats([])).to.deep.equal([])
    expect(await engine.listKeyholderSeats(['not-a-keyholder'])).to.deep.equal([])
    expect(await engine.listKeyholderSeats([alice!.userId])).to.deep.equal([{ electionId, revision, userId: alice!.userId }])
    const two = await engine.listKeyholderSeats([bob!.userId, alice!.userId])
    expect(two.map((s) => s.userId).sort()).to.deep.equal([alice!.userId, bob!.userId].sort())

    await runDkgToQuiescence(participants, electionId)
    const published = await seeded.auth.ctx.db.prepare('select 1 as x from ElectionKey where ElectionId = :electionId').get({ electionId })
    expect(published, 'the DKG published an ElectionKey').to.not.equal(undefined)
    expect(await engine.listKeyholderSeats([alice!.userId, bob!.userId])).to.deep.equal([])
  })
})
