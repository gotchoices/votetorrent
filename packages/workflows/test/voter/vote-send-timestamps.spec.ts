// vote-send-timestamps.spec.ts: the strand sending port's block timestamps. A fake Quereus `Database`
// records every statement in order and answers the Network read with a timestamp policy; the TSA is the
// development authority (vote-engine), reached through a fake fetch. Pins: on a network that requires
// timestamps the port asks the authority's PROXY (never its url), reads the policy before BEGIN, and stores
// the verified token after COMMIT; it asks nobody when no timestamps are required or no proxy is listed;
// a failed commit stores nothing; a failed proxy never fails the vote; and `onStamp` reports each landed
// block's stamping in counts and closed codes only.
import { expect } from 'chai'
import type { Database } from '@quereus/quereus'
import { createDevTimestampAuthority, derToText } from '@votetorrent/vote-engine'
import { createVoteSendingPort, type VoteStampReport } from '../../src/voter/reads.js'

const ELECTION = 'election-ts-1'
const TSA_URL = 'https://tsa.example/a'
const PROXY_URL = 'https://relay.example/tsa/a'

const tsa = createDevTimestampAuthority()

function policyRow (required: number, entry: Record<string, unknown>): Record<string, unknown> {
  return { TimestampAuthorities: JSON.stringify([{ url: TSA_URL, certificate: derToText(tsa.anchor), ...entry }]), NumberRequiredTSAs: required }
}

function fakeDb (network: Record<string, unknown>, opts: { failCommit?: boolean } = {}): { db: Database, log: string[], stored: Array<Record<string, unknown>> } {
  const log: string[] = []
  const stored: Array<Record<string, unknown>> = []
  const db = {
    eval: async function * (sql: string) {
      if (/from Network/.test(sql)) {
        log.push('read Network')
        yield network
      }
    },
    exec: async (sql: string, params?: Record<string, unknown>) => {
      const head = sql.trim().split(/\s+/).slice(0, 3).join(' ')
      log.push(head)
      if (head === 'COMMIT' && opts.failCommit === true) throw new Error('commit refused')
      if (/insert into VoteBlockTimestamp/.test(sql)) stored.push(params ?? {})
    },
  } as unknown as Database
  return { db, log, stored }
}

function devFetch (calls: string[], fail = false) {
  return async (url: string, init: { body: Uint8Array }) => {
    calls.push(url)
    if (fail) throw new Error('offline')
    const reply = tsa.respond(init.body).slice()
    return { ok: true, status: 200, arrayBuffer: async () => reply.buffer }
  }
}

const block = { blockId: 'block-1', cid: 'cid-1', ciphertext: '{}', payload: {}, randomness: {}, registrantIds: ['reg-1'], templateDigest: 'tpl' }
const ballot = { electionKey: { electionId: ELECTION, revision: 1, jointPublicKey: 'k' }, ballotId: 'ballot-1', templateDigest: 'tpl' }
const signatures = [{ registrantId: 'reg-1', deviceKey: 'dk', signature: 'sig' }]

async function commitWith (network: Record<string, unknown>, opts: { failCommit?: boolean, failFetch?: boolean, fetch?: unknown, throwingListener?: boolean } = {}) {
  const { db, log, stored } = fakeDb(network, opts)
  const calls: string[] = []
  const reports: VoteStampReport[] = []
  const port = createVoteSendingPort(db, {
    fetch: (opts.fetch ?? devFetch(calls, opts.failFetch)) as never,
    onStamp: (r) => {
      reports.push(r)
      if (opts.throwingListener === true) throw new Error('listener')
    }
  })
  const result = await port.commit(block as never, ballot as never, signatures as never, Date.now())
  return { result, log, stored, calls, reports }
}

describe('vote sending port: block timestamps', () => {
  it('T1 asks the proxy, reads the policy before BEGIN and stores the token after COMMIT', async () => {
    const { result, log, stored, calls } = await commitWith(policyRow(1, { proxy: PROXY_URL }))
    expect(result).to.deep.equal({ ok: true })
    expect(calls).to.deep.equal([PROXY_URL])
    expect(log.indexOf('read Network')).to.be.lessThan(log.indexOf('BEGIN'))
    expect(stored).to.have.length(1)
    expect(stored[0]).to.include({ e: ELECTION, c: 'cid-1' })
    expect(log.lastIndexOf('insert into VoteBlockTimestamp')).to.be.greaterThan(log.indexOf('COMMIT'))
  })

  it('T2 asks nobody when the network requires no timestamps', async () => {
    const { result, stored, calls } = await commitWith(policyRow(0, { proxy: PROXY_URL }))
    expect(result).to.deep.equal({ ok: true })
    expect(calls).to.deep.equal([])
    expect(stored).to.deep.equal([])
  })

  it('T3 never calls the TSA itself when the entry lists no proxy', async () => {
    const { result, stored, calls } = await commitWith(policyRow(1, {}))
    expect(result).to.deep.equal({ ok: true })
    expect(calls).to.deep.equal([])
    expect(stored).to.deep.equal([])
  })

  it('T4 stores nothing when the commit fails', async () => {
    const { result, stored } = await commitWith(policyRow(1, { proxy: PROXY_URL }), { failCommit: true })
    expect(result.ok).to.equal(false)
    expect(stored).to.deep.equal([])
  })

  it('T5 a proxy that fails does not fail the vote', async () => {
    const { result, stored, calls } = await commitWith(policyRow(1, { proxy: PROXY_URL }), { failFetch: true })
    expect(result).to.deep.equal({ ok: true })
    expect(calls).to.deep.equal([PROXY_URL])
    expect(stored).to.deep.equal([])
  })

  it('T6 onStamp reports each landed block in counts and closed codes, and nothing else', async () => {
    const ok = await commitWith(policyRow(1, { proxy: PROXY_URL }))
    expect(ok.reports).to.deep.equal([{ asked: 1, tokens: 1, stored: 1, failed: [] }])
    const down = await commitWith(policyRow(1, { proxy: PROXY_URL }), { failFetch: true })
    expect(down.reports).to.deep.equal([{ asked: 1, tokens: 0, stored: 0, failed: [{ index: 0, code: 'network' }] }])
    const refused = await commitWith(policyRow(1, { proxy: PROXY_URL }), { fetch: async () => ({ ok: false, status: 502, arrayBuffer: async () => new ArrayBuffer(0) }) })
    expect(refused.reports).to.deep.equal([{ asked: 1, tokens: 0, stored: 0, failed: [{ index: 0, code: 'http-502' }] }])
    expect(JSON.stringify([ok.reports, down.reports, refused.reports])).not.to.match(/example|cid-1/)
    expect((await commitWith(policyRow(1, {}))).reports).to.deep.equal([{ asked: 0, tokens: 0, stored: 0, failed: [] }])
    expect((await commitWith(policyRow(0, { proxy: PROXY_URL }))).reports).to.deep.equal([])
    expect((await commitWith(policyRow(1, { proxy: PROXY_URL }), { failCommit: true })).reports).to.deep.equal([])
  })

  it('T7 a listener that throws does not fail the vote', async () => {
    const { result, stored } = await commitWith(policyRow(1, { proxy: PROXY_URL }), { throwingListener: true })
    expect(result).to.deep.equal({ ok: true })
    expect(stored).to.have.length(1)
  })
})
