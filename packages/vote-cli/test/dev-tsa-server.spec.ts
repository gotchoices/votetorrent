// dev-tsa-server.spec.ts: `vt tsa serve` and the `--tsa-file` entries it writes.
// Pins: the keys survive a restart (same pinned certificate, 0600 state file); a token from /tsa (direct, as
// authority servers ask) and from /proxy (as voter apps ask) verifies against the written entry's
// certificate; the proxy forwards to an upstream TSA when one is set; wrong methods, paths and content types
// are refused; the entry file parses as --tsa-file input and satisfies a k = 1 policy while a url-only entry
// does not; the command prints its ready line, stops on its hook, and refuses bad flags as usage.
import { expect } from 'chai'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readTimestampPolicy, requestTimestampToken, voteBlockImprint, type FetchLike } from '@votetorrent/vote-engine'
import { revisionTimestampAuthorities, unverifiableTimestampPolicy } from '@votetorrent/workflows/authority'
import { EXIT } from '../src/cli/exit-codes.js'
import { runTsaCommand } from '../src/tsa/command.js'
import { DEV_TSA_STATE_FILE, loadOrCreateDevTsa, startDevTsaServer, writeDevTsaEntryFile, type DevTsaServer } from '../src/tsa/dev-tsa-server.js'
import { parseTsaEntries } from '../src/verbs/officer/network-revision-verbs.js'

const fetchImpl = globalThis.fetch.bind(globalThis) as unknown as FetchLike
const imprint = voteBlockImprint({ cid: 'bafy-block', electionId: 'e1', electionRevision: 0, ballotId: 'b1' })

describe('vt tsa serve: the development timestamp authority over HTTP', function () {
  this.timeout(15_000)
  const dirs: string[] = []
  const servers: DevTsaServer[] = []
  const tmp = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'vt-dev-tsa-'))
    dirs.push(d)
    return d
  }
  after(async () => {
    for (const s of servers) await s.close()
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })

  it('D1: the keys persist, so a restart pins the same certificate', () => {
    const dir = tmp()
    const first = loadOrCreateDevTsa(dir)
    const second = loadOrCreateDevTsa(dir)
    expect(first.created).to.equal(true)
    expect(second.created).to.equal(false)
    expect(Buffer.from(second.tsa.anchor).equals(Buffer.from(first.tsa.anchor))).to.equal(true)
    expect(statSync(join(dir, DEV_TSA_STATE_FILE)).mode & 0o777).to.equal(0o600)
  })

  it('D2: /tsa (direct) and /proxy (voter) both return tokens that verify against the entry certificate', async () => {
    const { tsa } = loadOrCreateDevTsa(tmp())
    const server = await startDevTsaServer({ tsa, port: 0 })
    servers.push(server)
    const policy = readTimestampPolicy([server.entry], 1)
    const authority = policy.authorities[0]!
    expect(authority.anchor).to.not.equal(null)
    const direct = await requestTimestampToken(authority, imprint, { fetch: fetchImpl, via: 'direct' })
    const viaProxy = await requestTimestampToken(authority, imprint, { fetch: fetchImpl, via: 'proxy' })
    expect(direct.ok, JSON.stringify(direct)).to.equal(true)
    expect(viaProxy.ok, JSON.stringify(viaProxy)).to.equal(true)
    expect(server.counts).to.deep.equal({ tsa: 1, proxy: 1, refused: 0 })
  })

  it('D2b: refuseProxy answers the proxy 503 and keeps the direct route; every request line names its caller', async () => {
    const { tsa } = loadOrCreateDevTsa(tmp())
    const lines: string[] = []
    const server = await startDevTsaServer({ tsa, port: 0, refuseProxy: true, log: (l) => lines.push(l) })
    servers.push(server)
    const authority = readTimestampPolicy([server.entry], 1).authorities[0]!
    const viaProxy = await requestTimestampToken(authority, imprint, { fetch: fetchImpl, via: 'proxy' })
    const direct = await requestTimestampToken(authority, imprint, { fetch: fetchImpl, via: 'direct' })
    expect(viaProxy.ok).to.equal(false)
    expect(direct.ok, JSON.stringify(direct)).to.equal(true)
    expect(server.counts).to.deep.equal({ tsa: 1, proxy: 0, refused: 1 })
    expect(lines).to.have.length(2)
    expect(lines[0]).to.match(/^VT-TSA proxy status=503 refuse-proxy from=127\.0\.0\.1$/)
    expect(lines[1]).to.match(/^VT-TSA tsa ok from=127\.0\.0\.1 bytes=\d+ ms=\d+$/)
  })

  it('D3: with --upstream the proxy forwards to that TSA, whose certificate then vouches for the token', async () => {
    const upstream = await startDevTsaServer({ tsa: loadOrCreateDevTsa(tmp()).tsa, port: 0 })
    servers.push(upstream)
    const proxy = await startDevTsaServer({ tsa: loadOrCreateDevTsa(tmp()).tsa, port: 0, upstream: upstream.entry.url })
    servers.push(proxy)
    // the network lists the upstream TSA with this proxy for voter apps
    const authority = readTimestampPolicy([{ url: upstream.entry.url, certificate: upstream.entry.certificate, proxy: proxy.entry.proxy }], 1).authorities[0]!
    const r = await requestTimestampToken(authority, imprint, { fetch: fetchImpl, via: 'proxy' })
    expect(r.ok, JSON.stringify(r)).to.equal(true)
    expect(upstream.counts.tsa).to.equal(1)
    expect(proxy.counts.proxy).to.equal(1)
    // the proxy's own certificate does not vouch for the upstream's token
    const wrong = readTimestampPolicy([{ url: upstream.entry.url, certificate: proxy.entry.certificate, proxy: proxy.entry.proxy }], 1).authorities[0]!
    const refused = await requestTimestampToken(wrong, imprint, { fetch: fetchImpl, via: 'proxy' })
    expect(refused.ok).to.equal(false)
  })

  it('D4: wrong paths, methods and content types are refused; GET /entry returns the entry', async () => {
    const server = await startDevTsaServer({ tsa: loadOrCreateDevTsa(tmp()).tsa, port: 0 })
    servers.push(server)
    const base = `http://127.0.0.1:${server.port}`
    expect((await fetch(`${base}/nope`, { method: 'POST' })).status).to.equal(404)
    expect((await fetch(`${base}/tsa`)).status).to.equal(404)
    expect((await fetch(`${base}/tsa`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' })).status).to.equal(415)
    expect((await fetch(`${base}/tsa`, { method: 'POST', headers: { 'content-type': 'application/timestamp-query' }, body: new Uint8Array(20_000) })).status).to.equal(413)
    expect(await (await fetch(`${base}/entry`)).json()).to.deep.equal(server.entry)
    expect(server.counts.refused).to.equal(4)
  })

  it('D5: the entry file is --tsa-file input; it satisfies k = 1 and a url-only entry does not', async () => {
    const dir = tmp()
    const server = await startDevTsaServer({ tsa: loadOrCreateDevTsa(dir).tsa, port: 0, advertiseHost: '10.0.2.2' })
    servers.push(server)
    const file = writeDevTsaEntryFile(dir, server.entry)
    const entries = parseTsaEntries(readFileSync(file, 'utf8'))
    expect(entries).to.have.length(1)
    expect(entries![0]!.url).to.equal(`http://10.0.2.2:${server.port}/tsa`)
    expect(entries![0]!.proxy).to.equal(`http://10.0.2.2:${server.port}/proxy`)
    const form = { tsaUrls: entries!.map((e) => e.url), tsaEntries: entries!, numberRequiredTSAs: 1 }
    expect(unverifiableTimestampPolicy(form)).to.equal(undefined)
    expect(unverifiableTimestampPolicy({ tsaUrls: [entries![0]!.url], numberRequiredTSAs: 1 })).to.match(/0 have a readable certificate/)
    // a form that keeps the url keeps its certificate and proxy: renaming a network does not unpin its TSA
    expect(revisionTimestampAuthorities({ tsaUrls: [` ${entries![0]!.url} `, ''], tsaEntries: entries })).to.deep.equal(entries)
  })

  it('D6: parseTsaEntries refuses what is not a list of http(s) entries with certificate text', () => {
    for (const bad of [
      'not json', '{}', '[1]', '[{"url":"ftp://x"}]', '[{"url":"https://a","proxy":"nope"}]',
      '[{"url":"https://a","extra":1}]', '[{"url":"https://a"},{"url":"https://a"}]',
      '[{"url":"https://a","certificate":"<script>"}]'
    ]) expect(parseTsaEntries(bad), bad).to.equal(undefined)
    expect(parseTsaEntries('[{"url":"https://a","proxy":"https://p","certificate":"MIIB-_x"}]')).to.deep.equal([{ url: 'https://a', certificate: 'MIIB-_x', proxy: 'https://p' }])
    expect(parseTsaEntries('[]')).to.deep.equal([])
  })

  it('D7: the command prints its ready and entry lines, serves, and stops on its hook', async () => {
    const dir = tmp()
    const out: string[] = []
    let stop: () => void = () => {}
    const stopped = new Promise<void>((resolve) => { stop = resolve })
    const done = runTsaCommand(['serve', '--state', dir, '--port', '0'], { out: (t) => out.push(t), err: (t) => out.push(`ERR ${t}`) }, { stopped: () => stopped })
    for (let i = 0; i < 100 && !out.some((l) => l.startsWith('VT-TSA entry')); i++) await new Promise((r) => setTimeout(r, 20))
    const ready = out.find((l) => l.startsWith('VT-TSA ready'))
    expect(ready).to.match(/^VT-TSA ready port=\d+ keys=new url=http:\/\/127\.0\.0\.1:\d+\/tsa proxy=http:\/\/127\.0\.0\.1:\d+\/proxy\n$/)
    const entries = parseTsaEntries(readFileSync(join(dir, 'tsa-entry.json'), 'utf8'))!
    const r = await requestTimestampToken(readTimestampPolicy(entries, 1).authorities[0]!, imprint, { fetch: fetchImpl, via: 'proxy' })
    expect(r.ok).to.equal(true)
    stop()
    expect(await done).to.equal(EXIT.PASS)
    expect(out.at(-1)).to.equal('VT-TSA stopped tsa=0 proxy=1 refused=0\n')
  })

  it('D8: bad flags are usage errors', async () => {
    const io = { out: () => {}, err: () => {} }
    expect(await runTsaCommand([], io)).to.equal(EXIT.USAGE)
    expect(await runTsaCommand(['serve'], io)).to.equal(EXIT.USAGE)
    expect(await runTsaCommand(['serve', '--state', 'relative/dir'], io)).to.equal(EXIT.USAGE)
    expect(await runTsaCommand(['serve', '--state', '/abs', '--port', '99999'], io)).to.equal(EXIT.USAGE)
    expect(await runTsaCommand(['serve', '--state', '/abs', '--upstream', 'ftp://x'], io)).to.equal(EXIT.USAGE)
    expect(await runTsaCommand(['serve', '--state', '/abs', '--bogus', '1'], io)).to.equal(EXIT.USAGE)
  })
})
