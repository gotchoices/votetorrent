/**
 * timestamp.spec.ts: RFC 3161 tokens (src/timestamp). Tokens from an independent implementation
 * (OpenSSL 4.1 `openssl ts`, RSA and P-384, ESS v1 and v2) and from the development TSA, the
 * verifier's refusals, the response parser, and the block-time verdict the tally uses.
 */

import { expect } from 'chai'
import { readFileSync } from 'node:fs'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  buildTimeStampRequest, parseTimeStampResponse, verifyTimeStampToken, parseCertificate, type TimestampAnchor
} from '../src/timestamp/rfc3161.js'
import { createDevTimestampAuthority } from '../src/timestamp/dev-tsa.js'
import { certificateBytes, derToText, readTimestampPolicy, timestampPolicyProblem } from '../src/timestamp/policy.js'
import { judgeBlockTime, voteBlockImprint } from '../src/timestamp/block-stamps.js'
import { requestTimestampToken, requestTimestampTokens, type FetchLike } from '../src/timestamp/client.js'
import { parseDer, readTime, generalizedTime } from '../src/timestamp/der.js'

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/timestamp/openssl-fixtures.json', import.meta.url), 'utf8')) as {
  data: string
  rsa: { ca: string, tsa: string, token: string, tokenEssV1: string }
  ec: { ca: string, tsa: string, token: string }
}

const b64 = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'base64'))
const anchor = (pem: string): TimestampAnchor => ({ certificate: parseCertificate(certificateBytes(pem)!) })
const dataImprint = sha256(new TextEncoder().encode(fixtures.data))
const OPENSSL_GENTIME = Date.UTC(2026, 11, 15, 11, 29, 16)

describe('timestamp: RFC 3161 tokens', () => {
  describe('OpenSSL tokens', () => {
    it('verifies an RSA token against its CA, with the stated accuracy', () => {
      const v = verifyTimeStampToken(b64(fixtures.rsa.token), { imprint: dataImprint, anchors: [anchor(fixtures.rsa.ca)] })
      expect(v).to.include({ ok: true, anchorIndex: 0 })
      if (!v.ok) return
      expect(v.genTime).to.be.within(OPENSSL_GENTIME, OPENSSL_GENTIME + 999)
      expect(v.accuracyMs).to.equal(1500)
    })

    it('verifies a P-384 token against its CA', () => {
      const v = verifyTimeStampToken(b64(fixtures.ec.token), { imprint: dataImprint, anchors: [anchor(fixtures.ec.ca)] })
      expect(v.ok, JSON.stringify(v)).to.equal(true)
    })

    it('verifies a token whose ESS binding is v1 (SHA-1)', () => {
      const v = verifyTimeStampToken(b64(fixtures.rsa.tokenEssV1), { imprint: dataImprint, anchors: [anchor(fixtures.rsa.ca)] })
      expect(v.ok, JSON.stringify(v)).to.equal(true)
    })

    it('verifies against the pinned signer certificate itself', () => {
      const v = verifyTimeStampToken(b64(fixtures.rsa.token), { imprint: dataImprint, anchors: [anchor(fixtures.ec.ca), anchor(fixtures.rsa.tsa)] })
      expect(v).to.include({ ok: true, anchorIndex: 1 })
    })

    it('refuses a token from a CA the network does not pin', () => {
      const v = verifyTimeStampToken(b64(fixtures.rsa.token), { imprint: dataImprint, anchors: [anchor(fixtures.ec.ca)] })
      expect(v).to.include({ ok: false, reason: 'untrusted-signer' })
    })

    it('refuses a token over another hash', () => {
      const v = verifyTimeStampToken(b64(fixtures.rsa.token), { imprint: sha256(new Uint8Array([1])), anchors: [anchor(fixtures.rsa.ca)] })
      expect(v).to.include({ ok: false, reason: 'imprint-mismatch' })
    })

    it('refuses a token whose TSTInfo was altered', () => {
      const token = b64(fixtures.ec.token)
      // the genTime digits sit inside the signed TSTInfo: change one second
      const text = Buffer.from(token).toString('latin1')
      const at = text.indexOf('20261215')
      expect(at).to.be.greaterThan(0)
      const altered = Uint8Array.from(token)
      altered[at + 13] = altered[at + 13] === 0x30 ? 0x31 : 0x30
      const v = verifyTimeStampToken(altered, { imprint: dataImprint, anchors: [anchor(fixtures.ec.ca)] })
      expect(v).to.include({ ok: false, reason: 'message-digest-mismatch' })
    })

    it('never throws on garbage', () => {
      for (const bytes of [new Uint8Array(0), Uint8Array.of(0x30, 0x80), Uint8Array.of(0x30, 0x05, 1, 2), b64(fixtures.rsa.token).subarray(0, 200)]) {
        const v = verifyTimeStampToken(bytes, { imprint: dataImprint, anchors: [anchor(fixtures.rsa.ca)] })
        expect(v.ok).to.equal(false)
      }
    })
  })

  describe('development TSA', () => {
    const imprint = sha256(new TextEncoder().encode('a block'))

    it('issues tokens the verifier accepts, with the nonce', () => {
      const tsa = createDevTimestampAuthority()
      const token = tsa.stamp(imprint, { nonce: 42n, genTime: Date.UTC(2026, 0, 2, 3, 4, 5, 670) })
      const v = verifyTimeStampToken(token, { imprint, anchors: [{ certificate: parseCertificate(tsa.anchor) }], nonce: 42n })
      expect(v).to.include({ ok: true, genTime: Date.UTC(2026, 0, 2, 3, 4, 5, 670) })
      expect(verifyTimeStampToken(token, { imprint, anchors: [{ certificate: parseCertificate(tsa.anchor) }], nonce: 43n }))
        .to.include({ ok: false, reason: 'nonce-mismatch' })
    })

    it('answers a request through respond(), and the parser takes the token out', () => {
      const tsa = createDevTimestampAuthority({ pinSigner: true })
      const resp = parseTimeStampResponse(tsa.respond(buildTimeStampRequest(imprint, 7n)))
      expect(resp.ok).to.equal(true)
      if (!resp.ok) return
      expect(verifyTimeStampToken(resp.token, { imprint, anchors: [{ certificate: parseCertificate(tsa.anchor) }], nonce: 7n }).ok).to.equal(true)
    })

    it('reports a refusal status', () => {
      const tsa = createDevTimestampAuthority()
      expect(parseTimeStampResponse(tsa.respond(Uint8Array.of(0x30, 0)))).to.include({ ok: false, reason: 'rejected' })
    })

    it('refuses a token whose genTime is outside the signer certificate', () => {
      const now = Date.UTC(2026, 5, 1)
      const tsa = createDevTimestampAuthority({ notBefore: now - 1000, notAfter: now + 1000 })
      const token = tsa.stamp(imprint, { genTime: now + 5000 })
      expect(verifyTimeStampToken(token, { imprint, anchors: [{ certificate: parseCertificate(tsa.anchor) }] }))
        .to.include({ ok: false, reason: 'certificate-expired' })
    })

    it('refuses a token signed by another TSA under a pinned name', () => {
      const real = createDevTimestampAuthority({ name: 'Same Name' })
      const fake = createDevTimestampAuthority({ name: 'Same Name' })
      const v = verifyTimeStampToken(fake.stamp(imprint), { imprint, anchors: [{ certificate: parseCertificate(real.anchor) }] })
      expect(v.ok).to.equal(false)
    })
  })

  describe('DER times', () => {
    it('round-trips GeneralizedTime with and without milliseconds', () => {
      for (const t of [Date.UTC(2026, 11, 15, 0, 0, 0), Date.UTC(2026, 11, 15, 23, 59, 59, 5), Date.UTC(2030, 1, 28, 12, 0, 0, 120)]) {
        expect(readTime(parseDer(generalizedTime(t)))).to.equal(t)
      }
    })
  })

  describe('network policy', () => {
    it('reads entries, keeps the proxy, and names unusable certificates', () => {
      const tsa = createDevTimestampAuthority()
      const policy = readTimestampPolicy(JSON.stringify([
        { url: 'https://tsa.example/a', certificate: derToText(tsa.anchor), proxy: 'https://relay.example/tsa/a' },
        { url: 'https://tsa.example/b' },
        { url: 'https://tsa.example/c', certificate: fixtures.rsa.ca }
      ]), 2)
      expect(policy.required).to.equal(2)
      expect(policy.authorities.map(a => [a.anchor !== null, a.proxy])).to.deep.equal([[true, 'https://relay.example/tsa/a'], [false, null], [true, null]])
      expect(timestampPolicyProblem(policy)).to.equal(null)
      expect(timestampPolicyProblem(readTimestampPolicy('[{"url":"https://x"}]', 1))).to.match(/1 timestamp authorities are required but 0/)
      expect(readTimestampPolicy('not json', 3)).to.deep.equal({ required: 3, authorities: [] })
      expect(readTimestampPolicy(null, null).required).to.equal(0)
    })
  })

  describe('block time', () => {
    const scope = { electionId: 'e1', electionRevision: 2, ballotId: 'b1', cid: 'bafkreiblock' }
    const imprint = voteBlockImprint(scope)
    const votingStarts = Date.UTC(2026, 11, 15, 8, 0)
    const votingCloses = Date.UTC(2026, 11, 15, 10, 0)
    const a = createDevTimestampAuthority({ name: 'A', accuracySeconds: 1 })
    const b = createDevTimestampAuthority({ name: 'B' })
    const policy = (required: number) => readTimestampPolicy([
      { url: 'https://a', certificate: derToText(a.anchor) },
      { url: 'https://b', certificate: derToText(b.anchor) }
    ], required)
    const tok = (tsa: typeof a, t: number): string => derToText(tsa.stamp(imprint, { genTime: t }))
    const judge = (required: number, tokens: string[]) => judgeBlockTime({ scope, tokens, policy: policy(required), votingStarts, votingCloses })

    it('is not required when the network requires no TSA', () => {
      expect(judge(0, [])).to.deep.equal({ status: 'not-required' })
    })

    it('needs k distinct authorities: two tokens from one TSA count once, junk counts never', () => {
      const t = votingStarts + 60000
      expect(judge(2, [tok(a, t), tok(a, t + 1), 'junk', derToText(b.stamp(sha256(new Uint8Array(1)), { genTime: t }))]))
        .to.deep.equal({ status: 'missing', valid: 1, required: 2 })
    })

    it('takes the k-th earliest time, accuracy included', () => {
      const v = judge(2, [tok(a, votingStarts + 1000), tok(b, votingStarts + 5000)])
      expect(v).to.deep.equal({ status: 'witnessed', witnessedAt: votingStarts + 5000, authorities: 2 })
      expect(judge(1, [tok(a, votingStarts + 1000), tok(b, votingStarts + 5000)])).to.deep.equal({ status: 'witnessed', witnessedAt: votingStarts + 2000, authorities: 2 })
    })

    it('refuses a block witnessed at or after the close (E4)', () => {
      expect(judge(1, [tok(b, votingCloses)])).to.deep.equal({ status: 'after-close', witnessedAt: votingCloses, closesAt: votingCloses })
      // A's accuracy (1 s) pushes a token 500 ms before the close past it
      expect(judge(1, [tok(a, votingCloses - 500)]).status).to.equal('after-close')
      // with k = 2, one early TSA is not enough: the second witness is late
      expect(judge(2, [tok(a, votingStarts + 1000), tok(b, votingCloses + 1)]).status).to.equal('after-close')
    })

    it('a late token never undoes an early one', () => {
      expect(judge(1, [tok(b, votingStarts + 1000), tok(b, votingCloses + 60000)]).status).to.equal('witnessed')
    })

    it('refuses a block shown to exist before voting opened', () => {
      expect(judge(1, [tok(b, votingStarts - 1)])).to.deep.equal({ status: 'before-voting', existedBy: votingStarts - 1, votingStarts })
    })

    it('binds the token to the block, ballot, election and revision', () => {
      const other = derToText(b.stamp(voteBlockImprint({ ...scope, electionRevision: 3 }), { genTime: votingStarts + 1000 }))
      expect(judge(1, [other]).status).to.equal('missing')
    })

    it('a remembered verdict is the same verdict: same token judged again, under another block, under another anchor set', () => {
      const t = tok(b, votingStarts + 1000)
      expect(judge(1, [t]).status).to.equal('witnessed')
      expect(judge(1, [t]).status, 'judged again from the memo').to.equal('witnessed')
      // the same token text under another block's imprint is still refused
      const elsewhere = judgeBlockTime({ scope: { ...scope, cid: 'bafkreiother' }, tokens: [t], policy: policy(1), votingStarts, votingCloses })
      expect(elsewhere.status).to.equal('missing')
      // and under a policy that trusts only A, B's remembered verdict does not carry over
      const onlyA = readTimestampPolicy([{ url: 'https://a', certificate: derToText(a.anchor) }], 1)
      expect(judgeBlockTime({ scope, tokens: [t], policy: onlyA, votingStarts, votingCloses }).status).to.equal('missing')
      // a token that fails once fails again
      const flipped = t.slice(0, -8) + (t.slice(-8, -7) === 'A' ? 'B' : 'A') + t.slice(-7)
      expect(judge(1, [flipped]).status).to.equal('missing')
      expect(judge(1, [flipped]).status).to.equal('missing')
    })
  })

  describe('client', () => {
    const imprint = sha256(new TextEncoder().encode('client'))
    const tsa = createDevTimestampAuthority()
    const policy = readTimestampPolicy([{ url: 'https://tsa.direct', certificate: derToText(tsa.anchor), proxy: 'https://proxy.example/tsa' }], 1)
    const calls: string[] = []
    const fetch: FetchLike = async (url, init) => {
      calls.push(url)
      const body = tsa.respond(init.body)
      return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer }
    }

    it('voter apps go through the proxy, servers go direct, and the token is verified', async () => {
      calls.length = 0
      const viaProxy = await requestTimestampToken(policy.authorities[0]!, imprint, { fetch, via: 'proxy' })
      const direct = await requestTimestampToken(policy.authorities[0]!, imprint, { fetch, via: 'direct' })
      expect(viaProxy.ok && direct.ok).to.equal(true)
      expect(calls).to.deep.equal(['https://proxy.example/tsa', 'https://tsa.direct'])
    })

    it('without a proxy a voter app does not call the TSA', async () => {
      calls.length = 0
      const noProxy = readTimestampPolicy([{ url: 'https://tsa.direct', certificate: derToText(tsa.anchor) }], 1)
      expect(await requestTimestampToken(noProxy.authorities[0]!, imprint, { fetch, via: 'proxy' })).to.include({ ok: false, reason: 'no-endpoint' })
      expect(calls).to.deep.equal([])
    })

    it('refuses a reply from a TSA other than the pinned one', async () => {
      const impostor = createDevTimestampAuthority()
      const bad: FetchLike = async (_url, init) => {
        const body = impostor.respond(init.body)
        return { ok: true, status: 200, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer }
      }
      expect(await requestTimestampToken(policy.authorities[0]!, imprint, { fetch: bad, via: 'direct' })).to.include({ ok: false, reason: 'invalid-token', code: 'invalid-token:untrusted-signer' })
    })

    it('names every failure by a closed code that carries no url or reply text', async () => {
      const a = policy.authorities[0]!
      const status: FetchLike = async () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) })
      const odd: FetchLike = async () => ({ ok: false, status: 9999, arrayBuffer: async () => new ArrayBuffer(0) })
      const down: FetchLike = async () => { throw new TypeError('Network request failed https://tsa.direct') }
      const garbage: FetchLike = async () => ({ ok: true, status: 200, arrayBuffer: async () => Uint8Array.of(1, 2, 3).buffer })
      const slow: FetchLike = async (_url, init) => await new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
      const codes = [
        await requestTimestampToken(a, imprint, { fetch: status, via: 'direct' }),
        await requestTimestampToken(a, imprint, { fetch: odd, via: 'direct' }),
        await requestTimestampToken(a, imprint, { fetch: down, via: 'direct' }),
        await requestTimestampToken(a, imprint, { fetch: garbage, via: 'direct' }),
        await requestTimestampToken(a, imprint, { fetch: slow, via: 'direct', timeoutMs: 5 })
      ].map(r => (r.ok ? 'ok' : r.code))
      expect(codes).to.deep.equal(['http-503', 'http-other', 'network', 'malformed-response', 'timeout'])
      const many = await requestTimestampTokens(policy, imprint, { fetch: status, via: 'direct' })
      expect(many.failures.map(f => ({ index: f.index, code: f.code }))).to.deep.equal([{ index: 0, code: 'http-503' }])
    })
  })
})
