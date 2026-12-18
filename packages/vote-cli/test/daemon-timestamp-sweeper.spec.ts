// daemon-timestamp-sweeper.spec.ts: the officer daemon's block-timestamp sweeper over a fake strand
// database (statements routed by pattern) and the development TSA (vote-engine) behind a fake fetch.
// Pins: it stamps every block of an election whose voting is open, calling the TSA's url directly; it
// leaves closed elections and networks that require no timestamps alone; the policy is read at most once a
// minute per network; a network that is not open here is skipped; a failure is recorded, never thrown; and
// stop() ends the loop.
import { expect } from 'chai'
import type { Database } from '@quereus/quereus'
import { createDevTimestampAuthority, derToText } from '@votetorrent/vote-engine'
import { startTimestampSweeper, sweepTimestampsOnce, type PolicyCache, type TimestampSweeperDeps } from '../src/daemon/timestamp-sweeper.js'

const NET = 'n'.repeat(16)
const TSA_URL = 'https://tsa.example/a'
const HOUR = 3_600_000
const tsa = createDevTimestampAuthority()

interface Strand {
  required: number
  timeline: { votingStarts: number, accruingVotes: number }
  blocks: string[]
}

function fakeStrand (s: Strand): { db: Database, reads: string[], inserted: Array<Record<string, unknown>> } {
  const reads: string[] = []
  const inserted: Array<Record<string, unknown>> = []
  const tokens: Array<{ BlockCid: string, Token: string }> = []
  const db = {
    eval: async function * (sql: string) {
      if (/from Network/.test(sql)) {
        reads.push('Network')
        yield { TimestampAuthorities: JSON.stringify([{ url: TSA_URL, certificate: derToText(tsa.anchor) }]), NumberRequiredTSAs: s.required }
      } else if (/from ElectionRevision/.test(sql)) {
        reads.push('ElectionRevision')
        yield { ElectionId: 'e1', Revision: 1, Timeline: JSON.stringify(s.timeline) }
      } else if (/from VoteBlockTimestamp/.test(sql)) {
        for (const t of tokens) yield t
      } else if (/from VoteBlock/.test(sql)) {
        for (const cid of s.blocks) yield { Cid: cid, BallotId: 'b1' }
      }
    },
    exec: async (sql: string, params: Record<string, unknown>) => {
      if (!/insert into VoteBlockTimestamp/.test(sql)) throw new Error('unexpected write')
      inserted.push(params)
      tokens.push({ BlockCid: String(params.c), Token: String(params.t) })
    },
  } as unknown as Database
  return { db, reads, inserted }
}

function deps (db: Database | null, now: number, over: Partial<TimestampSweeperDeps> = {}) {
  const calls: string[] = []
  const records: string[] = []
  const d: TimestampSweeperDeps = {
    networkHashes: async () => [NET],
    dbOf: () => db,
    fetch: (async (url: string, init: { body: Uint8Array }) => {
      calls.push(url)
      const reply = tsa.respond(init.body).slice()
      return { ok: true, status: 200, arrayBuffer: async () => reply.buffer }
    }) as never,
    now: () => now,
    record: (where) => { records.push(where) },
    ...over
  }
  return { d, calls, records }
}

describe('daemon timestamp sweeper', () => {
  const now = Date.now()
  const open = { votingStarts: now - HOUR, accruingVotes: now + HOUR }

  it('W1 stamps every block of an open election, calling the TSA url directly, and only once', async () => {
    const s = fakeStrand({ required: 1, timeline: open, blocks: ['cid-1', 'cid-2'] })
    const { d, calls } = deps(s.db, now)
    const cache: PolicyCache = new Map()
    expect(await sweepTimestampsOnce(d, cache)).to.deep.equal({ networks: 1, elections: 1, blocks: 2, tokens: 2, failures: 0 })
    expect(calls).to.deep.equal([TSA_URL, TSA_URL])
    expect(s.inserted.map(r => r.c)).to.deep.equal(['cid-1', 'cid-2'])
    // the stored tokens verify, so the next pass asks for nothing
    expect(await sweepTimestampsOnce(d, cache)).to.deep.equal({ networks: 1, elections: 1, blocks: 0, tokens: 0, failures: 0 })
    expect(calls).to.have.length(2)
  })

  it('W2 leaves a closed election alone', async () => {
    const s = fakeStrand({ required: 1, timeline: { votingStarts: now - 2 * HOUR, accruingVotes: now - HOUR }, blocks: ['cid-1'] })
    const { d, calls } = deps(s.db, now)
    expect(await sweepTimestampsOnce(d)).to.deep.equal({ networks: 1, elections: 0, blocks: 0, tokens: 0, failures: 0 })
    expect(calls).to.deep.equal([])
  })

  it('W3 a network that requires no timestamps costs one policy read a minute and nothing else', async () => {
    const s = fakeStrand({ required: 0, timeline: open, blocks: ['cid-1'] })
    const cache: PolicyCache = new Map()
    const first = deps(s.db, now)
    await sweepTimestampsOnce(first.d, cache)
    await sweepTimestampsOnce(deps(s.db, now + 30_000).d, cache)
    expect(s.reads).to.deep.equal(['Network'])
    await sweepTimestampsOnce(deps(s.db, now + 60_000).d, cache)
    expect(s.reads).to.deep.equal(['Network', 'Network'])
    expect(first.calls).to.deep.equal([])
    expect(s.inserted).to.deep.equal([])
  })

  it('W4 skips a network that is not open here, and records a failure instead of throwing', async () => {
    const skipped = deps(null, now)
    expect(await sweepTimestampsOnce(skipped.d)).to.deep.equal({ networks: 0, elections: 0, blocks: 0, tokens: 0, failures: 0 })
    const broken = deps(null, now, { networkHashes: async () => { throw new Error('storage') } })
    await sweepTimestampsOnce(broken.d)
    expect(broken.records).to.deep.equal(['timestamp-sweep.networks'])
    const bad = { eval: async function * () { throw new Error('strand read failed') } } as unknown as Database
    const failing = deps(bad, now)
    await sweepTimestampsOnce(failing.d)
    expect(failing.records).to.deep.equal(['timestamp-sweep.network'])
  })

  it('W5 runs on its interval and stops', async () => {
    const s = fakeStrand({ required: 1, timeline: open, blocks: ['cid-1'] })
    const ticks: number[] = []
    const sweeper = startTimestampSweeper(deps(s.db, now).d, { intervalMs: 5, onTick: r => ticks.push(r.tokens) })
    await new Promise(r => setTimeout(r, 60))
    await sweeper.stop()
    const seen = ticks.length
    expect(seen).to.be.greaterThan(1)
    expect(ticks[0]).to.equal(1)
    await new Promise(r => setTimeout(r, 30))
    expect(ticks.length).to.equal(seen)
  })
})
