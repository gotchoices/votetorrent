// admin-flows.rig.loopback.spec.ts: the election-configuration, registrant, continuity, user-key,
// dashboard, owner and receipt verbs against the REAL six-daemon election rig (officer, two keyholders,
// three registered voters) plus two extra daemons (a fourth voter device, a second officer device), on the
// loopback relay. Gated by VT_HOST_TIER=1. Everything a verb hands over goes through 0600 files under the
// rig's secrets dir; the last test scans every daemon output for a whole secret or a 16-char window.

import { expect } from 'chai'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { writeApprovalTokenFile } from '../src/approval/token.js'
import { callCtl, type CtlReply } from '../src/ctl/ctl-client.js'
import { startDaemon, type DaemonProc } from './support/daemon-fixture.js'
import { hostTierEnabled } from './support/host-tier.js'
import { randomParty, startVoteElectionRig, type VoteElectionRig, type VotingElectionSetup } from './support/vote-election-rig.js'

interface ErrorView { name: string, code?: string, message?: string }

describe('admin flows on the election rig: loopback relay', function () {
  this.timeout(5_400_000)
  let rig: VoteElectionRig
  let setup: VotingElectionSetup
  let failed = false
  const extra: DaemonProc[] = []
  const replies: string[] = []
  let H = ''
  let A8 = ''
  // The device that holds v2's registration: v2 until the automatic route moves it to v5 and retires v2.
  let v2Holder: { dir: string, token: string } | undefined
  const secret = (name: string): string => join(rig.secretsDir, name)
  const mode = (p: string): number => statSync(p).mode & 0o777

  const call = async (dir: string, role: 'officer' | 'voter', verb: string, args: Record<string, unknown>, timeoutMs = 600_000): Promise<CtlReply> => {
    const reply = await callCtl({ dir, role, verb, args, timeoutMs })
    replies.push(JSON.stringify(reply))
    rig.captured.push(JSON.stringify(reply))
    return reply
  }
  const okAt = async (dir: string, role: 'officer' | 'voter', verb: string, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<Record<string, unknown>> => {
    const r = await call(dir, role, verb, args, timeoutMs)
    expect(r.status, `${verb}: ${JSON.stringify(r.body.error ?? {})}`).to.equal(200)
    return r.body.result ?? {}
  }
  const refusedAt = async (dir: string, role: 'officer' | 'voter', verb: string, args: Record<string, unknown>, code: string): Promise<ErrorView> => {
    const r = await call(dir, role, verb, args)
    expect(r.status, `${verb}: expected ${code}, got ${JSON.stringify(r.body.result ?? r.body.error ?? {})}`).to.equal(500)
    const err = r.body.error as ErrorView
    expect(err.code, `${verb}: ${String(err.name)} ${String(err.message)}`).to.equal(code)
    return err
  }
  const officer = (verb: string, args: Record<string, unknown> = {}, t?: number) => okAt(rig.peerDir('officer'), 'officer', verb, args, t)
  const officerRefused = (verb: string, args: Record<string, unknown>, code: string) => refusedAt(rig.peerDir('officer'), 'officer', verb, args, code)
  const until = async <T>(what: string, read: () => Promise<T>, done: (v: T) => boolean, ms = 600_000, everyMs = 3000): Promise<T> => {
    const started = Date.now()
    for (;;) {
      const v = await read()
      if (done(v)) return v
      if (Date.now() - started > ms) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`)
      await sleep(everyMs)
    }
  }
  const intake = (): Record<string, unknown> => ({ network: H, authority: A8 })
  const tok = (): string => rig.tokens.officer
  const peerSync = () => officer('peer-sync', { ...intake(), tokenFile: tok() }, 300_000)

  before(async function () {
    this.timeout(3_000_000)
    if (!hostTierEnabled()) this.skip()
    rig = await startVoteElectionRig({ party: randomParty('vtadm'), leadMs: 1_200_000, windowMs: 600_000 })
    setup = await rig.setupVotingElection()
    H = setup.networkHash
    A8 = setup.authorityId8
  })

  afterEach(function () {
    if (this.currentTest?.state === 'failed') failed = true
  })

  after(async function () {
    this.timeout(300_000)
    for (const d of extra) await d.stop().catch(() => undefined)
    if (rig !== undefined) await rig.close({ keep: failed })
  })

  // ---------------------------------------------------------------------------------------------
  // VT-C: election configuration and registration policy

  it('elections lists the election; registration-policy reads the policy and its confirmation gate', async () => {
    const e = await officer('elections', { network: H })
    expect((e.current as Array<{ id: string }>).map((x) => x.id)).to.include(setup.electionId)
    const p = await officer('registration-policy', { network: H, election: setup.electionId })
    expect(p.needsConfirmation).to.equal(true)
    expect(Array.isArray(p.fields)).to.equal(true)
  })

  it('policy writes need --confirm while registrants exist; fields, disclosures and attestation round-trip', async () => {
    const base = { network: H, election: setup.electionId, tokenFile: tok() }
    await officerRefused('set-registration-field', { ...base, field: 'Precinct', tier: 'selective', requirement: 'optional' }, 'confirmation-required')
    const added = await officer('set-registration-field', { ...base, field: 'Precinct', tier: 'selective', requirement: 'optional', confirm: true })
    expect(added.mode).to.equal('added')
    let p = await officer('registration-policy', { network: H, election: setup.electionId })
    expect((p.issues as { audienceLessSelectiveFields: string[] }).audienceLessSelectiveFields).to.include('Precinct')
    await officer('set-disclosure-policy', { ...base, field: 'precinct', audience: 'everyone', confirm: true })
    p = await officer('registration-policy', { network: H, election: setup.electionId })
    expect((p.disclosures as Array<{ fieldName: string, audience: string }>).find((d) => d.fieldName.toLowerCase() === 'precinct')?.audience).to.equal('everyone')
    const changed = await officer('set-registration-field', { ...base, field: 'Precinct', tier: 'selective', requirement: 'required', confirm: true })
    expect(changed.mode).to.equal('changed')
    const removed = await officer('remove-disclosure-policy', { ...base, field: 'PRECINCT', confirm: true })
    expect(removed.removed).to.equal(true)
    const again = await officer('remove-disclosure-policy', { ...base, field: 'Precinct', confirm: true })
    expect(again.removed).to.equal(false)
    await officer('remove-registration-field', { ...base, field: 'precinct', confirm: true })
    await officer('set-attestation-policy', { ...base, required: 'true', confirm: true })
    p = await officer('registration-policy', { network: H, election: setup.electionId })
    expect(p.attestationRequired).to.equal(true)
    await officer('remove-attestation-policy', { ...base, confirm: true })
    p = await officer('registration-policy', { network: H, election: setup.electionId })
    expect(p.attestationRequired).to.equal(null)
  })

  it('revise-election proposes a revision from a 0600 JSON file and refuses a bad file', async () => {
    const f = secret('revision.json')
    writeFileSync(f, JSON.stringify({ instructions: '# revised by vt', tags: ['vt'] }), { mode: 0o600 })
    const r = await officer('revise-election', { network: H, election: setup.electionId, revisionFile: f })
    expect(r.fields).to.have.members(['instructions', 'tags'])
    const bad = secret('revision-bad.json')
    writeFileSync(bad, JSON.stringify({ title: 'no' }), { mode: 0o600 })
    await officerRefused('revise-election', { network: H, election: setup.electionId, revisionFile: bad }, 'revision-file-invalid')
    const e = await officer('elections', { network: H })
    expect((e.proposed as Array<{ id: string }>).some((x) => x.id === setup.electionId)).to.equal(true)
  })

  // ---------------------------------------------------------------------------------------------
  // VT-D: registrants

  it('registrants lists the three voters; registrant reads tiers and records the access', async () => {
    const list = await officer('registrants', intake())
    const ids = (list.rows as Array<{ registrantId: string }>).map((r) => r.registrantId)
    for (const id of Object.values(setup.registrantIds)) expect(ids).to.include(id)
    const v1 = setup.registrantIds.v1!
    const one = await officer('registrant', { ...intake(), registrant: v1 })
    expect(one.status).to.equal('a')
    expect(one.actions).to.deep.equal(['renew', 'suspend', 'revoke'])
    await officerRefused('registrant', { ...intake(), registrant: v1, tier: 'private' }, 'out-file-required')
    const out = secret('v1.private.json')
    const priv = await officer('registrant', { ...intake(), registrant: v1, tier: 'private', outFile: out })
    expect(priv.outFile).to.equal(out)
    expect(mode(out)).to.equal(0o600)
    const hist = await officer('access-history', { ...intake(), registrant: v1 })
    // One event when the officer could open the sealed private tier (it names the revealed fields).
    expect((hist.events as unknown[]).length).to.equal(Number(priv.fieldsRecorded) > 0 ? 1 : 0)
    const assoc = await officer('associations', { ...intake(), registrant: v1 })
    expect((assoc.associations as unknown[]).length).to.equal(1)
    await officer('attestation-challenges', { ...intake(), registrant: v1 })
  })

  it('set-registrant-status suspends and reinstates v3, refusing a no-op transition', async () => {
    const v3 = setup.registrantIds.v3!
    await officerRefused('set-registrant-status', { ...intake(), registrant: v3, action: 'reinstate', tokenFile: tok() }, 'no-op-transition')
    const s = await officer('set-registrant-status', { ...intake(), registrant: v3, action: 'suspend', tokenFile: tok() })
    expect(s.status).to.equal('s')
    const r = await officer('set-registrant-status', { ...intake(), registrant: v3, action: 'reinstate', tokenFile: tok() })
    expect(r.status).to.equal('a')
  })

  // ---------------------------------------------------------------------------------------------
  // VT-D: continuity (v1's registration moves to a new device v4)

  let v4Dir = ''
  it('v1 writes its registration code; a new device v4 joins and re-associates with it; the officer approves; v1 is retired', async function () {
    this.timeout(2_400_000)
    const codeFile = secret('v1.registration-code')
    const c = await okAt(rig.peerDir('v1'), 'voter', 'registration-code', { network: H, codeFile, tokenFile: rig.tokens.v1 })
    expect(c.available, JSON.stringify(c)).to.equal(true)
    expect(mode(codeFile)).to.equal(0o600)
    // a fourth voter device in the same party
    v4Dir = join(dirname(rig.peerDir('v1')), 'v4')
    const v4Token = secret('v4.token')
    writeApprovalTokenFile(v4Token)
    const d = await startDaemon({ role: 'voter', peerDir: v4Dir, relayEnvPath: rig.relay.relayEnvPath, party: rig.party, logDir: rig.logsDir })
    extra.push(d)
    expect(d.ready, `v4 boot: ${d.bootFailedToken ?? ''}`).to.equal(true)
    const joinCode = secret('v4.join-code')
    const joinFp = secret('v4.join-fp')
    await officer('mint', { networkHash: H, codeFile: joinCode, fingerprintFile: joinFp })
    await okAt(v4Dir, 'voter', 'join', { codeFile: joinCode, expectFingerprintFile: joinFp, tokenFile: v4Token }, 900_000)
    const sent = await okAt(v4Dir, 'voter', 'reassociate', { network: H, codeFile, tokenFile: v4Token }, 900_000)
    const requestId = String(sent.requestId)
    expect(sent.evidence).to.equal('code')
    // the officer picks the request up, answers flow through the challenge, then the officer approves
    const pending = await until('the request on the officer', async () => {
      await peerSync()
      return officer('reassociations', intake())
    }, (v) => (v.pending as Array<{ requestId: string }>).some((p) => p.requestId === requestId))
    const row = (pending.pending as Array<{ requestId: string, evidence: string, approvable: boolean }>).find((p) => p.requestId === requestId)!
    expect(row.evidence).to.equal('code-matched')
    expect(row.approvable).to.equal(true)
    const review = await officer('reassociation-review', { ...intake(), request: requestId })
    expect(review.registrantId).to.equal(setup.registrantIds.v1)
    const decided = await officer('approve-reassociation', { ...intake(), request: requestId, tokenFile: tok() })
    expect(decided.decision).to.equal('approve')
    const progress = await until('v4 approved', async () => {
      await peerSync()
      return okAt(v4Dir, 'voter', 'reassociate-advance', { network: H, request: requestId, tokenFile: v4Token }, 900_000)
    }, (v) => (v.progress as { kind: string }).kind === 'approved')
    expect((progress.progress as { kind: string }).kind).to.equal('approved')
    const status = await okAt(v4Dir, 'voter', 'reassociation-status', { network: H })
    expect(status.kind).to.equal('approved')
    const retired = await until('v1 retired', () => okAt(rig.peerDir('v1'), 'voter', 'device-retired', { network: H }), (v) => v.retired === true)
    expect(retired.retired).to.equal(true)
    const notRetired = await okAt(rig.peerDir('v2'), 'voter', 'device-retired', { network: H })
    expect(notRetired.retired).to.equal(false)
  })

  // Schema version 7 (doc/design/automatic-device-approvals.md): with the intake policy automatic and
  // this daemon serving the authority with its own key, a code-matched device change is approved by
  // `serving-pass` alone: no officer approval, no approval token.
  it('automatic route: the officer sets automatic and serves with its key; v5 re-associates with v2\'s code; serving-pass approves it', async function () {
    this.timeout(2_400_000)
    const set = await officer('set-reassociation-mode', { ...intake(), mode: 'automatic', tokenFile: tok() })
    expect(set.outcome).to.equal('saved')
    expect(set.reassociationMode).to.equal('automatic')
    await officerRefused('set-reassociation-mode', { ...intake(), mode: 'sometimes', tokenFile: tok() }, 'mode-invalid')
    const listed = await officer('served-authorities', { network: H })
    const mine = (listed.authorities as Array<{ id8: string, serving: boolean }>)[0]!
    if (mine.serving) await officer('unserve-authority', { network: H, authority: mine.id8, tokenFile: tok() })
    const served = await officer('serve-authority', { network: H, authority: mine.id8, approveDeviceChanges: 'true', tokenFile: tok() })
    expect(served.approvesDeviceChanges).to.equal(true)
    const after = await officer('served-authorities', { network: H })
    expect((after.authorities as Array<{ id8: string, approvesDeviceChanges: boolean }>).find((r) => r.id8 === mine.id8)?.approvesDeviceChanges).to.equal(true)

    const codeFile = secret('v2.registration-code')
    const c = await okAt(rig.peerDir('v2'), 'voter', 'registration-code', { network: H, codeFile, tokenFile: rig.tokens.v2 })
    expect(c.available, JSON.stringify(c)).to.equal(true)
    const v5Dir = join(dirname(rig.peerDir('v1')), 'v5')
    const v5Token = secret('v5.token')
    writeApprovalTokenFile(v5Token)
    const d = await startDaemon({ role: 'voter', peerDir: v5Dir, relayEnvPath: rig.relay.relayEnvPath, party: rig.party, logDir: rig.logsDir })
    extra.push(d)
    expect(d.ready, `v5 boot: ${d.bootFailedToken ?? ''}`).to.equal(true)
    const joinCode = secret('v5.join-code')
    const joinFp = secret('v5.join-fp')
    await officer('mint', { networkHash: H, codeFile: joinCode, fingerprintFile: joinFp })
    await okAt(v5Dir, 'voter', 'join', { codeFile: joinCode, expectFingerprintFile: joinFp, tokenFile: v5Token }, 900_000)
    const sent = await okAt(v5Dir, 'voter', 'reassociate', { network: H, codeFile, tokenFile: v5Token }, 900_000)
    const requestId = String(sent.requestId)
    // Only serving-pass acts on the officer side: it imports the request and the answer itself.
    const passes: Array<Record<string, unknown>> = []
    const progress = await until('v5 approved by the serving daemon', async () => {
      const pass = await officer('serving-pass', intake(), 300_000)
      expect(pass.errors).to.be.a('number')
      passes.push(pass)
      const advanced = await okAt(v5Dir, 'voter', 'reassociate-advance', { network: H, request: requestId, tokenFile: v5Token }, 900_000)
      // on a timeout the message carries the voter's view and the passes that did something (counts only)
      return { ...advanced, progress: advanced.progress, passes: passes.filter((p) => Number(p.imported) + Number(p.errors) + Number(p.challengesIssued) + Number(p.associated) + Number(p.rejected) + Number(p.awaitingReview) > 0 || p.passRan !== true).slice(-6), lastPass: pass }
    }, (v) => (v.progress as { kind: string }).kind === 'approved')
    expect((progress.progress as { kind: string }).kind).to.equal('approved')
    const retired = await until('v2 retired', () => okAt(rig.peerDir('v2'), 'voter', 'device-retired', { network: H }), (v) => v.retired === true)
    expect(retired.retired).to.equal(true)
    v2Holder = { dir: v5Dir, token: v5Token }
    // back to the manual default for the cases after this one
    await officer('set-reassociation-mode', { ...intake(), mode: 'manual', tokenFile: tok() })
    await officer('unserve-authority', { network: H, authority: mine.id8, tokenFile: tok() })
  })

  // ---------------------------------------------------------------------------------------------
  // VT-F: dashboard, stats, owners, bridge

  it('network-stats, transparency-stats and owners read; owner-key writes the key 0600', async () => {
    const s = await officer('network-stats', { network: H })
    expect(typeof s.estimatedNodes).to.equal('number')
    await officer('transparency-stats', { network: H })
    const o = await officer('owners')
    expect(o.thisPeerIsOwner).to.equal(true)
    expect((o.owners as Array<{ block: string | null }>)[0]!.block).to.equal('last-owner')
    const k = secret('owner.key')
    await officer('owner-key', { keyFile: k })
    expect(mode(k)).to.equal(0o600)
    await officerRefused('remove-owner', { owner: readFileSync(k, 'utf8').trim().slice(-8) }, 'remove-owner-last-owner')
  })

  it('a dashboard code is listed as waiting and revoke-browser leaves it removal-pending or removed', async () => {
    const codeFile = secret('dash.code')
    await officer('dashboard-code', { networkHash: H, codeFile, tokenFile: tok() })
    const list = await officer('paired-browsers', { network: H })
    const row = (list.browsers as Array<{ nonce: string, state: string }>)[0]!
    expect(row.state).to.equal('waiting')
    const r = await officer('revoke-browser', { network: H, nonce: row.nonce, tokenFile: tok() })
    expect(['removal-pending', 'removed']).to.include(r.outcome)
    const after = await officer('paired-browsers', { network: H })
    expect(['removal-pending', 'removed']).to.include((after.browsers as Array<{ nonce: string, state: string }>).find((b) => b.nonce === row.nonce)?.state)
  })

  it('bridge-config reads none; set-bridge-url saves an https URL and refuses http; bridge-sync fails without a bridge', async () => {
    const before = await officer('bridge-config', intake())
    expect(before.savedUrl).to.equal(null)
    await officerRefused('set-bridge-url', { ...intake(), url: 'http://bridge.invalid', tokenFile: tok() }, 'url-invalid')
    const saved = await officer('set-bridge-url', { ...intake(), url: 'https://bridge.invalid', tokenFile: tok() })
    expect(saved.outcome).to.equal('saved')
    const after = await officer('bridge-config', intake())
    expect(after.savedUrl).to.equal('https://bridge.invalid')
    const sync = await call(rig.peerDir('officer'), 'officer', 'bridge-sync', intake(), 120_000)
    expect(sync.status).to.equal(500)
    expect(String((sync.body.error as ErrorView).message)).to.include('registration bridge listing failed')
  })

  // ---------------------------------------------------------------------------------------------
  // VT-E: keys and founding bundle (last: they change the officer's signing key)

  it('founding bundle: export to a 0600 file, inspect it', async () => {
    const f = secret('founding.bundle')
    const fp = secret('founding.fingerprint')
    const r = await officer('export-founding-bundle', { network: H, bundleFile: f, fingerprintFile: fp, tokenFile: tok() })
    expect(mode(f)).to.equal(0o600)
    expect(mode(fp)).to.equal(0o600)
    expect(r.fingerprintFile).to.equal(fp)
    expect(r).to.not.have.property('fingerprint')
    const i = await officer('inspect-founding-bundle', { bundleFile: f })
    expect(i.ok).to.not.equal(false)
  })

  it('user keys: add a recovery key, revise the name, replace the signing key under recovery, renew intake', async function () {
    this.timeout(1_200_000)
    const u0 = await officer('user', { network: H })
    expect((u0.keys as unknown[]).length).to.equal(1)
    await officer('add-key', { network: H, recovery: true, tokenFile: tok() })
    const u1 = await officer('user', { network: H })
    expect((u1.keys as Array<{ recovery: boolean }>).filter((k) => k.recovery).length).to.equal(1)
    await officer('revise-user', { network: H, name: 'Officer Revised', tokenFile: tok() })
    const u2 = await officer('user', { network: H })
    expect(u2.name).to.equal('Officer Revised')
    const rep = await officer('replace-signing-key', { ...intake(), tokenFile: tok() })
    expect(rep.signingKey).to.not.equal(rep.replaced)
    const u3 = await officer('user', { network: H })
    const keys = u3.keys as Array<{ key8: string, signing: boolean, recovery: boolean }>
    expect(keys.find((k) => k.signing)?.key8).to.equal(rep.signingKey)
    expect(keys.some((k) => k.key8 === rep.replaced)).to.equal(false)
    // the replaced key still signs a later officer write
    const after = await officer('elections', { network: H })
    expect(after.current).to.be.an('array')
    await officer('add-key', { network: H, tokenFile: tok() })
    const u4 = await officer('user', { network: H })
    const extraKey = (u4.keys as Array<{ key8: string, signing: boolean, recovery: boolean }>).find((k) => !k.signing && !k.recovery)!
    await officer('revoke-key', { network: H, key: extraKey.key8, tokenFile: tok() })
    await officerRefused('revoke-key', { network: H, key: rep.signingKey, tokenFile: tok() }, 'key-is-signing-key')
    console.log(`      intake renewal: ${String(rep.intakeRenewal)}`)
  })

  // ---------------------------------------------------------------------------------------------
  // receipt and eligibility (v2, once voting opens)

  it('v2 is eligible once voting opens; after a cast its receipt is revealed into a 0600 file', async function () {
    this.timeout(2_400_000)
    const wait = setup.votingStartsAt - Date.now() + 5_000
    if (wait > 0) await sleep(wait)
    // v2's registration votes from the device that holds it now (v5 after the automatic route retired v2)
    const holder = v2Holder ?? { dir: rig.peerDir('v2'), token: rig.tokens.v2 }
    const e = await okAt(holder.dir, 'voter', 'eligibility', { network: H, tokenFile: holder.token })
    expect(e.eligible, JSON.stringify(e)).to.equal(true)
    await okAt(holder.dir, 'voter', 'cast', { network: H, election: setup.electionId, choiceIndex: '0', tokenFile: holder.token }, 900_000)
    const out = secret('v2.receipt.json')
    const r = await okAt(holder.dir, 'voter', 'receipt', { network: H, election: setup.electionId, outFile: out, tokenFile: holder.token })
    expect(r.reveal).to.equal('ok')
    expect(mode(out)).to.equal(0o600)
    const none = await okAt(rig.peerDir('v3'), 'voter', 'receipt', { network: H, election: setup.electionId, outFile: secret('v3.receipt.json'), tokenFile: rig.tokens.v3 })
    expect(none.state).to.equal('none')
    expect(existsSync(secret('v3.receipt.json'))).to.equal(false)
  })

  it('no daemon output holds a secret', () => {
    for (const f of ['v1.registration-code', 'v1.private.json', 'owner.key', 'founding.bundle', 'founding.fingerprint', 'v2.receipt.json']) {
      const p = secret(f)
      if (existsSync(p)) rig.registry.add(readFileSync(p, 'utf8').trim(), { windows: f.endsWith('.code') || f.endsWith('-code') })
    }
    const scan = rig.scanOutputs()
    console.log(`      scan files=${scan.files} whole=${scan.whole} windows=${scan.windows}`)
    expect(scan.whole).to.equal(0)
    expect(scan.windows).to.equal(0)
  })
})
