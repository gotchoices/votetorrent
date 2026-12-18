/**
 * election-certification.spec.ts — schema version 3 (election.md "Certification"): an authority
 * certifies the election's published tally, positive or negative, signed under 'mel'. Real schema,
 * real signatures: a DKG election whose keys are released and whose tally is published.
 */
import { expect } from 'chai'
import type { EngineContext } from '../src/types.js'
import { KeyReleaseEngine } from '../src/key-release/key-release-engine.js'
import { releasingKeysAt } from '../src/key-release/release-window.js'
import { buildTallyTree } from '../src/blocks/tally-tree.js'
import { TallyPublicationEngine } from '../src/tally/tally-publication.js'
import { CertificationError, certifyElection, readCertifications, readLatestTally } from '../src/election/certification.js'
import { makeTestSignCallback } from './fixtures/test-context.js'
import { runDkgToQuiescence, seedDkgElection } from './fixtures/dkg-keyholders.js'

describe('election certification (schema version 3)', function () {
  this.timeout(240000)

  let elec: Awaited<ReturnType<typeof seedDkgElection>>
  let ctx: EngineContext
  let tallyRoot: string
  let prompts = 0

  const sign = () => {
    const inner = makeTestSignCallback(elec.auth.user)
    return async (digest: Uint8Array) => { prompts++; return inner(digest) }
  }

  before(async function () {
    this.timeout(240000)
    elec = await seedDkgElection({ keyholders: ['ce-1', 'ce-2', 'ce-3'], threshold: 2 })
    await runDkgToQuiescence(elec.participants, elec.electionId)
    ctx = elec.auth.ctx
    const timeline = await ctx.db.prepare('select Timeline from ElectionRevision where ElectionId = :id').get({ id: elec.electionId })
    const at = releasingKeysAt(JSON.parse(timeline!.Timeline as string) as Record<string, number>)!
    for (const p of elec.participants.slice(0, 2)) {
      await new KeyReleaseEngine({ db: ctx.db }, { vault: p.vault, now: () => at }).releaseKeyShare(elec.electionId, p.signer)
    }
    const key = await new KeyReleaseEngine({ db: ctx.db }).reconstructElectionKey(elec.electionId)
    const built = buildTallyTree({
      scope: { electionId: elec.electionId, electionRevision: elec.revision },
      rows: [], voterRows: [], ballots: [], registrants: [], associations: [],
      timeline: { votingStarts: 0 },
      release: { secretKey: key.secretKey, jointPublicKey: key.jointPublicKey }
    })
    key.secretKey.fill(0)
    if (!built.ok) throw new Error(`fixture: buildTallyTree refused: ${built.reason}`)
    const user = elec.auth.user
    const published = await new TallyPublicationEngine({ db: ctx.db }, () => at + 60_000)
      .publishElectionTally(built.tally, { userId: user.id, signingPublicKey: user.activeKeys[0]!.key, sign: makeTestSignCallback(user) })
    expect(published.outcome).to.equal('published')
    tallyRoot = built.tally.root
  })

  it('C0 the latest tally is the published one', async () => {
    expect(await readLatestTally(ctx.db, elec.electionId)).to.deep.equal({ electionRevision: elec.revision, tallyRoot })
  })

  it('C1 at a mel threshold of 1 the officer certifies with one prompt, and it is in effect at once, naming the tally', async () => {
    prompts = 0
    const view = await certifyElection(ctx, { electionId: elec.electionId, authorityId: elec.auth.authority.id, outcome: 'negative', statement: '  Two precincts reported late.  ' }, sign())
    expect(prompts).to.equal(1)
    expect(view).to.deep.include({
      status: 'certified', outcome: 'negative', statement: 'Two precincts reported late.',
      electionRevision: elec.revision, tallyRoot, authorityId: elec.auth.authority.id
    })
    const listed = await readCertifications(ctx.db, elec.electionId)
    expect(listed).to.have.length(1)
  })

  it('C2 a second certification by the same authority is refused before any signature', async () => {
    prompts = 0
    try {
      await certifyElection(ctx, { electionId: elec.electionId, authorityId: elec.auth.authority.id, outcome: 'positive', statement: '' }, sign())
      expect.fail('certified twice')
    } catch (e) {
      expect(e).to.be.instanceOf(CertificationError)
      expect((e as CertificationError).code).to.equal('already-certified')
    }
    expect(prompts).to.equal(0)
  })

  it('C3 the schema refuses changing or removing a certification', async () => {
    let refused = 0
    for (const sql of [
      "update ElectionCertification set Outcome = 'p' where ElectionId = :id",
      'delete from ElectionCertification where ElectionId = :id'
    ]) {
      try { await ctx.db.exec(sql, { id: elec.electionId }) } catch { refused++ }
    }
    expect(refused).to.equal(2)
    expect((await readCertifications(ctx.db, elec.electionId))[0]!.outcome).to.equal('negative')
  })

  it('C4 the schema refuses a certification row without a reached signing session', async () => {
    let refused = false
    try {
      await ctx.db.exec(
        `insert into ElectionCertification (ElectionId, AuthorityId, ElectionRevision, TallyRoot, Outcome, Statement, CertifiedAt)
         with context SigningNonce = 'no-such-session', Tid = 1
         values (:e, :a, :r, :t, 'p', '', '2026-11-30T00:00:00.000Z')`,
        { e: elec.electionId, a: 'other-authority', r: elec.revision, t: tallyRoot }
      )
    } catch { refused = true }
    expect(refused).to.equal(true)
  })

  it('C5 an election with no published tally cannot be certified', async () => {
    try {
      await certifyElection(ctx, { electionId: 'election-without-tally', authorityId: elec.auth.authority.id, outcome: 'positive', statement: '' }, sign())
      expect.fail('certified without a tally')
    } catch (e) {
      expect((e as CertificationError).code).to.equal('no-tally')
    }
  })
})
