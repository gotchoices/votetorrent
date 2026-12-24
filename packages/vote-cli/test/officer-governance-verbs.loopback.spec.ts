// officer-governance-verbs.loopback.spec.ts: the officer GOVERNANCE verbs (network revisions, the
// authority directory, authority peers, polling devices) against two REAL officer daemons on the
// loopback relay. Gated by VT_HOST_TIER=1. Officer A founds; officer B joins with a minted code and
// answers an authority invitation. Every secret lands in a 0600 file under a 0700 `secrets` dir outside
// the repo; the last test scans every daemon log and every reply for a whole secret or a 16-char window.

import { expect } from 'chai'
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { writeApprovalTokenFile } from '../src/approval/token.js'
import { callCtl, type CtlReply } from '../src/ctl/ctl-client.js'
import { PEER_FILES } from '../src/node/peer-layout.js'
import { relayPeerIdOf } from '../src/node/relay-readiness.js'
import { SecretRegistry } from '../src/secrecy/redact.js'
import { scanSecrets } from '../src/secrecy/scan-secrets.js'
import { OFFICER_GOVERNANCE_VERB_NAMES } from '../src/verbs/officer/governance-verbs.js'
import { readTokenOnce, startDaemon, vt, type DaemonProc } from './support/daemon-fixture.js'
import { hostTierEnabled } from './support/host-tier.js'
import { startLoopbackRelay, type LoopbackRelay } from './support/loopback-relay.js'

const HASH_RE = /^[0-9a-f]{32}$/
const ID8_RE = /^[0-9a-f]{8}$/
const WINDOW = 16

interface ErrorView {
  name: string
  code?: string
  message?: string
}


describe('officer governance verbs: loopback relay', function () {
  this.timeout(3_600_000)
  let relay: LoopbackRelay
  let root: string
  let party: string
  let secretsDir: string
  let logs: string
  let tokenA: string
  let tokenB: string
  let H = ''
  let failed = false
  const live: DaemonProc[] = []
  const replies: string[] = []
  const secretFiles: string[] = []
  const dirA = (): string => join(root, party, 'officer-a')
  const dirB = (): string => join(root, party, 'officer-b')
  const mode = (p: string): number => statSync(p).mode & 0o777
  const secret = (name: string): string => {
    const p = join(secretsDir, name)
    secretFiles.push(p)
    return p
  }

  const ctl = async (dir: string, verb: string, args: Record<string, unknown> = {}, timeoutMs = 600_000): Promise<CtlReply> => {
    const reply = await callCtl({ dir, role: 'officer', verb, args, timeoutMs })
    replies.push(JSON.stringify(reply))
    return reply
  }
  const ok = async (dir: string, verb: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<Record<string, unknown>> => {
    const reply = await ctl(dir, verb, args, timeoutMs)
    expect(reply.status, `${verb}: ${JSON.stringify(reply.body.error ?? {})}`).to.equal(200)
    expect(reply.body.ok).to.equal(true)
    return reply.body.result ?? {}
  }
  const refused = async (dir: string, verb: string, args: Record<string, unknown>, code: string): Promise<ErrorView> => {
    const reply = await ctl(dir, verb, args)
    expect(reply.status, `${verb}: expected a refusal, got ${JSON.stringify(reply.body.result ?? reply.body.error ?? {})}`).to.equal(500)
    const err = reply.body.error as ErrorView
    expect(err.code, `${verb}: ${String(err.name)} ${String(err.message)}`).to.equal(code)
    return err
  }
  /** Poll `read` until `done` holds, at most `ms`. */
  const until = async <T>(what: string, read: () => Promise<T>, done: (v: T) => boolean, ms = 300_000): Promise<T> => {
    const started = Date.now()
    let last: T
    for (;;) {
      last = await read()
      if (done(last)) return last
      if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(last)}`)
      await sleep(2000)
    }
  }
  const noWindowOf = (text: string, s: string): void => {
    expect(text).to.not.include(s)
    for (let i = 0; i + WINDOW <= s.length; i++) expect(text).to.not.include(s.slice(i, i + WINDOW))
  }
  const start = async (dir: string): Promise<DaemonProc> => {
    const d = await startDaemon({ role: 'officer', peerDir: dir, relayEnvPath: relay.relayEnvPath, party, logDir: logs })
    live.push(d)
    expect(d.ready, `${basename(dir)} boot failed: ${d.bootFailedToken ?? 'no token'} exit=${String(d.exitCode())}`).to.equal(true)
    return d
  }

  before(async function () {
    this.timeout(900_000)
    if (!hostTierEnabled()) this.skip()
    root = mkdtempSync(join(tmpdir(), 'vt-gov-'))
    chmodSync(root, 0o700)
    party = 'vt-gov-' + randomBytes(3).toString('hex')
    secretsDir = join(root, 'secrets')
    mkdirSync(secretsDir, { mode: 0o700 })
    logs = join(root, 'logs')
    mkdirSync(logs, { mode: 0o700 })
    mkdirSync(join(root, party), { mode: 0o700 })
    tokenA = secret('officer-a.token')
    tokenB = secret('officer-b.token')
    writeApprovalTokenFile(tokenA)
    writeApprovalTokenFile(tokenB)
    relay = await startLoopbackRelay()
    await start(dirA())
    await start(dirB())
  })

  afterEach(function () {
    if (this.currentTest?.state === 'failed') failed = true
  })

  after(async function () {
    this.timeout(300_000)
    for (const d of live) await d.stop().catch(() => undefined)
    if (relay !== undefined) await relay.stop()
    if (!failed && root !== undefined) rmSync(root, { recursive: true, force: true })
    if (relay !== undefined) rmSync(relay.dir, { recursive: true, force: true })
  })

  it('A founds and mints; B joins with the code', async function () {
    this.timeout(1_200_000)
    const listed = await vt(['officer', 'verbs', '--peer', dirA()])
    expect((JSON.parse(listed.stdout) as { verbs: string[] }).verbs).to.include.members([...OFFICER_GOVERNANCE_VERB_NAMES])
    const f = await ok(dirA(), 'found', { name: 'TG Net', tokenFile: tokenA })
    H = String(f.networkHash)
    expect(H).to.match(HASH_RE)
    await ok(dirA(), 'owner-setup')
    const codeFile = secret('code.txt')
    const fingerprintFile = secret('fingerprint.txt')
    await ok(dirA(), 'mint', { networkHash: H, codeFile, fingerprintFile })
    const j = await ok(dirB(), 'join', { codeFile, expectName: 'TG Net', expectFingerprintFile: fingerprintFile, networkHash: H, tokenFile: tokenB, userName: 'Officer B', timeoutMs: '600000' }, 700_000)
    expect(j.isJoinedNetwork).to.equal(true)
  })

  it('network reads the founded values; a revision is proposed, resent, cancelled, proposed again and applied', async function () {
    this.timeout(900_000)
    const n = await ok(dirA(), 'network', { network: H })
    expect(n.name).to.equal('TG Net')
    expect(n.proposed).to.equal(null)
    await refused(dirA(), 'propose-network-revision', { network: H }, 'change-required')
    await refused(dirA(), 'apply-network-revision', { network: H, tokenFile: tokenA }, 'no-proposed-revision')
    // a relay the network could never reopen with (a space inside its /p2p/ id) is refused before the write
    const badRelays = secret('bad-relays.txt')
    writeFileSync(badRelays, '/ip4/127.0.0.1/tcp/4001/ws/p2p/12D3KooWAbc def\n', { mode: 0o600 })
    await refused(dirA(), 'propose-network-revision', { network: H, relaysFile: badRelays }, 'relay-invalid')
    expect((await ok(dirA(), 'network', { network: H })).proposed).to.equal(null)
    // a revision that RENAMES the network is shown as proposed under its new name, and can be cancelled
    const rn = await ok(dirA(), 'propose-network-revision', { network: H, name: 'TG Net Renamed' })
    expect(rn.name).to.equal('TG Net Renamed')
    expect(((await ok(dirA(), 'network', { network: H })).proposed as { name: string }).name).to.equal('TG Net Renamed')
    await ok(dirA(), 'cancel-network-revision', { network: H })
    expect((await ok(dirA(), 'network', { network: H })).proposed).to.equal(null)
    const p = await ok(dirA(), 'propose-network-revision', { network: H, electionType: 'o' })
    expect(p.name).to.equal('TG Net')
    expect(p.relays).to.equal(n.relays)
    const proposed = await ok(dirA(), 'network', { network: H })
    expect((proposed.proposed as { electionType: string }).electionType).to.equal('o')
    const r = await ok(dirA(), 'resend-network-revision', { network: H })
    expect(r.revision).to.not.equal(r.previous)
    // resendRevision closes the source revision, so cancelling the resent one leaves nothing proposed
    const c1 = await ok(dirA(), 'cancel-network-revision', { network: H })
    expect(c1.cancelled).to.equal(r.revision)
    expect((await ok(dirA(), 'network', { network: H })).proposed).to.equal(null)
    await ok(dirA(), 'propose-network-revision', { network: H, electionType: 'o', tsaCount: '0' })
    const applied = await ok(dirA(), 'apply-network-revision', { network: H, tokenFile: tokenA })
    expect(applied.name).to.equal('TG Net')
    expect(applied.signatures).to.be.at.least(1)
    const after = await ok(dirA(), 'network', { network: H })
    expect((after.policies as { electionType: string }).electionType).to.equal('o')
    expect(after.proposed).to.equal(null)
    await until('the applied policy on B', async () => ok(dirB(), 'network', { network: H }), (v) => (v.policies as { electionType: string }).electionType === 'o')
  })

  it('timestamp authorities: --tsa-file entries keep their certificate and proxy; k = 1 without a certificate is refused', async function () {
    this.timeout(600_000)
    const { loadOrCreateDevTsa, devTsaEntry } = await import('../src/tsa/dev-tsa-server.js')
    const entry = devTsaEntry(loadOrCreateDevTsa(join(root, 'dev-tsa')).tsa, '127.0.0.1', 7318)
    const tsaFile = join(root, 'tsa-entry.json')
    writeFileSync(tsaFile, JSON.stringify([entry]))
    await refused(dirA(), 'propose-network-revision', { network: H, tsa: entry.url, tsaCount: '1' }, 'tsa-unverifiable')
    await refused(dirA(), 'propose-network-revision', { network: H, tsa: entry.url, tsaFile }, 'tsa-conflict')
    await refused(dirA(), 'propose-network-revision', { network: H, tsaFile: 'relative.json' }, 'tsa-file-relative')
    await ok(dirA(), 'propose-network-revision', { network: H, tsaFile, tsaCount: '1' })
    await ok(dirA(), 'apply-network-revision', { network: H, tokenFile: tokenA })
    const after = await ok(dirA(), 'network', { network: H })
    expect(after.policies).to.deep.include({ numberRequiredTSAs: 1, tsas: [{ url: entry.url, proxy: entry.proxy, certificate: true }] })
    // a later revision that only renames keeps the pinned certificate (the form carries each entry, not just its url)
    await ok(dirA(), 'propose-network-revision', { network: H, name: 'TG Net' })
    await ok(dirA(), 'apply-network-revision', { network: H, tokenFile: tokenA })
    expect((await ok(dirA(), 'network', { network: H })).policies).to.deep.include({ tsas: [{ url: entry.url, proxy: entry.proxy, certificate: true }] })
    // back to no timestamps, so the tests below run as before
    await ok(dirA(), 'propose-network-revision', { network: H, tsaCount: '0' })
    await ok(dirA(), 'apply-network-revision', { network: H, tokenFile: tokenA })
  })

  it('authorities finds the primary authority; pin-authority and unpin-authority toggle it', async function () {
    this.timeout(600_000)
    const listed = await ok(dirA(), 'authorities', { network: H })
    const found = listed.found as Array<{ id8: string, name: string }>
    expect(found.length).to.be.at.least(1)
    const id = found[0]!.id8
    expect(id).to.match(ID8_RE)
    await refused(dirA(), 'pin-authority', { network: H, authority: 'ffffffff' }, 'authority-unknown')
    await ok(dirA(), 'pin-authority', { network: H, authority: id })
    expect(((await ok(dirA(), 'authorities', { network: H })).pinned as Array<{ id8: string }>).map((a) => a.id8)).to.include(id)
    await ok(dirA(), 'unpin-authority', { network: H, authority: id })
    expect(((await ok(dirA(), 'authorities', { network: H })).pinned as Array<{ id8: string }>).map((a) => a.id8)).to.not.include(id)
  })

  it('authority peers: add from a 0600 file, refuse the duplicate, remove by the last 8 chars', async function () {
    this.timeout(600_000)
    const peerId = '12D3KooW' + randomBytes(24).toString('base64').replace(/[^A-Za-z0-9]/g, 'x').slice(0, 44)
    const peerFile = secret('peer-id.txt')
    writeFileSync(peerFile, peerId + '\n', { mode: 0o600 })
    const added = await ok(dirA(), 'add-authority-peer', { network: H, peerIdFile: peerFile, tokenFile: tokenA })
    expect(added.added).to.equal(peerId.slice(-8))
    const listed = await ok(dirA(), 'authority-peers', { network: H })
    expect((listed.peers as Array<{ peer8: string }>).map((p) => p.peer8)).to.include(peerId.slice(-8))
    await refused(dirA(), 'add-authority-peer', { network: H, peerIdFile: peerFile, tokenFile: tokenA }, 'peer-duplicate')
    await ok(dirA(), 'remove-authority-peer', { network: H, authorityPeer: peerId.slice(-8), tokenFile: tokenA })
    expect(((await ok(dirA(), 'authority-peers', { network: H })).peers as unknown[]).length).to.equal(0)
  })

  it('polling devices: an upper-case hash is stored lower-case, a duplicate and a short hash are refused, then removed', async function () {
    this.timeout(600_000)
    const hash = randomBytes(32).toString('hex')
    await refused(dirA(), 'add-polling-device', { network: H, hash: hash.slice(0, 40), tokenFile: tokenA }, 'hash-invalid')
    const added = await ok(dirA(), 'add-polling-device', { network: H, hash: '  ' + hash.toUpperCase() + ' ', label: 'Town Hall', tokenFile: tokenA })
    expect(added.added).to.equal(hash)
    const listed = await ok(dirA(), 'polling-devices', { network: H })
    expect(listed.devices).to.deep.equal([{ hash, label: 'Town Hall' }])
    await refused(dirA(), 'add-polling-device', { network: H, hash, tokenFile: tokenA }, 'device-duplicate')
    await ok(dirA(), 'remove-polling-device', { network: H, hash, tokenFile: tokenA })
    expect(((await ok(dirA(), 'polling-devices', { network: H })).devices as unknown[]).length).to.equal(0)
  })

  it('invite-authority on A; B accepts it from the share file; A sees it answered', async function () {
    this.timeout(900_000)
    const shareFile = secret('authority.share')
    await ok(dirA(), 'invite-authority', { network: H, name: 'Second Authority', shareFile, tokenFile: tokenA })
    const answer = await until('B to resolve the authority invitation', async () => ctl(dirB(), 'accept-invite', { network: H, kind: 'authority', shareFile }), (reply) => {
      if (reply.status === 200) return true
      const code = (reply.body.error as ErrorView | undefined)?.code
      if (code !== 'not-found' && code !== 'invite-lookup-timeout') throw new Error(`accept-invite: ${JSON.stringify(reply.body.error)}`)
      return false
    })
    expect(answer.body.result?.kind).to.equal('authority')
    const seen = await until('A to see the answer', async () => ok(dirA(), 'invites', { network: H }), (v) => (v.authority as Array<{ name: string, answered: boolean }>).some((x) => x.name === 'Second Authority' && x.answered))
    expect((seen.authority as Array<{ name: string, accepted: boolean | null }>).find((x) => x.name === 'Second Authority')?.accepted).to.equal(true)
    await refused(dirB(), 'accept-invite', { network: H, kind: 'authority', shareFile }, 'already-answered')
  })

  it('no reply or daemon log holds a share, code, fingerprint or token', async function () {
    this.timeout(300_000)
    const scan = join(root, 'scan')
    mkdirSync(scan, { mode: 0o700 })
    let copied = 0
    const copyLogs = (dir: string): void => {
      if (!existsSync(dir)) return
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        if (f.isFile() && (f.name.endsWith('.log') || f.name.endsWith('.jsonl'))) {
          copyFileSync(join(dir, f.name), join(scan, `${basename(dir)}-${f.name}`))
          copied++
        }
      }
    }
    copyLogs(logs)
    for (const peer of readdirSync(join(root, party))) copyLogs(join(root, party, peer))
    const allReplies = replies.join('\n')
    writeFileSync(join(scan, 'replies.txt'), allReplies, { mode: 0o600 })
    expect(copied).to.be.at.least(2)
    const registry = new SecretRegistry()
    for (const f of secretFiles) {
      if (!existsSync(f)) continue
      const text = readFileSync(f, 'utf8').trim()
      // A share is JSON: its field names are ordinary text, so the share is checked whole and its
      // one-time private key by every window.
      if (text.startsWith('{')) {
        registry.add(text)
        const parsed = JSON.parse(text) as { invitePrivate?: string }
        expect(typeof parsed.invitePrivate).to.equal('string')
        registry.add(parsed.invitePrivate!, { windows: true })
        noWindowOf(allReplies, parsed.invitePrivate!)
      } else {
        registry.add(text, { windows: true })
      }
    }
    for (const dir of [dirA(), dirB()]) if (existsSync(join(dir, PEER_FILES.ctlToken))) registry.add(readTokenOnce(dir), { windows: true })
    registry.add(relay.multiaddr)
    registry.add(relayPeerIdOf(relay.multiaddr))
    const result = scanSecrets(scan, registry)
    console.log(`      scan files=${result.files} whole=${result.whole} windows=${result.windows}`)
    expect(result.whole).to.equal(0)
    expect(result.windows).to.equal(0)
  })
})
