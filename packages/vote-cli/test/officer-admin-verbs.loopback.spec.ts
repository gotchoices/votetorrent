// officer-admin-verbs.loopback.spec.ts: the officer ADMINISTRATION verbs against two REAL officer
// daemons (the built vt bin, a real CadreNode each) on the loopback relay, through the ctl endpoint.
// Gated by VT_HOST_TIER=1. Officer A founds; officer B joins with a minted code; then A invites B as an
// officer, B accepts, A adds B, A raises 'rad' to 2, B co-signs A's next change through `tasks` and
// `task-sign --task`, a pending change is cancelled, and the officer-invite upkeep verbs run. Every share
// lands in a 0600 file under a 0700 `secrets` dir outside the repo; the last test scans every daemon log
// and every reply for a whole secret or any 16-char window of one.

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
import { OFFICER_ADMIN_VERB_NAMES } from '../src/verbs/officer/admin-verbs.js'
import { readTokenOnce, startDaemon, vt, type DaemonProc } from './support/daemon-fixture.js'
import { hostTierEnabled } from './support/host-tier.js'
import { startLoopbackRelay, type LoopbackRelay } from './support/loopback-relay.js'

const HASH_RE = /^[0-9a-f]{32}$/
const ID8_RE = /^[0-9a-f]{8}$/
const WINDOW = 16
/** The pending window every change in this spec asks for. */
const SHORT_DELAY = '4000'

interface ErrorView {
  name: string
  code?: string
  message?: string
}

interface AdminView {
  me8: string | null
  officers: Array<{ id8: string, title: string, scopes: string[] }>
  thresholds: Record<string, number>
  pending: { effectiveAt: string, officers: Array<{ id8: string | null, title: string | null }>, thresholds: Record<string, number> } | null
  invitees: Array<{ id8: string, name: string }>
  canCancel: boolean
}

describe('officer administration verbs: loopback relay', function () {
  this.timeout(3_600_000)
  let relay: LoopbackRelay
  let root: string
  let party: string
  let secretsDir: string
  let logs: string
  let tokenA: string
  let tokenB: string
  let H = ''
  let A8 = ''
  let B8 = ''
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
  const admin = async (dir: string): Promise<AdminView> => (await ok(dir, 'admin', { network: H })) as unknown as AdminView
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
    root = mkdtempSync(join(tmpdir(), 'vt-adm-'))
    chmodSync(root, 0o700)
    party = 'vt-adm-' + randomBytes(3).toString('hex')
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
    expect((JSON.parse(listed.stdout) as { verbs: string[] }).verbs).to.include.members([...OFFICER_ADMIN_VERB_NAMES])
    const f = await ok(dirA(), 'found', { name: 'TA Net', tokenFile: tokenA })
    H = String(f.networkHash)
    expect(H).to.match(HASH_RE)
    await ok(dirA(), 'owner-setup')
    const codeFile = secret('code.txt')
    const fingerprintFile = secret('fingerprint.txt')
    await ok(dirA(), 'mint', { networkHash: H, codeFile, fingerprintFile })
    const j = await ok(dirB(), 'join', { codeFile, expectName: 'TA Net', expectFingerprintFile: fingerprintFile, networkHash: H, tokenFile: tokenB, userName: 'Officer B', timeoutMs: '600000' }, 700_000)
    expect(j.isJoinedNetwork).to.equal(true)
  })

  it('admin reads one officer holding every scope at threshold 1, and refuses bad args before any engine call', async function () {
    this.timeout(300_000)
    const a = await admin(dirA())
    expect(a.me8).to.match(ID8_RE)
    A8 = a.me8!
    expect(a.officers.map((o) => o.id8)).to.deep.equal([A8])
    expect(a.officers[0]!.scopes).to.include.members(['rn', 'rad', 'vrg', 'iad', 'cap'])
    expect(a.thresholds.rad ?? 1).to.equal(1)
    expect(a.pending).to.equal(null)
    expect(a.canCancel).to.equal(false)
    const b = await admin(dirB())
    expect(b.me8).to.match(ID8_RE)
    B8 = b.me8!
    expect(B8).to.not.equal(A8)
    await refused(dirA(), 'propose-admin', { network: H, tokenFile: tokenA }, 'change-required')
    await refused(dirA(), 'propose-admin', { network: H, add: B8, remove: A8, tokenFile: tokenA }, 'change-ambiguous')
    await refused(dirA(), 'propose-admin', { network: H, threshold: 'zz=2', tokenFile: tokenA }, 'threshold-invalid')
    await refused(dirA(), 'invite-officer', { network: H, name: 'Officer B', title: 'Deputy', shareFile: join(root, 'not-secrets.txt'), tokenFile: tokenA }, 'secret-path-parent')
  })

  it('invite-officer writes the share 0600; invites lists the live slot; B accepts it', async function () {
    this.timeout(900_000)
    const shareFile = secret('officer-b.share')
    const r = await ok(dirA(), 'invite-officer', { network: H, name: 'Officer B', title: 'Deputy', shareFile, tokenFile: tokenA })
    expect(r.shareFile).to.equal(shareFile)
    expect(mode(shareFile)).to.equal(0o600)
    expect(r.signatures).to.equal(1)
    const listed = await ok(dirA(), 'invites', { network: H })
    expect((listed.officer as Array<{ name: string }>).map((o) => o.name)).to.include('Officer B')
    const accepted = await until('B to resolve the invitation', async () => ctl(dirB(), 'accept-invite', { network: H, kind: 'officer', shareFile }), (reply) => {
      if (reply.status === 200) return true
      const code = (reply.body.error as ErrorView | undefined)?.code
      if (code !== 'not-found' && code !== 'invite-lookup-timeout') throw new Error(`accept-invite: ${JSON.stringify(reply.body.error)}`)
      return false
    })
    expect(accepted.body.result?.accepted).to.equal(true)
    const a = await until('A to see B as an accepted invitee', () => admin(dirA()), (v) => v.invitees.some((i) => i.id8 === B8))
    expect(a.invitees.find((i) => i.id8 === B8)?.name).to.equal('Officer B')
  })

  it('propose-admin adds B; after the short window B is a current officer', async function () {
    this.timeout(900_000)
    const r = await ok(dirA(), 'propose-admin', { network: H, add: B8, title: 'Deputy', delayMs: SHORT_DELAY, tokenFile: tokenA })
    expect(r.officers).to.deep.equal([A8, B8])
    expect(r.outcome).to.equal('promoted')
    expect(typeof r.effectiveAt).to.equal('string')
    await until('B to become current on A', () => admin(dirA()), (v) => v.pending === null && v.officers.some((o) => o.id8 === B8))
    await until('B to become current on B', () => admin(dirB()), (v) => v.pending === null && v.officers.some((o) => o.id8 === B8))
  })

  it('propose-admin raises rad to 2 and refuses a threshold above the roster size', async function () {
    this.timeout(900_000)
    await refused(dirA(), 'propose-admin', { network: H, threshold: 'rad=3', tokenFile: tokenA }, 'threshold-invalid')
    const r = await ok(dirA(), 'propose-admin', { network: H, threshold: 'rad=2', delayMs: SHORT_DELAY, tokenFile: tokenA })
    expect((r.thresholds as Record<string, number>).rad).to.equal(2)
    expect(r.outcome).to.equal('promoted')
    await until('rad=2 on A', () => admin(dirA()), (v) => v.pending === null && v.thresholds.rad === 2)
    await until('rad=2 on B', () => admin(dirB()), (v) => v.pending === null && v.thresholds.rad === 2)
  })

  it('above threshold 1, B co-signs A\'s change through tasks and task-sign --task', async function () {
    this.timeout(1_200_000)
    const r = await ok(dirA(), 'propose-admin', { network: H, edit: B8, title: 'Chief Deputy', scopes: 'rn,rad,vrg,iad,uai,ceb,mel,cap,ik', delayMs: SHORT_DELAY, tokenFile: tokenA })
    expect(r.outcome).to.equal('awaiting-co-signers')
    const listed = await until('the admin task on B', async () => ok(dirB(), 'tasks', { network: H }), (v) => (v.tasks as Array<{ signatureType: string }>).some((t) => t.signatureType === 'admin'))
    const task = (listed.tasks as Array<{ key: string, signatureType: string, threshold: number | null }>).find((t) => t.signatureType === 'admin')!
    expect(task.key).to.match(/^admin-[0-9a-f]{16}$/)
    await refused(dirB(), 'task-sign', { network: H, task: task.key, election: 'e-1', tokenFile: tokenB }, 'bad-arg')
    const signed = await ok(dirB(), 'task-sign', { network: H, task: task.key, tokenFile: tokenB })
    expect(signed.accepted).to.equal(true)
    expect(signed.signatureType).to.equal('admin')
    expect(Number(signed.signatures)).to.be.at.least(1)
    await until('B retitled on A', () => admin(dirA()), (v) => v.pending === null && v.officers.find((o) => o.id8 === B8)?.title === 'Chief Deputy')
  })

  it('a second change is refused while one is pending, and cancel-admin-change withdraws the pending one', async function () {
    this.timeout(1_200_000)
    const r = await ok(dirA(), 'propose-admin', { network: H, edit: B8, title: 'Never Applied', scopes: 'rn,rad', delayMs: '240000', tokenFile: tokenA })
    expect(r.outcome).to.equal('awaiting-co-signers')
    const listed = await until('the second admin task on B', async () => ok(dirB(), 'tasks', { network: H }), (v) => (v.tasks as Array<{ signatureType: string }>).some((t) => t.signatureType === 'admin'))
    const key = (listed.tasks as Array<{ key: string, signatureType: string }>).find((t) => t.signatureType === 'admin')!.key
    await ok(dirB(), 'task-sign', { network: H, task: key, tokenFile: tokenB })
    const pending = await until('the change pending on A', () => admin(dirA()), (v) => v.pending !== null)
    expect(pending.canCancel).to.equal(true)
    await refused(dirA(), 'propose-admin', { network: H, threshold: 'rad=1', tokenFile: tokenA }, 'admin-change-pending')
    const c = await ok(dirA(), 'cancel-admin-change', { network: H, tokenFile: tokenA })
    expect(c.cancelled).to.equal(pending.pending!.effectiveAt)
    const after = await until('the change gone on A', () => admin(dirA()), (v) => v.pending === null)
    expect(after.officers.find((o) => o.id8 === B8)?.title).to.equal('Chief Deputy')
    await refused(dirA(), 'cancel-admin-change', { network: H, tokenFile: tokenA }, 'admin-change-not-pending')
  })

  it('resend-invite moves a live officer invitation to a new head and cancel-invite withdraws it', async function () {
    this.timeout(600_000)
    await ok(dirA(), 'invite-officer', { network: H, name: 'Officer C', title: 'Clerk', scopes: 'rn', shareFile: secret('officer-c.share'), tokenFile: tokenA })
    const before = await ok(dirA(), 'invites', { network: H })
    const slot = (before.officer as Array<{ slot: string, name: string }>).find((o) => o.name === 'Officer C')!.slot
    await refused(dirA(), 'resend-invite', { network: H, slot: 'x'.repeat(40) }, 'slot-unknown')
    await refused(dirA(), 'resend-invite', { network: H, slot, tokenFile: tokenA }, 'bad-arg')
    const resent = await ok(dirA(), 'resend-invite', { network: H, slot })
    expect(resent.previous).to.equal(slot)
    expect(resent.slot).to.not.equal(slot)
    await ok(dirA(), 'cancel-invite', { network: H, slot: resent.slot })
    const after = await ok(dirA(), 'invites', { network: H })
    expect((after.officer as Array<{ name: string }>).some((o) => o.name === 'Officer C')).to.equal(false)
  })

  it('invite-authority writes its share 0600 and invites lists it unanswered', async function () {
    this.timeout(600_000)
    const shareFile = secret('authority.share')
    await ok(dirA(), 'invite-authority', { network: H, name: 'Second Authority', shareFile, tokenFile: tokenA })
    expect(mode(shareFile)).to.equal(0o600)
    const listed = await ok(dirA(), 'invites', { network: H })
    const au = (listed.authority as Array<{ name: string, answered: boolean }>).find((x) => x.name === 'Second Authority')
    expect(au?.answered).to.equal(false)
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
