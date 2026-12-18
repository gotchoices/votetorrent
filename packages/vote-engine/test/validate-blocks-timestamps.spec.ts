/**
 * validate-blocks-timestamps.spec.ts: R7 and R8 with witnessed block times (src/timestamp). When the
 * network requires TSAs, a block counts only if enough of them show it existed before the voting close
 * (law E4: a block stamped after the witnessed close is not counted). With none required, the report and
 * the tally root are exactly what they were.
 */

import { expect } from 'chai'
import { validateElectionBlocks } from '../src/blocks/validate-blocks.js'
import { buildTallyTree } from '../src/blocks/tally-tree.js'
import { createDevTimestampAuthority } from '../src/timestamp/dev-tsa.js'
import { derToText, readTimestampPolicy } from '../src/timestamp/policy.js'
import { voteBlockImprint } from '../src/timestamp/block-stamps.js'
import { FIXTURE_ELECTION_ID, FIXTURE_REVISION, FIXTURE_VOTING_STARTS, makeCommittedElection } from './fixtures/pool-blocks.js'

describe('validate election blocks with witnessed times (E4)', function () {
  this.timeout(60_000)

  const closes = FIXTURE_VOTING_STARTS + 3_600_000
  const scope = { electionId: FIXTURE_ELECTION_ID, electionRevision: FIXTURE_REVISION }
  const tsa = createDevTimestampAuthority({ name: 'E4 TSA', notBefore: FIXTURE_VOTING_STARTS - 86_400_000, notAfter: closes + 86_400_000 })
  const policy = (required: number) => readTimestampPolicy([{ url: 'https://tsa.example', certificate: derToText(tsa.anchor) }], required)
  let set: ReturnType<typeof makeCommittedElection>
  let ballots: any[]
  let release: { secretKey: Uint8Array, jointPublicKey: string }

  before(() => {
    set = makeCommittedElection({ ballotIds: ['ballot-a'], blocks: [{ size: 3 }, { size: 4 }, { size: 3 }] })
    ballots = set.election.ballots.map(b => ({ ...b.template, questions: b.template.questions.map((q: any) => ({ ...q, required: false })) }))
    release = { secretKey: set.election.electionSecret, jointPublicKey: set.election.electionKey.jointPublicKey }
  })

  const token = (row: any, at: number): { BlockCid: string, Token: string } => ({
    BlockCid: row.Cid,
    Token: derToText(tsa.stamp(voteBlockImprint({ electionId: FIXTURE_ELECTION_ID, electionRevision: FIXTURE_REVISION, ballotId: row.BallotId, cid: row.Cid }), { genTime: at }))
  })
  const input = (over: Record<string, unknown> = {}): any => ({
    scope,
    rows: set.rows,
    voterRows: set.voterRows,
    ballots,
    ...set.authorization,
    timeline: { votingStarts: FIXTURE_VOTING_STARTS, accruingVotes: closes },
    release,
    ...over
  })
  const codes = (r: any): string[][] => r.blocks.map((b: any) => b.findings.filter((f: any) => f.severity === 'error').map((f: any) => f.code))

  it('changes nothing when the network requires no TSA', () => {
    const before = buildTallyTree(input())
    const after = buildTallyTree(input({ timestamps: { policy: policy(0), tokens: [] } }))
    expect(before.ok && after.ok).to.equal(true)
    if (!before.ok || !after.ok) return
    expect(after.tally.root).to.equal(before.tally.root)
    expect(after.validation.totals).to.deep.equal(before.validation.totals)
  })

  it('counts a block witnessed in time, excludes one stamped after the close or never stamped', () => {
    const [early, late] = set.rows
    const tokens = [token(early, FIXTURE_VOTING_STARTS + 60_000), token(late, closes + 1)]
    const r = validateElectionBlocks(input({ timestamps: { policy: policy(1), tokens } }))
    expect(r.ok).to.equal(true)
    if (!r.ok) return
    const byCid = new Map(r.blocks.map(b => [b.blockCid, b]))
    expect(byCid.get(early.Cid)!.status).to.equal('valid')
    expect(byCid.get(late.Cid)!.findings.map(f => f.code)).to.include('stamped-after-close')
    expect(byCid.get(late.Cid)!.status).to.equal('invalid')
    const unstamped = set.rows.find(x => x.Cid !== early.Cid && x.Cid !== late.Cid)!
    expect(byCid.get(unstamped.Cid)!.findings.map(f => f.code)).to.include('block-not-timestamped')
    expect(r.totals.excluded).to.equal(byCid.get(late.Cid)!.attestedEntries + byCid.get(unstamped.Cid)!.attestedEntries)

    const tallied = buildTallyTree(input({ timestamps: { policy: policy(1), tokens } }))
    expect(tallied.ok).to.equal(true)
    if (!tallied.ok) return
    expect(tallied.validation.totals.valid).to.equal(byCid.get(early.Cid)!.votes.filter(v => v.status === 'valid').length)
  })

  it('a token stamped before voting opened excludes the block', () => {
    const tokens = set.rows.map((row: any, i: number) => token(row, i === 0 ? FIXTURE_VOTING_STARTS - 1000 : FIXTURE_VOTING_STARTS + 1000))
    const r = validateElectionBlocks(input({ timestamps: { policy: policy(1), tokens } }))
    expect(r.ok && codes(r).filter(c => c.includes('stamped-before-voting')).length).to.equal(1)
  })

  it('every block stamped in time leaves the totals as they were without timestamps', () => {
    const tokens = set.rows.map((row: any) => token(row, FIXTURE_VOTING_STARTS + 1000))
    const plain = validateElectionBlocks(input())
    const stamped = validateElectionBlocks(input({ timestamps: { policy: policy(1), tokens } }))
    expect(plain.ok && stamped.ok).to.equal(true)
    if (plain.ok && stamped.ok) expect(stamped.totals).to.deep.equal(plain.totals)
  })

  it('refuses the input when timestamps are required and the timeline has no close', () => {
    const r = validateElectionBlocks(input({ timeline: { votingStarts: FIXTURE_VOTING_STARTS }, timestamps: { policy: policy(1), tokens: [] } }))
    expect(r).to.include({ ok: false, reason: 'malformed-input' })
  })
})
