/**
 * election-results.spec.ts — ElectionResultsEngine: loads the committed rows, rebuilds the key from the released
 * shares, runs buildTallyTree and summarizes per option. The rows are the real-crypto pool-blocks fixtures (real
 * election secret, real block ciphertext, real voter and consent signatures); the database and the key release are
 * stubs, so this spec checks the wiring. The SQL itself runs against a real strand in the host election rehearsal.
 *
 * The last describe runs a disputed voter end to end on one host with nothing stubbed but the network: a real
 * schema database, a 2-of-3 keyholder DKG, registrants and device associations through the real vrg ceremonies,
 * PoolAgents negotiating through in-process rendezvous and committing with commitPoolBlock, the agents' own
 * recordVoteDispute, a real key release, and the results engine's own SQL.
 */
import { expect } from 'chai'
import { ElectionResultsEngine, toIsoZ, votingStartsAt } from '../src/results/index.js'
import { buildTallyTree } from '../src/blocks/tally-tree.js'
import { KeyReleaseError } from '../src/key-release/key-release-engine.js'
import { consentDigest } from '../src/pool/pool-block.js'
import { makeP256TestKey, signDigestP256 } from './fixtures/p256-signer.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { ElectionType, type Signature } from '@votetorrent/vote-core'
import { KeyReleaseEngine } from '../src/key-release/key-release-engine.js'
import { releasingKeysAt } from '../src/key-release/release-window.js'
import { encryptVoteEntry } from '../src/key-release/index.js'
import { seedRegistrantAssociation } from '../src/dev/seed-registrant-association.js'
import { nowCanonicalDatetime } from '../src/utils.js'
import {
  PoolAgent,
  PoolRendezvous,
  createInMemoryRendezvousClient,
  poolIdentityFromRawKey,
  type PoolBallot,
  type PoolOutcome
} from '../src/pool/index.js'
import { commitPoolBlock, recordVoteDispute } from '../src/pool/pool-block.js'
import { ballotTemplateDigest, buildVoteEntry, canonicalJson, makeVoteNonce, type TemplateBallot } from '../src/voting/index.js'
import { runDkgToQuiescence, seedDkgElection } from './fixtures/dkg-keyholders.js'
import { seedBallot, testKeyPairFor, type TestElectionContext } from './fixtures/test-context.js'
import {
  signVoterEntry,
  FIXTURE_EXPIRATION,
  FIXTURE_ELECTION_ID,
  FIXTURE_REVISION,
  FIXTURE_VOTING_STARTS,
  makeCommittedElection,
  type CommittedFixtureSet
} from './fixtures/pool-blocks.js'

type Row = Record<string, unknown>

// voters 0..5: q1 a,a,b,a,c,b -> a 3, b 2, c 1; q2 x for all, plus y for voter 1 -> x 6, y 1, z 0
const Q1 = ['a', 'a', 'b', 'a', 'c', 'b']
const selections = (i: number): Record<string, string[]> => ({ q1: [Q1[i]!], q2: i === 1 ? ['x', 'y'] : ['x'] })

function fixture (): CommittedFixtureSet {
  return makeCommittedElection({ blocks: [{ size: 3, payloadVersion: 2, selections }, { size: 3, payloadVersion: 2, selections }] })
}

interface StubOptions {
  election?: Row | null
  timeline?: unknown
  registrants?: Row[]
  associations?: Row[]
  extraVoterRows?: Row[]
  disputeRows?: Row[]
  failOn?: RegExp
}

function stubCtx (set: CommittedFixtureSet, opts: StubOptions = {}) {
  const queries: string[] = []
  const registrants = opts.registrants ?? set.authorization.registrants
  const associations = opts.associations ?? set.authorization.associations
  const fail = (sql: string): void => {
    queries.push(sql)
    if (opts.failOn?.test(sql) === true) throw new Error('disk on fire')
  }
  const db = {
    prepare (sql: string) {
      return {
        async get (params: Row): Promise<Row | undefined> {
          fail(sql)
          if (/from Election where/.test(sql)) {
            return opts.election === null ? undefined : (opts.election ?? { Id: params.electionId, AuthorityId: 'authority-blocks-1' })
          }
          if (/from ElectionRevision/.test(sql)) {
            return { Timeline: JSON.stringify(opts.timeline ?? { votingStarts: FIXTURE_VOTING_STARTS }) }
          }
          if (/from Registrant where/.test(sql)) return registrants.find(r => r.Id === params.id)
          throw new Error(`unexpected get: ${sql}`)
        }
      }
    },
    async * eval (sql: string, params: Row): AsyncGenerator<Row> {
      fail(sql)
      if (/from VoteBlock where/.test(sql)) {
        for (const r of set.rows) if (r.ElectionId === params.electionId && r.ElectionRevision === params.revision) yield { ...r }
        return
      }
      if (/from VoteBlockVoter where/.test(sql)) {
        for (const r of [...set.voterRows, ...(opts.extraVoterRows ?? [])]) if (r.ElectionId === params.electionId) yield { ...r }
        return
      }
      if (/from VoteDispute where/.test(sql)) {
        for (const r of opts.disputeRows ?? []) if (r.ElectionId === params.electionId) yield { ...r }
        return
      }
      if (/from Association where/.test(sql)) {
        for (const a of associations) if (a.RegistrantId === params.id) yield { ...a }
        return
      }
      // the network's timestamp policy: none required, as on every network today
      if (/from Network$/.test(sql)) {
        yield { TimestampAuthorities: '[]', NumberRequiredTSAs: 0 }
        return
      }
      throw new Error(`unexpected eval: ${sql}`)
    }
  }
  return { ctx: { db } as never, queries }
}

function stubKeyRelease (set: CommittedFixtureSet, opts: { phase?: string, releasedCount?: number, reconstructError?: Error } = {}) {
  const handedOut: Uint8Array[] = []
  let reconstructCalls = 0
  return {
    handedOut,
    get reconstructCalls () { return reconstructCalls },
    engine: {
      async getKeyReleaseStatus (electionId: string) {
        return {
          electionId, revision: FIXTURE_REVISION, phase: opts.phase ?? 'reconstructable', releasingKeysAt: 1, hasEnteredReleasingKeys: true,
          threshold: 2, participants: 2, releasedCount: opts.releasedCount ?? 2, releasedUserIds: [], awaitingUserIds: [], rejectedReleases: [], electionKey: null
        } as never
      },
      async reconstructElectionKey (electionId: string) {
        reconstructCalls++
        if (opts.reconstructError !== undefined) throw opts.reconstructError
        const secretKey = new Uint8Array(set.election.electionSecret)
        handedOut.push(secretKey)
        return {
          electionId, revision: FIXTURE_REVISION, jointPublicKey: set.election.electionKey.jointPublicKey, secretKey,
          threshold: 2, participants: 2, usedUserIds: ['kh-a', 'kh-b'], rejectedReleases: []
        }
      }
    }
  }
}

const templatesOf = (set: CommittedFixtureSet) => async () => set.election.ballots.map(b => b.template) as never

describe('ElectionResultsEngine', () => {
  it('decrypts, validates and tallies every committed block, then wipes the rebuilt secret', async () => {
    const set = fixture()
    const { ctx } = stubCtx(set)
    const kr = stubKeyRelease(set)
    const results = await new ElectionResultsEngine(ctx, { keyRelease: kr.engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)

    expect(results.status).to.equal('tallied')
    if (results.status !== 'tallied') return
    expect(results.revision).to.equal(FIXTURE_REVISION)
    expect(results.blockCount).to.equal(2)
    expect(results.keyholdersUsed).to.equal(2)
    expect(results.totals).to.include({ blocks: 2, entries: 6, valid: 6, invalid: 0, excluded: 0, undecryptable: 0 })

    expect(results.ballots).to.have.length(1)
    const ballot = results.ballots[0]!
    expect(ballot).to.include({ ballotId: 'ballot-a', votes: 6, valid: 6, invalid: 0, excluded: 0 })
    expect(ballot.questions.map(q => q.code)).to.deep.equal(['q1', 'q2', 'q3'])
    const [q1, q2, q3] = ballot.questions
    expect(q1).to.deep.include({ title: 'Question one', counted: true, answered: 6, blank: 0 })
    expect(q1!.options).to.deep.equal([
      { code: 'a', title: 'Option A', count: 3 },
      { code: 'b', title: 'Option B', count: 2 },
      { code: 'c', title: 'Option C', count: 1 }
    ])
    expect(q2!.options.map(o => o.count)).to.deep.equal([6, 1, 0])
    expect(q3).to.deep.include({ type: 'rank', counted: false, answered: 0, options: [] })

    // the same root an independent buildTallyTree over the same inputs gives
    const independent = buildTallyTree({
      scope: { electionId: FIXTURE_ELECTION_ID, electionRevision: FIXTURE_REVISION },
      rows: set.rows,
      voterRows: set.voterRows,
      ballots: set.election.ballots.map(b => b.template) as never,
      ...set.authorization,
      release: { secretKey: new Uint8Array(set.election.electionSecret), jointPublicKey: set.election.electionKey.jointPublicKey }
    })
    expect(independent.ok).to.equal(true)
    if (independent.ok) expect(results.tallyRoot).to.equal(independent.tally.root)
    expect(JSON.parse(JSON.stringify(results.tally)).root).to.equal(results.tallyRoot)

    expect(kr.handedOut).to.have.length(1)
    expect([...kr.handedOut[0]!].every(b => b === 0)).to.equal(true)
  })

  it('reports a voter whose second device signed another block as disputed, beside unchanged counts and roots', async () => {
    const set = fixture()
    const v = set.blocks[0]!.voters[0]!
    const reg = v.voterEntry.registrantId
    const device2 = makeP256TestKey()
    const cid = 'bafy-refused-block'
    const blockId = 'refused-block-id'
    const disputeRow: Row = {
      ElectionId: FIXTURE_ELECTION_ID, BallotId: set.blocks[0]!.row.BallotId, RegistrantId: reg, BlockCid: cid, BlockId: blockId,
      ElectionRevision: FIXTURE_REVISION, DeviceKey: device2.pubHex,
      Signature: signDigestP256(consentDigest({ cid, blockId }, set.blocks[0]!.ballot.poolBallot, reg, device2.pubHex), device2.privBytes)
    }
    const associations = [...set.authorization.associations, { RegistrantId: reg, DeviceKey: device2.pubHex, Expiration: FIXTURE_EXPIRATION }]
    const run = async (disputeRows: Row[]) => {
      const { ctx, queries } = stubCtx(set, { associations, disputeRows })
      const results = await new ElectionResultsEngine(ctx, { keyRelease: stubKeyRelease(set).engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)
      if (results.status !== 'tallied') throw new Error(`not tallied: ${JSON.stringify(results)}`)
      return { results, queries }
    }
    const plain = await run([])
    const disputed = await run([disputeRow])
    expect(plain.results.disputed).to.deep.equal([])
    expect(plain.results.ballots.map(b => b.disputed)).to.deep.equal([0])
    expect(disputed.results.disputed).to.deep.equal([{ ballotId: set.blocks[0]!.row.BallotId, registrantId: reg }])
    expect(disputed.results.ballots.map(b => b.disputed)).to.deep.equal([1])
    expect(disputed.results.totals).to.deep.equal({ ...plain.results.totals, disputed: 1 })
    expect(disputed.results.tallyRoot).to.equal(plain.results.tallyRoot)
    expect(disputed.results.blockRoot).to.equal(plain.results.blockRoot)
    expect(disputed.results.ballots.map(b => ({ ...b, disputed: 0 }))).to.deep.equal(plain.results.ballots)
    // one read per election, no IN list
    const reads = disputed.queries.filter(q => /from VoteDispute/.test(q))
    expect(reads).to.have.length(1)
    expect(reads[0]).to.match(/where ElectionId = :electionId$/)
  })

  it('recounts on the same database when a dispute arrives after a tally (the tally memo keys on disputes)', async () => {
    const set = fixture()
    const v = set.blocks[0]!.voters[0]!
    const reg = v.voterEntry.registrantId
    const device2 = makeP256TestKey()
    const cid = 'bafy-refused-block-later'
    const blockId = 'refused-block-later-id'
    const disputeRow: Row = {
      ElectionId: FIXTURE_ELECTION_ID, BallotId: set.blocks[0]!.row.BallotId, RegistrantId: reg, BlockCid: cid, BlockId: blockId,
      ElectionRevision: FIXTURE_REVISION, DeviceKey: device2.pubHex,
      Signature: signDigestP256(consentDigest({ cid, blockId }, set.blocks[0]!.ballot.poolBallot, reg, device2.pubHex), device2.privBytes)
    }
    const associations = [...set.authorization.associations, { RegistrantId: reg, DeviceKey: device2.pubHex, Expiration: FIXTURE_EXPIRATION }]
    const disputeRows: Row[] = []
    // ONE database for every read, so a later read can hit the memo an earlier one filled
    const { ctx } = stubCtx(set, { associations, disputeRows })
    const engine = new ElectionResultsEngine(ctx, { keyRelease: stubKeyRelease(set).engine, loadBallots: templatesOf(set) })
    const first = await engine.getElectionResults(FIXTURE_ELECTION_ID)
    if (first.status !== 'tallied') throw new Error(`not tallied: ${JSON.stringify(first)}`)
    expect(first.disputed).to.deep.equal([])
    const again = await engine.getElectionResults(FIXTURE_ELECTION_ID)
    if (again.status !== 'tallied') throw new Error(`not tallied: ${JSON.stringify(again)}`)
    expect(again.tallyRoot).to.equal(first.tallyRoot)
    disputeRows.push(disputeRow)
    const later = await engine.getElectionResults(FIXTURE_ELECTION_ID)
    if (later.status !== 'tallied') throw new Error(`not tallied: ${JSON.stringify(later)}`)
    expect(later.disputed).to.deep.equal([{ ballotId: set.blocks[0]!.row.BallotId, registrantId: reg }])
    expect(later.totals).to.deep.equal({ ...first.totals, disputed: 1 })
  })

  it('reports awaiting-keys with the release count, and never rebuilds the key, before k shares are released', async () => {
    const set = fixture()
    const { ctx } = stubCtx(set)
    const kr = stubKeyRelease(set, { phase: 'releasing', releasedCount: 1 })
    const results = await new ElectionResultsEngine(ctx, { keyRelease: kr.engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)
    expect(results).to.deep.include({ status: 'awaiting-keys', phase: 'releasing', releasedCount: 1, threshold: 2, participants: 2 })
    expect(kr.reconstructCalls).to.equal(0)
  })

  it('reports no-election for an unknown election id', async () => {
    const set = fixture()
    const { ctx } = stubCtx(set, { election: null })
    const results = await new ElectionResultsEngine(ctx, { keyRelease: stubKeyRelease(set).engine, loadBallots: templatesOf(set) }).getElectionResults('nope')
    expect(results).to.deep.equal({ status: 'no-election', electionId: 'nope' })
  })

  it('reports a failed reconstruction by its KeyReleaseError code', async () => {
    const set = fixture()
    const { ctx } = stubCtx(set)
    const kr = stubKeyRelease(set, { reconstructError: new KeyReleaseError('group-key-mismatch', 'nope') })
    const results = await new ElectionResultsEngine(ctx, { keyRelease: kr.engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)
    expect(results).to.deep.include({ status: 'unavailable', reason: 'group-key-mismatch' })
  })

  it('excludes a block whose voter has no readable registrant, and still counts the other block', async () => {
    const set = fixture()
    const missing = set.blocks[0]!.voters[0]!.voterEntry.registrantId
    const { ctx } = stubCtx(set, { registrants: set.authorization.registrants.filter(r => r.Id !== missing) })
    const results = await new ElectionResultsEngine(ctx, { keyRelease: stubKeyRelease(set).engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)
    expect(results.status).to.equal('tallied')
    if (results.status !== 'tallied') return
    const ballot = results.ballots[0]!
    // an excluded block counts its ATTESTED entries (WR-04): 2 of its 3 voters still authenticate
    expect(ballot).to.include({ votes: 5, excluded: 2, valid: 3 })
    expect(results.totals).to.include({ blocks: 2, valid: 3, excluded: 2 })
    expect(ballot.questions[0]!.options.reduce((n, o) => n + o.count, 0)).to.equal(3)
  })

  it('ignores voter rows of another revision', async () => {
    const set = fixture()
    const stray = { ...set.voterRows[0]!, RegistrantId: 'registrant-old', ElectionRevision: 0 }
    const { ctx } = stubCtx(set, { extraVoterRows: [stray] })
    const results = await new ElectionResultsEngine(ctx, { keyRelease: stubKeyRelease(set).engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)
    expect(results.status).to.equal('tallied')
  })

  it('reads zone-less and Date expirations as UTC', async () => {
    const set = fixture()
    const { ctx } = stubCtx(set, {
      registrants: set.authorization.registrants.map(r => ({ ...r, Expiration: '2030-01-01T00:00:00' })),
      associations: set.authorization.associations.map(a => ({ ...a, Expiration: new Date('2030-01-01T00:00:00Z') }))
    })
    const results = await new ElectionResultsEngine(ctx, { keyRelease: stubKeyRelease(set).engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)
    expect(results.status).to.equal('tallied')
    if (results.status === 'tallied') expect(results.totals.excluded).to.equal(0)
  })

  it('turns a database error into unavailable and still wipes the secret', async () => {
    const set = fixture()
    const { ctx } = stubCtx(set, { failOn: /from VoteBlock where/ })
    const kr = stubKeyRelease(set)
    const results = await new ElectionResultsEngine(ctx, { keyRelease: kr.engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)
    expect(results).to.deep.include({ status: 'unavailable', reason: 'read-failed' })
    expect([...kr.handedOut[0]!].every(b => b === 0)).to.equal(true)
  })

  it('refuses a timeline without votingStarts', async () => {
    const set = fixture()
    const { ctx } = stubCtx(set, { timeline: { releasingKeys: 5 } })
    const results = await new ElectionResultsEngine(ctx, { keyRelease: stubKeyRelease(set).engine, loadBallots: templatesOf(set) }).getElectionResults(FIXTURE_ELECTION_ID)
    expect(results).to.deep.include({ status: 'unavailable', reason: 'no-timeline' })
  })
})

describe('election results helpers', () => {
  it('toIsoZ keeps ISO-Z text and converts other datetime shapes to UTC ISO-Z', () => {
    expect(toIsoZ('2030-01-01T00:00:00.000Z')).to.equal('2030-01-01T00:00:00.000Z')
    expect(toIsoZ('2030-01-01T00:00:00')).to.equal('2030-01-01T00:00:00.000Z')
    expect(toIsoZ(Date.UTC(2030, 0, 1))).to.equal('2030-01-01T00:00:00.000Z')
    expect(toIsoZ('garbage')).to.equal('garbage')
  })

  it('votingStartsAt reads epoch ms or ISO-Z from timeline JSON and refuses anything else', () => {
    expect(votingStartsAt(JSON.stringify({ votingStarts: 1000 }))).to.equal(1000)
    expect(votingStartsAt({ votingStarts: '2026-06-01T00:00:00.000Z' })).to.equal(Date.parse('2026-06-01T00:00:00.000Z'))
    expect(votingStartsAt('{not json')).to.equal(null)
    expect(votingStartsAt({ votingStarts: '2026-06-01' })).to.equal(null)
    expect(votingStartsAt({})).to.equal(null)
  })
})

describe('a voter who votes from two devices, end to end on the host', function () {
  this.timeout(300_000)

  /** secp256k1 sign callback for the authority officer (the vrg ceremonies), as vote-block-schema.spec does. */
  function officerSigner (userId: string): (digest: Uint8Array) => Promise<Signature> {
    const { privateHex, publicHex } = testKeyPairFor(userId)
    const privBytes = hexToBytes(privateHex)
    return async (digest: Uint8Array): Promise<Signature> => ({
      signerUserId: userId,
      signerKey: publicHex,
      signature: bytesToHex(secp256k1.sign(digest, privBytes))
    })
  }

  /**
   * Two pools that never meet, one device of the voter in each. `refusalDelayMs`: how long after the first vote is
   * recorded the second pool's commit (and so its refusal) happens; while it waits, a second device that is a pool
   * member can already see its voter's vote recorded elsewhere on its own poll.
   */
  async function twoDeviceElection (refusalDelayMs: number): Promise<void> {
    // No timestamp authorities required, as on every network today (the fixture network otherwise names one with
    // no certificate, which the results engine refuses as an invalid policy).
    const elec = await seedDkgElection({
      keyholders: ['e2e-kh-1', 'e2e-kh-2', 'e2e-kh-3'],
      threshold: 2,
      network: { policies: { timestampAuthorities: [], numberRequiredTSAs: 0, electionType: ElectionType.adhoc } }
    })
    await runDkgToQuiescence(elec.participants, elec.electionId)
    const ctx = elec.auth.ctx
    const db = ctx.db
    const electionId = elec.electionId
    const revision = elec.revision
    const { ballotId } = await seedBallot(elec.auth as unknown as TestElectionContext, 'e2e-ballot-1')
    const keyRow = await db.prepare('select JointPublicKey from ElectionKey where ElectionId = :electionId and ElectionRevision = :revision').get({ electionId, revision })
    const jointPublicKey = keyRow!.JointPublicKey as string
    const timelineRow = await db.prepare('select Timeline from ElectionRevision where ElectionId = :electionId').get({ electionId })
    const timeline = JSON.parse(timelineRow!.Timeline as string) as Record<string, number>
    const inWindowMs = timeline.votingStarts! + 1

    const template: TemplateBallot = {
      id: ballotId,
      electionId,
      authorityId: elec.auth.authority.id,
      description: 'Two-device ballot',
      districts: [],
      questions: [{
        code: 'q1', title: 'Pick one', type: 'select', optionRange: { min: 1, max: 1 },
        options: [{ code: 'a', title: 'A' }, { code: 'b', title: 'B' }, { code: 'c', title: 'C' }]
      }]
    }
    const ballot: PoolBallot = { electionKey: { electionId, revision, jointPublicKey }, ballotId, templateDigest: ballotTemplateDigest(template, revision) }

    // One device: its own P-256 key associated with the registrant (real vrg ceremony), its own pool identity,
    // its own vote and its own signed voter entry.
    const sign = officerSigner(elec.auth.user.id)
    interface Device { registrantId: string, priv: Uint8Array, pubHex: string, choice: string, label: string }
    const device = async (registrantId: string, choice: string, label: string): Promise<Device> => {
      const { privBytes, pubHex } = makeP256TestKey()
      await seedRegistrantAssociation(ctx, elec.auth.authority.id, { id: registrantId }, pubHex, sign)
      return { registrantId, priv: privBytes, pubHex, choice, label }
    }
    const stamp = Date.now()
    const twoDeviceVoter = `e2e-registrant-${stamp}-r`
    // device A and device B belong to ONE registrant; A votes 'a', B votes 'b'. Everyone else votes 'c'.
    const deviceA = await device(twoDeviceVoter, 'a', 'R-A')
    const deviceB = await device(twoDeviceVoter, 'b', 'R-B')
    const others: Device[] = []
    for (let i = 1; i <= 6; i++) others.push(await device(`e2e-registrant-${stamp}-${i}`, 'c', `V${i}`))

    const logs: string[] = []
    const agentFor = (d: Device, rendezvous: PoolRendezvous, deadlineAt: number, commitGate: Promise<void> | null, onCommitted: () => void) => {
      const identity = poolIdentityFromRawKey(ed25519.utils.randomSecretKey())
      const voteEntry = buildVoteEntry({ ballot: template, electionRevision: revision, selections: { q1: [d.choice] }, nonce: makeVoteNonce(globalThis.crypto.getRandomValues(new Uint8Array(32))) })
      const voterEntry = signVoterEntry({
        v: 1, electionId, electionRevision: revision, registrantId: d.registrantId, privateCid: `private-${d.label}`, publicCid: null,
        deviceKey: d.pubHex, attestationCid: null, ballots: [{ ballotId, templateDigest: ballot.templateDigest }]
      }, d.priv)
      return new PoolAgent({
        identity,
        rendezvous: createInMemoryRendezvousClient(rendezvous, `transport-${d.label}`),
        ballot,
        contribution: { member: identity.peerId, voteCiphertext: encryptVoteEntry(ballot.electionKey, ballotId, canonicalJson(voteEntry)), voterEntry },
        signConsent: async (digest) => signDigestP256(digest, d.priv),
        // the Voter's sending port, over this host's database (workflows vote-sending-port.ts)
        commit: async (block, signatures) => {
          if (commitGate !== null) { await commitGate; if (refusalDelayMs > 0) await new Promise(resolve => setTimeout(resolve, refusalDelayMs)) }
          const result = await commitPoolBlock(db, block, ballot, signatures, { nowMs: inWindowMs, now: nowCanonicalDatetime() })
          if (result.ok) onCommitted()
          return result
        },
        recordDispute: async (block, signature) => await recordVoteDispute(db, block, ballot, signature, { now: nowCanonicalDatetime() }),
        findRecordedVote: async () => {
          const row = await db.prepare('select BlockCid from VoteBlockVoter where ElectionId = :e and BallotId = :b and RegistrantId = :r').get({ e: electionId, b: ballotId, r: d.registrantId })
          return typeof row?.BlockCid === 'string' ? row.BlockCid : null
        },
        log: (event, detail) => { logs.push(`${d.label} ${event} ${JSON.stringify(detail ?? {})}`) },
        quietMs: 400,
        presentIntervalMs: 60,
        replyTimeoutMs: 400,
        informAttempts: 2,
        signTimeoutMs: 3_000,
        memberTimeoutMs: 20_000,
        pollWaitMs: 200,
        formLeadMs: 0,
        deadlineAt
      })
    }

    // Two pools that never meet (two rendezvous: the two devices are in different places), running at the same
    // time, so each device signs its own block before either block is recorded. Pool A's block commits first; pool
    // B's commit waits for it, then is refused for the registrant who already voted.
    let releaseGate!: () => void
    const firstCommitted = new Promise<void>(resolve => { releaseGate = resolve })
    const deadlineAt = Date.now() + 60_000
    const rvA = new PoolRendezvous()
    const rvB = new PoolRendezvous()
    const poolA = [deviceA, others[0]!, others[1]!, others[2]!].map(d => agentFor(d, rvA, deadlineAt, null, () => releaseGate()))
    const poolB = [deviceB, others[3]!, others[4]!, others[5]!].map(d => agentFor(d, rvB, deadlineAt, firstCommitted, () => {}))
    let outcomes: PoolOutcome[]
    try {
      outcomes = await Promise.all([...poolA, ...poolB].map(async a => await a.run(new AbortController().signal)))
    } finally {
      rvA.close()
      rvB.close()
    }
    const ctxLog = (): string => logs.join('\n')

    // pool A: one block of four with device A's vote; pool B: device B refused, the other three re-pool and commit
    const blocks: Array<{ Cid: string, EntryCount: number }> = []
    for await (const r of db.eval('select Cid, EntryCount from VoteBlock where ElectionId = :e', { e: electionId })) blocks.push(r as never)
    expect(blocks.map(b => Number(b.EntryCount)).sort(), ctxLog()).to.deep.equal([3, 4])
    const counted = await db.prepare('select BlockCid, DeviceKey from VoteBlockVoter where ElectionId = :e and BallotId = :b and RegistrantId = :r').get({ e: electionId, b: ballotId, r: twoDeviceVoter })
    expect(counted?.DeviceKey, 'the first device\'s vote is the one recorded').to.equal(deviceA.pubHex)
    const disputes: Array<Record<string, unknown>> = []
    for await (const r of db.eval('select RegistrantId, BlockCid, DeviceKey from VoteDispute where ElectionId = :e', { e: electionId })) disputes.push(r as never)
    expect(disputes, ctxLog()).to.have.length(1)
    expect(disputes[0]).to.deep.include({ RegistrantId: twoDeviceVoter, DeviceKey: deviceB.pubHex })
    expect(disputes[0]!.BlockCid).to.not.equal(counted!.BlockCid)
    // every device of the six other voters, and device A, ends committed; device B reports the recorded vote
    expect(outcomes!.every(o => o.status === 'committed'), JSON.stringify(outcomes!)).to.equal(true)

    // two of three keyholders release their shares once key release opens
    const at = releasingKeysAt(timeline)!
    for (const p of elec.participants.slice(0, 2)) {
      await new KeyReleaseEngine({ db }, { vault: p.vault, now: () => at }).releaseKeyShare(electionId, p.signer)
    }

    const results = await new ElectionResultsEngine(ctx, {
      keyRelease: new KeyReleaseEngine({ db }, { now: () => at }),
      loadBallots: async () => [template] as never
    }).getElectionResults(electionId)
    if (results.status !== 'tallied') throw new Error(`expected tallied results, got ${JSON.stringify(results)}`)
    expect(results.disputed).to.deep.equal([{ ballotId, registrantId: twoDeviceVoter }])
    expect(results.totals).to.deep.include({ blocks: 2, valid: 7, invalid: 0, excluded: 0, disputed: 1 })
    const b = results.ballots[0]!
    expect(b.disputed).to.equal(1)
    expect(b.valid).to.equal(7)
    // the disputed voter's FIRST recorded vote ('a', device A) counts; the second ('b', device B) does not
    const q1 = b.questions.find(q => q.code === 'q1')!
    expect(Object.fromEntries(q1.options.map(o => [o.code, o.count]))).to.deep.equal({ a: 1, b: 0, c: 6 })
  }

  it('records the second device\'s refused vote as a dispute, and the results report that voter as disputed with only the first vote counted', async () => {
    await twoDeviceElection(0)
  })

  it('records the dispute too when the second device sees the first vote recorded before its own block is refused', async () => {
    await twoDeviceElection(1_500)
  })
})
