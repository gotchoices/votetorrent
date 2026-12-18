// timestamp-sweeper.spec.ts: the block-timestamp sweeper (src/timestamp/sweeper.ts) over a fake strand
// database (statements routed by pattern) and the development TSA behind a fake fetch. The vote-cli
// officer daemon and the Authority app both run this one copy.
// Pins: it stamps every block of an election whose voting is open, calling the TSA's url directly; it
// leaves closed elections and networks that require no timestamps alone; the policy is read at most once a
// minute per network; a network that is not open here is skipped; a failure is recorded, never thrown;
// stop() ends the loop; and the loop runs where timer ids are plain numbers with no unref (React Native).
import { expect } from 'chai'
import type { Database } from '@quereus/quereus'
import { createDevTimestampAuthority } from '../src/timestamp/dev-tsa.js'
import { derToText } from '../src/timestamp/policy.js'
import { startTimestampSweeper, sweepTimestampsOnce, TimestampRequestError, type TimestampPolicyCache as PolicyCache, type TimestampSweeperDeps } from '../src/timestamp/sweeper.js'
import { readFileSync } from 'node:fs'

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
  const errors: unknown[] = []
  const d: TimestampSweeperDeps = {
    networkHashes: async () => [NET],
    dbOf: () => db,
    fetch: (async (url: string, init: { body: Uint8Array }) => {
      calls.push(url)
      const reply = tsa.respond(init.body).slice()
      return { ok: true, status: 200, arrayBuffer: async () => reply.buffer }
    }) as never,
    now: () => now,
    record: (where, err) => {
      records.push(where)
      errors.push(err)
    },
    ...over
  }
  return { d, calls, records, errors }
}

describe('timestamp sweeper', () => {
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

  it('W6 runs and stops where a timer id is a number with no unref (React Native)', async () => {
    const realSet = globalThis.setTimeout
    const ids: unknown[] = []
    // Node's clearTimeout accepts the numeric id of its own timers, so only the returned shape changes.
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const id = Number(realSet(fn, ms))
      ids.push(id)
      return id
    }) as unknown as typeof setTimeout
    const ticks: number[] = []
    try {
      const s = fakeStrand({ required: 1, timeline: open, blocks: ['cid-1'] })
      const sweeper = startTimestampSweeper(deps(s.db, now).d, { intervalMs: 5, onTick: r => ticks.push(r.tokens) })
      await new Promise(r => realSet(r, 60))
      await sweeper.stop()
    } finally {
      globalThis.setTimeout = realSet
    }
    expect(ids.length).to.be.greaterThan(1)
    expect(ids.every(id => typeof id === 'number')).to.equal(true)
    expect(ticks.length).to.be.greaterThan(1)
    expect(ticks[0]).to.equal(1)
    const seen = ticks.length
    await new Promise(r => setTimeout(r, 30))
    expect(ticks.length).to.equal(seen)
  })

  it('W7 the React Native entry re-exports the sweeper by name', () => {
    const rn = readFileSync(new URL('../src/rn-entry.ts', import.meta.url), 'utf8')
    expect(rn).to.match(/export \{ sweepTimestampsOnce, startTimestampSweeper,[^}]*\} from '\.\/timestamp\/index\.js'/)
    expect(rn).to.match(/export type \{ TimestampSweeperDeps, TimestampSweepReport, TimestampPolicyCache, TimestampSweeper \} from '\.\/timestamp\/index\.js'/)
    expect(rn).to.match(/export \{ sweepTimestampsOnce, startTimestampSweeper, TimestampRequestError,/)
  })

  const refusing = (status: number) => (async () => ({ ok: false, status, arrayBuffer: async () => new ArrayBuffer(0) })) as never

  it('W8 records each failed TSA request by authority index and closed code, with no url or cid', async () => {
    const s = fakeStrand({ required: 1, timeline: open, blocks: ['cid-secret-1', 'cid-secret-2'] })
    const x = deps(s.db, now, { fetch: refusing(503) })
    expect(await sweepTimestampsOnce(x.d)).to.deep.equal({ networks: 1, elections: 1, blocks: 0, tokens: 0, failures: 2 })
    expect(x.records).to.deep.equal(['timestamp-sweep.tsa.0', 'timestamp-sweep.tsa.0'])
    const e = x.errors[0] as TimestampRequestError
    expect(e).to.be.instanceOf(TimestampRequestError)
    expect(e).to.include({ name: 'TimestampRequestError', code: 'http-503', authorityIndex: 0 })
    const text = x.errors.map(err => { const r = err as Error; return `${r.name} ${r.message}` }).join(' ')
    expect(text).not.to.contain(TSA_URL)
    expect(text).not.to.contain('cid-secret')
  })

  it('W9 the running sweeper records a repeating failure once, and again after a tick without it', async () => {
    const s = fakeStrand({ required: 1, timeline: open, blocks: ['cid-1', 'cid-2'] })
    let status = 503
    const x = deps(s.db, now, { fetch: (async () => ({ ok: false, status, arrayBuffer: async () => new ArrayBuffer(0) })) as never })
    const ticks: number[] = []
    const sweeper = startTimestampSweeper(x.d, { intervalMs: 5, onTick: r => ticks.push(r.failures) })
    const waitTicks = async (n: number): Promise<void> => {
      const target = ticks.length + n
      while (ticks.length < target) await new Promise(r => setTimeout(r, 2))
    }
    try {
      await waitTicks(3)
      expect(x.records).to.deep.equal(['timestamp-sweep.tsa.0'])
      status = 502
      await waitTicks(2)
      expect(x.errors.map(e => (e as TimestampRequestError).code)).to.deep.equal(['http-503', 'http-502'])
      status = 503
      await waitTicks(2)
      expect(x.errors.map(e => (e as TimestampRequestError).code)).to.deep.equal(['http-503', 'http-502', 'http-503'])
    } finally {
      await sweeper.stop()
    }
  })
})
