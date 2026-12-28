/**
 * pool-backup-save.spec.ts: a group whose former cannot write its block (2026-12-24). Every member holds the
 * signed block and one of them writes it instead. Also: a slow "already recorded?" read does not hold pooling.
 */

import { expect } from 'chai'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/curves/utils.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { encryptVoteEntry } from '../src/key-release/index.js'
import {
  PoolAgent,
  PoolRendezvous,
  createInMemoryRendezvousClient,
  openPoolEnvelope,
  poolIdentityFromRawKey,
  sealPoolEnvelope,
  type ConsentSignature,
  type FormedPoolBlock,
  type PoolAgentOptions,
  type PoolBallot,
  type PoolIdentity,
  type PoolOutcome,
  type RendezvousRequest
} from '../src/pool/index.js'
import type { PoolCommitResult } from '../src/pool/pool-block.js'
import { makeP256TestKey, signDigestP256 } from './fixtures/p256-signer.js'

const ballot: PoolBallot = {
  electionKey: { electionId: 'election-backup', revision: 1, jointPublicKey: bytesToHex(secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), true)) },
  ballotId: 'ballot-1',
  templateDigest: 'template-1'
}

const wait = async (ms: number): Promise<void> => { await new Promise(resolve => setTimeout(resolve, ms)) }

interface Strand {
  /** cid -> the registrants recorded in it */
  blocks: Map<string, string[]>
  writes: Array<{ i: number, cid: string, at: number, signatures: ConsentSignature[] }>
}

interface RunOptions {
  voters?: number
  /** replaces agent `i`'s write; `land` performs the real one */
  commit?: (i: number, nth: number, land: () => PoolCommitResult) => Promise<PoolCommitResult>
  find?: (i: number, read: () => string | null) => Promise<string | null>
  /** rewrites (or drops, with null) a pool message on its way out */
  tamper?: (body: any) => any
  onStatus?: (i: number, phase: string, stop: () => void) => void
  extra?: Partial<PoolAgentOptions>
  deadlineMs?: number
}

async function run (o: RunOptions): Promise<{ outcomes: PoolOutcome[], strand: Strand, prompts: number, logs: Array<{ i: number, event: string }>, former: () => number }> {
  const strand: Strand = { blocks: new Map(), writes: [] }
  const rendezvous = new PoolRendezvous()
  const logs: Array<{ i: number, event: string }> = []
  let prompts = 0
  let nth = 0
  const people = Array.from({ length: o.voters ?? 3 }, (_, i) => {
    const identity: PoolIdentity = poolIdentityFromRawKey(ed25519.utils.randomSecretKey())
    const { privBytes, pubHex } = makeP256TestKey()
    const registrantId = `registrant-${i}`
    return { identity, privBytes, registrantId, contribution: {
      member: identity.peerId,
      voteCiphertext: encryptVoteEntry(ballot.electionKey, ballot.ballotId, JSON.stringify({ v: 1, i })),
      voterEntry: {
        v: 1 as const, electionId: ballot.electionKey.electionId, electionRevision: 1, registrantId, privateCid: `p-${i}`, publicCid: null,
        deviceKey: pubHex, attestationCid: null, ballots: [{ ballotId: ballot.ballotId, templateDigest: ballot.templateDigest }], signature: 'ab'.repeat(32)
      }
    } }
  })
  const land = (block: FormedPoolBlock): PoolCommitResult => {
    if (strand.blocks.has(block.cid)) return { ok: false, reason: 'key is already taken', duplicateRegistrants: [] }
    const taken = [...strand.blocks.values()].flat()
    const dup = block.registrantIds.filter(r => taken.includes(r))
    if (dup.length > 0) return { ok: false, reason: 'a voter already voted', duplicateRegistrants: dup }
    strand.blocks.set(block.cid, [...block.registrantIds])
    return { ok: true }
  }
  const outcomes = await Promise.all(people.map(async (p, i) => {
    const stop = new AbortController()
    const inner = createInMemoryRendezvousClient(rendezvous, `transport-${i}`)
    const client = {
      call: async (request: RendezvousRequest, extra?: number) => {
        if (request.t === 'send' && o.tamper !== undefined) {
          const to = people.find(x => x.identity.peerId === (request.envelope as any).to)!
          const body = o.tamper(openPoolEnvelope<any>(to.identity, request.envelope).body)
          if (body === null) return { t: 'ok' } as any
          return await inner.call({ ...request, envelope: sealPoolEnvelope(p.identity, to.identity.peerId, body) }, extra)
        }
        return await inner.call(request, extra)
      }
    }
    const read = (): string | null => [...strand.blocks].find(([, ids]) => ids.includes(p.registrantId))?.[0] ?? null
    return await new PoolAgent({
      identity: p.identity,
      rendezvous: client,
      ballot,
      contribution: p.contribution,
      signConsent: async (digest) => { prompts++; return signDigestP256(digest, p.privBytes) },
      commit: async (block, signatures) => {
        strand.writes.push({ i, cid: block.cid, at: Date.now(), signatures })
        return await (o.commit?.(i, nth++, () => land(block)) ?? land(block))
      },
      findRecordedVote: async () => await (o.find?.(i, read) ?? read()),
      log: (event) => { logs.push({ i, event }) },
      ladder: false,
      quietMs: 300,
      presentIntervalMs: 50,
      replyTimeoutMs: 400,
      informAttempts: 2,
      signTimeoutMs: 1_500,
      memberTimeoutMs: 3_000,
      pollWaitMs: 100,
      formLeadMs: 0,
      backupAfterMs: 500,
      backupStepMs: 500,
      deadlineAt: Date.now() + (o.deadlineMs ?? 12_000),
      onStatus: (s) => o.onStatus?.(i, s.phase, () => { stop.abort() }),
      ...o.extra
    }).run(stop.signal)
  }))
  rendezvous.close()
  return { outcomes, strand, prompts, logs, former: () => strand.writes[0]!.i }
}

const cids = (outcomes: PoolOutcome[]): string[] => outcomes.map(o => o.status === 'committed' ? o.cid : `stopped:${o.reason}`)

describe('pool: a member saves the signed block when the former cannot (backup save)', function () {
  this.timeout(30_000)

  it('B1 the former writes in time: no member writes, one block, one prompt each', async () => {
    const r = await run({ voters: 5 })
    expect(r.strand.writes).to.have.length(1)
    expect(r.strand.blocks.size).to.equal(1)
    expect(new Set(cids(r.outcomes))).to.deep.equal(new Set(r.strand.blocks.keys()))
    expect(r.prompts).to.equal(5)
  })

  it('B2 the former\'s write hangs, then fails: the first member writes the same block and all five are sent', async () => {
    const r = await run({ voters: 5, commit: async (_i, nth, land) => {
      if (nth > 0) return land()
      await wait(3_000)
      return { ok: false, reason: 'the network went away' }
    } })
    expect(r.strand.blocks.size).to.equal(1)
    expect(new Set(cids(r.outcomes))).to.deep.equal(new Set(r.strand.blocks.keys()))
    expect(r.strand.writes).to.have.length(2)
    expect(r.strand.writes[1]!.cid).to.equal(r.strand.writes[0]!.cid)
    expect(r.strand.writes[1]!.signatures).to.deep.equal(r.strand.writes[0]!.signatures)
    expect(r.strand.writes[1]!.at - r.strand.writes[0]!.at).to.be.within(400, 1_500)
    expect(r.prompts, 'nobody is asked twice').to.equal(5)
  })

  it('B3 the former\'s write fails at once: a member writes without waiting for the backup delay', async () => {
    const r = await run({ extra: { backupAfterMs: 8_000 }, commit: async (_i, nth, land) => nth > 0 ? land() : { ok: false, reason: 'disk full' } })
    expect(new Set(cids(r.outcomes))).to.deep.equal(new Set(r.strand.blocks.keys()))
    expect(r.strand.writes[1]!.at - r.strand.writes[0]!.at).to.be.lessThan(1_000)
    expect(r.prompts).to.equal(3)
  })

  it('B4 the former and the first member both fail: the second member writes', async () => {
    const r = await run({ commit: async (_i, nth, land) => nth > 1 ? land() : { ok: false, reason: 'no route' } })
    expect(r.strand.blocks.size).to.equal(1)
    expect(new Set(cids(r.outcomes))).to.deep.equal(new Set(r.strand.blocks.keys()))
    expect(new Set(r.strand.writes.map(w => w.i)).size).to.equal(3)
  })

  it('B5 the former stops while its write hangs: the others are still sent', async () => {
    let stopFormer: () => void = () => {}
    const stops = new Map<number, () => void>()
    const r = await run({
      onStatus: (i, _phase, stop) => { stops.set(i, stop) },
      commit: async (i, nth, land) => {
        if (nth > 0) return land()
        stopFormer = stops.get(i)!
        stopFormer()
        await wait(2_500)
        return { ok: false, reason: 'gone' }
      }
    })
    const cid = [...r.strand.blocks.keys()][0]
    expect(r.strand.blocks.size).to.equal(1)
    cids(r.outcomes).forEach((c, i) => { if (i !== r.former()) expect(c).to.equal(cid) })
  })

  it('B6 the former\'s write lands but reports an error: it reads the strand and ends sent, with no second block', async () => {
    const r = await run({ commit: async (_i, _n, land) => { land(); return { ok: false, reason: 'timed out after the write' } } })
    expect(r.strand.blocks.size).to.equal(1)
    expect(r.strand.writes).to.have.length(1)
    expect(new Set(cids(r.outcomes))).to.deep.equal(new Set(r.strand.blocks.keys()))
  })

  it('B7 a block nobody can write: the group gives up after the turns and pools again', async () => {
    const r = await run({ commit: async (_i, nth, land) => nth > 2 ? land() : { ok: false, reason: 'refused by the schema' } })
    expect(new Set(r.strand.writes.slice(0, 3).map(w => w.cid)).size, 'three tries at one block').to.equal(1)
    expect(r.strand.blocks.size).to.equal(1)
    expect(r.strand.writes[3]!.cid, 'then a new block').to.not.equal(r.strand.writes[0]!.cid)
    expect(new Set(cids(r.outcomes))).to.deep.equal(new Set(r.strand.blocks.keys()))
  })

  it('B8 a signature set that is short, forged or for another block is refused, and that member never writes', async () => {
    const forge: Array<(m: any) => any> = [
      m => ({ ...m, signatures: m.signatures.slice(1) }),
      m => ({ ...m, signatures: m.signatures.map((s: any, i: number) => i === 0 ? { ...s, signature: 'aa'.repeat(64) } : s) }),
      m => ({ ...m, signatures: [m.signatures[0], m.signatures[0], m.signatures[2]] }),
      m => ({ ...m, cid: 'another-cid' }),
      m => ({ ...m, rank: -1 }),
      m => ({ ...m, signatures: null })
    ]
    await Promise.all(forge.map(async (f, k) => {
      const r = await run({ tamper: b => b.t === 'signed' ? f(b) : b, commit: async (_i, nth, land) => {
        if (nth > 0) return land()
        await wait(1_800)
        return land()
      } })
      expect(r.strand.writes, `case ${k}`).to.have.length(1)
      expect(new Set(cids(r.outcomes)), `case ${k}`).to.deep.equal(new Set(r.strand.blocks.keys()))
    }))
  })

  it('B9 members on an older app (no `signed` message) behave as before: a failed write sends the group back to pooling', async () => {
    const r = await run({ tamper: b => b.t === 'signed' ? null : b, commit: async (_i, nth, land) => nth > 0 ? land() : { ok: false, reason: 'no route' } })
    expect(r.strand.blocks.size).to.equal(1)
    expect(new Set(cids(r.outcomes))).to.deep.equal(new Set(r.strand.blocks.keys()))
  })

  it('B10 a start-up read that never answers does not hold pooling', async () => {
    const reads = new Map<number, number>()
    const at = Date.now()
    const r = await run({ find: async (i, read) => {
      const n = (reads.get(i) ?? 0) + 1
      reads.set(i, n)
      if (n === 1) { await wait(5_000); return null }
      return read()
    } })
    expect(new Set(cids(r.outcomes))).to.deep.equal(new Set(r.strand.blocks.keys()))
    expect(r.strand.writes[0]!.at - at).to.be.lessThan(3_000)
  })

  it('B11 a late start-up read that finds the vote ends the send with that cid', async () => {
    const r = await run({ voters: 1, find: async () => { await wait(400); return 'earlier-cid' } })
    expect(cids(r.outcomes)).to.deep.equal(['earlier-cid'])
    expect(r.strand.writes).to.have.length(0)
  })
})
