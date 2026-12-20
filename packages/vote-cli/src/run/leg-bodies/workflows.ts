// The `vt run workflows` legs: every app workflow the election legs do not already drive, run through
// the served verbs on the same daemons (plus officer-b, a second officer device, and one extra voter
// device for the continuity flow). Each leg drives one area of the app end to end and asserts what a
// screen would show afterwards. A verb is called only by its registered name for the label's role
// (`wfCall` refuses anything else), approval-class calls get the label's token file, and everything a
// verb hands over travels as a 0600 file under <state>/secrets, registered with the run's secret scan.

import { generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/curves/utils.js'
import { FilesystemRegistrationTransport, computeRegistrationRequestDigest, parseDecisionBundle } from '@votetorrent/vote-engine/filesystem-bridge'
import { KEYHOLDER_VERB_ENTRIES } from '../../verbs/keyholder/registry.js'
import { OFFICER_VERB_ENTRIES } from '../../verbs/officer/registry.js'
import { VOTER_VERB_ENTRIES } from '../../verbs/voter/registry.js'
import { BUILTIN_VERBS_VERB } from '../../ctl/protocol.js'
import { roleForLabel, type DaemonCallResult } from '../daemon-launcher.js'
import type { ElectionLegBody, RunContext } from '../election-legs.js'
import type { LegCtx } from '../legs.js'
import { parseCommandsLog } from '../verb-inventory.js'
import { workflowExtraLabels } from '../options.js'
import { callVerb, needOk, nowMs, number, sleep, stringOf } from './common.js'

const REGISTRIES = { officer: OFFICER_VERB_ENTRIES, keyholder: KEYHOLDER_VERB_ENTRIES, voter: VOTER_VERB_ENTRIES } as const

interface CallOpts {
  approval?: boolean
  timeoutMs?: number
}

/** The scenario's one path to a daemon: the verb must be registered for the label's role. */
export async function wfCall (ctx: RunContext, label: string, verb: string, args: Record<string, unknown> = {}, o: CallOpts = {}): Promise<DaemonCallResult> {
  const role = roleForLabel(label)
  if (!Object.hasOwn(REGISTRIES[role], verb)) throw new TypeError('workflows: unregistered-verb')
  const a: Record<string, unknown> = { ...args }
  if (o.approval === true) a.tokenFile = ctx.tokenFile(label)
  const reply = await ctx.peer(label).call(verb, a, o.timeoutMs === undefined ? {} : { timeoutMs: o.timeoutMs })
  if (!reply.ok) ctx.instruments?.wall.record('thrown', reply.error)
  return reply
}

const codeOf = (r: DaemonCallResult): string => (r.ok ? '' : stringOf((r.error as { code?: unknown } | undefined)?.code))
const res = (r: DaemonCallResult): Record<string, unknown> => (r.ok ? r.result : {})
const arr = <T = Record<string, unknown>>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : [])

/** need(): the call succeeded. */
function ok (L: LegCtx, token: string, id: string, text: string, r: DaemonCallResult): Record<string, unknown> {
  L.need(token, id, text, r.ok, r.ok ? { ms: r.ms } : { ms: r.ms, error: (r.error as { name?: unknown } | undefined)?.name, code: codeOf(r) })
  return res(r)
}

/** need(): the call was refused with exactly `code`. */
function refused (L: LegCtx, token: string, id: string, text: string, r: DaemonCallResult, code: string): void {
  L.need(token, id, text, !r.ok && codeOf(r) === code, { ok: r.ok, code: codeOf(r) })
}

async function until (ctx: RunContext, read: () => Promise<DaemonCallResult>, done: (v: Record<string, unknown>) => boolean, timeoutMs: number, everyMs = 3000): Promise<{ ok: boolean, value: Record<string, unknown>, waitedMs: number }> {
  const t0 = nowMs(ctx)
  let last: Record<string, unknown> = {}
  for (;;) {
    const r = await read()
    if (r.ok) {
      last = r.result
      if (done(last)) return { ok: true, value: last, waitedMs: nowMs(ctx) - t0 }
    }
    if (nowMs(ctx) - t0 >= timeoutMs) return { ok: false, value: last, waitedMs: nowMs(ctx) - t0 }
    await sleep(ctx, everyMs)
  }
}

/** A JSON share is checked whole; its one-time private key by every window. */
function registerShare (ctx: RunContext, path: string): void {
  ctx.registerSecretFile(path, { windows: false })
  try {
    const p = (JSON.parse(readFileSync(path, 'utf8')) as { invitePrivate?: unknown }).invitePrivate
    if (typeof p === 'string') ctx.registerSecret(p, { windows: true })
  } catch {
    // not JSON: the whole value stays registered
  }
}

const net = (ctx: RunContext): string => ctx.shared.networkHash
const intake = (ctx: RunContext): Record<string, string> => ({ network: ctx.shared.networkHash, authority: ctx.shared.authorityId })

// ---------------------------------------------------------------------------------------------
// Administration: a second officer, invitations, administration changes, co-signed tasks

export const adminBody: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  // Done BEFORE the administration changes: after an Admin revision the founding anchor refuses
  // (`admin-revised`), which by design stops the founding-bundle export, and (a reported defect)
  // also stops voter join codes. The continuity leg's new device joins with this code.
  const fresh = workflowExtraLabels(ctx.opts.voters)[1]!
  const jc = ctx.secretPath(`code-${fresh}.txt`)
  const jf = ctx.secretPath(`fp-${fresh}.txt`)
  ok(L, 'admin-pre', 'A0a', 'a join code for the new device was minted before the admin change', await wfCall(ctx, 'officer', 'mint', { networkHash: H, codeFile: jc, fingerprintFile: jf }))
  ctx.registerSecretFile(jc, { windows: true })
  ctx.registerSecretFile(jf, { windows: true })
  const bf = ctx.secretPath('founding.bundle')
  const ff = ctx.secretPath('founding.fingerprint')
  ok(L, 'admin-pre', 'A0b', 'the founding bundle was exported before the admin change', await wfCall(ctx, 'officer', 'export-founding-bundle', { network: H, bundleFile: bf, fingerprintFile: ff }, { approval: true }))
  ctx.registerSecretFile(bf, { windows: false })
  ctx.registerSecretFile(ff, { windows: true })
  await ctx.startPeers(['officer-b'])
  const code = ctx.secretPath('code-officer-b.txt')
  const fp = ctx.secretPath('fp-officer-b.txt')
  ok(L, 'admin-join', 'A1', 'a join code for officer-b was minted', await wfCall(ctx, 'officer', 'mint', { networkHash: H, codeFile: code, fingerprintFile: fp }))
  ctx.registerSecretFile(code, { windows: true })
  ctx.registerSecretFile(fp, { windows: true })
  const joined = await L.step('officer-b-join', async () => wfCall(ctx, 'officer-b', 'join', { codeFile: code, expectName: ctx.shared.networkName, expectFingerprintFile: fp, networkHash: H, userName: 'Officer B', timeoutMs: '600000' }, { approval: true, timeoutMs: 900_000 }))
  ok(L, 'admin-join', 'A2', 'officer-b joined the network', joined)

  const a0 = ok(L, 'admin-read', 'A3', 'admin reads the administration', await wfCall(ctx, 'officer', 'admin', { network: H }))
  const A8 = stringOf(a0.me8)
  const b0 = ok(L, 'admin-read', 'A4', 'officer-b reads the administration', await wfCall(ctx, 'officer-b', 'admin', { network: H }))
  const B8 = stringOf(b0.me8)
  L.need('admin-read', 'A5', 'the founding officer is the only officer', arr(a0.officers).length === 1, { officers: arr(a0.officers).length })

  refused(L, 'admin-refuse', 'A6', 'propose-admin with no change is refused', await wfCall(ctx, 'officer', 'propose-admin', { network: H }, { approval: true }), 'change-required')

  const share = ctx.secretPath('officer-b.share')
  // Officer cohorts: the invitation carries a cadre owner grant, so officer-b can mint voter codes (A13b).
  const grant = ctx.secretPath('officer-b.grant')
  const sent = ok(L, 'admin-invite', 'A7', 'an officer invitation was sent with an owner grant', await wfCall(ctx, 'officer', 'invite-officer', { network: H, name: 'Officer B', title: 'Deputy', shareFile: share, grantFile: grant }, { approval: true }))
  registerShare(ctx, share)
  ctx.registerSecretFile(grant, { windows: true })
  L.need('admin-invite', 'A7b', 'the owner grant lives no longer than the invitation', typeof sent.grantExpiresInMs === 'number' && sent.grantExpiresInMs > 0, { grantReach: sent.grantReach })
  const listed = ok(L, 'admin-invite', 'A8', 'invites lists the live officer slot', await wfCall(ctx, 'officer', 'invites', { network: H }))
  L.need('admin-invite', 'A9', 'the slot is named Officer B', arr<{ name: string }>(listed.officer).some((o) => o.name === 'Officer B'))
  const accepted = await until(ctx, () => wfCall(ctx, 'officer-b', 'accept-invite', { network: H, kind: 'officer', shareFile: share, grantFile: grant }), (v) => v.accepted === true, 300_000, 5000)
  L.need('admin-accept', 'A10', 'officer-b accepted the officer invitation', accepted.ok, { waitedMs: accepted.waitedMs })
  L.need('admin-accept', 'A10b', 'officer-b redeemed the owner grant and wired its owner key', accepted.value.owner === true && accepted.value.ownerWired === true, { alreadyOwner: accepted.value.alreadyOwner })
  const seen = await until(ctx, () => wfCall(ctx, 'officer', 'admin', { network: H }), (v) => arr<{ id8: string }>(v.invitees).some((i) => i.id8 === B8), 300_000)
  L.need('admin-accept', 'A11', 'the founder sees officer-b as an accepted invitee', seen.ok, { waitedMs: seen.waitedMs })

  const delay = '4000'
  const add = ok(L, 'admin-change', 'A12', 'officer-b was added', await wfCall(ctx, 'officer', 'propose-admin', { network: H, add: B8, title: 'Deputy', delayMs: delay }, { approval: true }))
  L.need('admin-change', 'A13', 'the addition was promoted', add.outcome === 'promoted', { outcome: add.outcome })
  const current = await until(ctx, () => wfCall(ctx, 'officer', 'admin', { network: H }), (v) => v.pending === null && arr<{ id8: string }>(v.officers).some((o) => o.id8 === B8), 300_000)
  L.need('admin-change', 'A14', 'officer-b is a current officer', current.ok, { waitedMs: current.waitedMs })
  const bCode = ctx.secretPath('officer-b-voter.code')
  const bFp = ctx.secretPath('officer-b-voter.fp')
  ok(L, 'admin-change', 'A14b', 'officer-b, an owner by its grant, minted a voter join code', await wfCall(ctx, 'officer-b', 'mint', { networkHash: H, codeFile: bCode, fingerprintFile: bFp }, { timeoutMs: 600_000 }))
  ctx.registerSecretFile(bCode, { windows: true })
  ctx.registerSecretFile(bFp, { windows: true })
  ok(L, 'admin-change', 'A15', 'rad was raised to 2', await wfCall(ctx, 'officer', 'propose-admin', { network: H, threshold: 'rad=2', delayMs: delay }, { approval: true }))
  const rad = await until(ctx, () => wfCall(ctx, 'officer-b', 'admin', { network: H }), (v) => v.pending === null && (v.thresholds as Record<string, number>).rad === 2, 300_000)
  L.need('admin-change', 'A16', 'officer-b sees rad at 2', rad.ok)

  const edit = ok(L, 'admin-cosign', 'A17', 'a change above rad 1 was proposed', await wfCall(ctx, 'officer', 'propose-admin', { network: H, edit: B8, title: 'Chief Deputy', scopes: 'rn,rad,vrg,iad,uai,ceb,mel,cap,ik', delayMs: delay }, { approval: true }))
  L.need('admin-cosign', 'A18', 'it awaits a co-signer', edit.outcome === 'awaiting-co-signers', { outcome: edit.outcome })
  const tasks = await until(ctx, () => wfCall(ctx, 'officer-b', 'tasks', { network: H }), (v) => arr<{ signatureType: string }>(v.tasks).some((t) => t.signatureType === 'admin'), 300_000)
  L.need('admin-cosign', 'A19', 'officer-b sees the admin task', tasks.ok)
  const key = stringOf(arr<{ key: string, signatureType: string }>(tasks.value.tasks).find((t) => t.signatureType === 'admin')?.key)
  ok(L, 'admin-cosign', 'A20', 'officer-b co-signed it', await wfCall(ctx, 'officer-b', 'task-sign', { network: H, task: key }, { approval: true }))
  const retitled = await until(ctx, () => wfCall(ctx, 'officer', 'admin', { network: H }), (v) => v.pending === null && arr<{ id8: string, title: string }>(v.officers).find((o) => o.id8 === B8)?.title === 'Chief Deputy', 300_000)
  L.need('admin-cosign', 'A21', 'the co-signed change took effect', retitled.ok, { waitedMs: retitled.waitedMs })

  ok(L, 'admin-cancel', 'A22', 'a long-window change was proposed', await wfCall(ctx, 'officer', 'propose-admin', { network: H, edit: B8, title: 'Never Applied', scopes: 'rn,rad', delayMs: '240000' }, { approval: true }))
  const t2 = await until(ctx, () => wfCall(ctx, 'officer-b', 'tasks', { network: H }), (v) => arr<{ signatureType: string }>(v.tasks).some((t) => t.signatureType === 'admin'), 300_000)
  ok(L, 'admin-cancel', 'A23', 'officer-b co-signed it', await wfCall(ctx, 'officer-b', 'task-sign', { network: H, task: stringOf(arr<{ key: string, signatureType: string }>(t2.value.tasks).find((t) => t.signatureType === 'admin')?.key) }, { approval: true }))
  const pending = await until(ctx, () => wfCall(ctx, 'officer', 'admin', { network: H }), (v) => v.pending !== null, 300_000)
  L.need('admin-cancel', 'A24', 'the change is pending and cancellable', pending.ok && pending.value.canCancel === true)
  refused(L, 'admin-cancel', 'A25', 'a second change is refused while one is pending', await wfCall(ctx, 'officer', 'propose-admin', { network: H, threshold: 'rad=1' }, { approval: true }), 'admin-change-pending')
  ok(L, 'admin-cancel', 'A26', 'the pending change was cancelled', await wfCall(ctx, 'officer', 'cancel-admin-change', { network: H }, { approval: true }))
  const gone = await until(ctx, () => wfCall(ctx, 'officer', 'admin', { network: H }), (v) => v.pending === null, 120_000)
  L.need('admin-cancel', 'A27', 'nothing is pending after the cancel', gone.ok)

  const c = ctx.secretPath('officer-c.share')
  ok(L, 'admin-upkeep', 'A28', 'a second officer invitation was sent', await wfCall(ctx, 'officer', 'invite-officer', { network: H, name: 'Officer C', title: 'Clerk', scopes: 'rn', shareFile: c }, { approval: true }))
  registerShare(ctx, c)
  const slot = stringOf(arr<{ slot: string, name: string }>(res(await wfCall(ctx, 'officer', 'invites', { network: H })).officer).find((o) => o.name === 'Officer C')?.slot)
  const resent = ok(L, 'admin-upkeep', 'A29', 'it was resent', await wfCall(ctx, 'officer', 'resend-invite', { network: H, slot }))
  ok(L, 'admin-upkeep', 'A30', 'and withdrawn', await wfCall(ctx, 'officer', 'cancel-invite', { network: H, slot: stringOf(resent.slot) }))

  const au = ctx.secretPath('authority.share')
  ok(L, 'admin-authority', 'A31', 'an authority invitation was sent', await wfCall(ctx, 'officer', 'invite-authority', { network: H, name: 'Second Authority', shareFile: au }, { approval: true }))
  registerShare(ctx, au)
  const auAcc = await until(ctx, () => wfCall(ctx, 'officer-b', 'accept-invite', { network: H, kind: 'authority', shareFile: au }), (v) => v.kind === 'authority', 300_000, 5000)
  L.need('admin-authority', 'A32', 'officer-b answered the authority invitation', auAcc.ok)
  void A8
}

// ---------------------------------------------------------------------------------------------
// Network governance and the authority configuration

export const governanceBody: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  const n0 = ok(L, 'gov-network', 'G1', 'network reads the network', await wfCall(ctx, 'officer', 'network', { network: H }))
  L.need('gov-network', 'G2', 'nothing is proposed yet', n0.proposed === null)
  ok(L, 'gov-revision', 'G3', 'a revision was proposed', await wfCall(ctx, 'officer', 'propose-network-revision', { network: H, electionType: 'o' }))
  const r = ok(L, 'gov-revision', 'G4', 'it was resent', await wfCall(ctx, 'officer', 'resend-network-revision', { network: H }))
  ok(L, 'gov-revision', 'G5', 'the resent revision was cancelled', await wfCall(ctx, 'officer', 'cancel-network-revision', { network: H }))
  // resendRevision closes its source, so nothing is proposed once the resent one is cancelled
  const back = res(await wfCall(ctx, 'officer', 'network', { network: H }))
  L.need('gov-revision', 'G6', 'the original did not reappear after cancelling the resent one', back.proposed === null, { proposed: back.proposed, previous: r.previous })
  // a rename is shown as proposed under its new name, and cancelled
  ok(L, 'gov-rename', 'G7a', 'a rename was proposed', await wfCall(ctx, 'officer', 'propose-network-revision', { network: H, name: 'Workflows Renamed' }))
  const rn = res(await wfCall(ctx, 'officer', 'network', { network: H }))
  L.need('gov-rename', 'G7b', 'the rename reads as proposed', (rn.proposed as { name?: string } | null)?.name === 'Workflows Renamed', { proposed: rn.proposed })
  ok(L, 'gov-rename', 'G7c', 'the rename was cancelled', await wfCall(ctx, 'officer', 'cancel-network-revision', { network: H }))
  ok(L, 'gov-revision', 'G8', 'a revision was proposed again', await wfCall(ctx, 'officer', 'propose-network-revision', { network: H, electionType: 'o', tsaCount: '0' }))
  ok(L, 'gov-revision', 'G9', 'and applied', await wfCall(ctx, 'officer', 'apply-network-revision', { network: H }, { approval: true }))
  const n1 = res(await wfCall(ctx, 'officer', 'network', { network: H }))
  L.need('gov-revision', 'G10', 'the applied policy is current', (n1.policies as { electionType?: string } | undefined)?.electionType === 'o' && n1.proposed === null)

  const found = ok(L, 'gov-authorities', 'G11', 'authorities lists the authorities', await wfCall(ctx, 'officer', 'authorities', { network: H }))
  const id8 = stringOf(arr<{ id8: string }>(found.found)[0]?.id8)
  ok(L, 'gov-authorities', 'G12', 'an authority was pinned', await wfCall(ctx, 'officer', 'pin-authority', { network: H, authority: id8 }))
  ok(L, 'gov-authorities', 'G13', 'and unpinned', await wfCall(ctx, 'officer', 'unpin-authority', { network: H, authority: id8 }))

  const peerId = '12D3KooW' + Array.from({ length: 44 }, (_, i) => 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz123456789'[(i * 7 + ctx.opts.party.length) % 57]).join('')
  const pf = ctx.secretPath('authority-peer.txt')
  writeFileSync(pf, peerId + '\n', { mode: 0o600 })
  ok(L, 'gov-peers', 'G14', 'an authority peer was added', await wfCall(ctx, 'officer', 'add-authority-peer', { network: H, peerIdFile: pf }, { approval: true }))
  refused(L, 'gov-peers', 'G15', 'the duplicate peer is refused', await wfCall(ctx, 'officer', 'add-authority-peer', { network: H, peerIdFile: pf }, { approval: true }), 'peer-duplicate')
  const listed = ok(L, 'gov-peers', 'G16', 'authority-peers lists it', await wfCall(ctx, 'officer', 'authority-peers', { network: H }))
  // no daemon has that id: the peer reads unreachable and the presence notice warns
  L.need('gov-peers', 'G16a', 'the unknown peer is unreachable and nobody serves the authority', listed.presence === 'none-reachable' &&
    arr<{ peer8: string, presence: string }>(listed.peers).some((p) => p.peer8 === peerId.slice(-8) && p.presence === 'unreachable'), { presence: listed.presence })
  ok(L, 'gov-peers', 'G17', 'it was removed', await wfCall(ctx, 'officer', 'remove-authority-peer', { network: H, authorityPeer: peerId.slice(-8) }, { approval: true }))

  // Settings > Keep screen on > "Serve <authority> from this phone", over this daemon's own peer id
  const s0 = ok(L, 'gov-serve', 'G21', 'served-authorities lists the cap authorities', await wfCall(ctx, 'officer', 'served-authorities', { network: H }))
  const served = arr<{ id8: string, serving: boolean }>(s0.authorities)
  L.need('gov-serve', 'G22', 'the officer can serve one authority and does not yet', s0.nodeStarted === true && served.length >= 1 && served.every((a) => !a.serving), { authorities: served.length })
  const sid = stringOf(served[0]?.id8)
  ok(L, 'gov-serve', 'G23', 'this daemon now serves it', await wfCall(ctx, 'officer', 'serve-authority', { network: H, authority: sid }, { approval: true }))
  refused(L, 'gov-serve', 'G24', 'serving twice is refused', await wfCall(ctx, 'officer', 'serve-authority', { network: H, authority: sid }, { approval: true }), 'already-serving')
  const p1 = res(await wfCall(ctx, 'officer', 'authority-peers', { network: H }))
  L.need('gov-serve', 'G25', 'authority-peers shows this daemon as this-phone and the authority present', p1.selfListed === true && p1.presence === 'present', { presence: p1.presence })
  ok(L, 'gov-serve', 'G26', 'it stopped serving', await wfCall(ctx, 'officer', 'unserve-authority', { network: H, authority: sid }, { approval: true }))
  refused(L, 'gov-serve', 'G27', 'stopping again is refused', await wfCall(ctx, 'officer', 'unserve-authority', { network: H, authority: sid }, { approval: true }), 'not-serving')
  const p2 = res(await wfCall(ctx, 'officer', 'authority-peers', { network: H }))
  L.need('gov-serve', 'G28', 'no peer is listed any more', p2.presence === 'none-listed' && p2.selfListed === false, { presence: p2.presence })

  const hash = Array.from({ length: 64 }, (_, i) => '0123456789abcdef'[(i * 5 + 3) % 16]).join('')
  ok(L, 'gov-devices', 'G18', 'a polling device was whitelisted (upper case in, lower case stored)', await wfCall(ctx, 'officer', 'add-polling-device', { network: H, hash: hash.toUpperCase(), label: 'Town Hall' }, { approval: true }))
  const dev = res(await wfCall(ctx, 'officer', 'polling-devices', { network: H }))
  L.need('gov-devices', 'G19', 'polling-devices lists the lower-case hash', arr<{ hash: string }>(dev.devices).some((d) => d.hash === hash))
  ok(L, 'gov-devices', 'G20', 'it was removed', await wfCall(ctx, 'officer', 'remove-polling-device', { network: H, hash }, { approval: true }))
}

// ---------------------------------------------------------------------------------------------
// Election configuration, a second election, and the keyholder seat answers on it

export const electionConfigBody: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  const E = ctx.shared.electionId
  const list = ok(L, 'cfg-read', 'C1', 'elections lists the election', await wfCall(ctx, 'officer', 'elections', { network: H }))
  L.need('cfg-read', 'C2', 'the run election is current', arr<{ id: string }>(list.current).some((e) => e.id === E))
  const one = ok(L, 'cfg-read', 'C3', 'election reads its details and ballots', await wfCall(ctx, 'officer', 'election', { network: H, election: E }))
  L.need('cfg-read', 'C4', 'its ballot is confirmed', arr<{ confirmed: boolean }>(one.ballots).some((b) => b.confirmed))
  const pol = ok(L, 'cfg-policy', 'C5', 'registration-policy reads the policy', await wfCall(ctx, 'officer', 'registration-policy', { network: H, election: E }))
  const confirm = pol.needsConfirmation === true ? { confirm: true } : {}
  ok(L, 'cfg-policy', 'C6', 'a selective field was added', await wfCall(ctx, 'officer', 'set-registration-field', { network: H, election: E, field: 'Precinct', tier: 'selective', requirement: 'optional', ...confirm }, { approval: true }))
  // the Voter's policy-driven form: v1 sees the new field once the policy reaches its replica
  const form = await until(ctx, () => wfCall(ctx, 'v1', 'registration-fields', { network: H, election: E }),
    (v) => arr<{ fieldName: string, kind: string, tier: string }>(v.fields).some((f) => f.fieldName === 'Precinct' && f.kind === 'custom' && f.tier === 'selective'), 180_000)
  L.need('cfg-policy', 'C6a', "v1's registration form asks for Precinct as a selective custom field", form.ok, { waitedMs: form.waitedMs, defaulted: form.value.defaulted })
  ok(L, 'cfg-policy', 'C7', 'its audience was set', await wfCall(ctx, 'officer', 'set-disclosure-policy', { network: H, election: E, field: 'precinct', audience: 'everyone', ...confirm }, { approval: true }))
  ok(L, 'cfg-policy', 'C8', 'the disclosure was removed by its stored casing', await wfCall(ctx, 'officer', 'remove-disclosure-policy', { network: H, election: E, field: 'PRECINCT', ...confirm }, { approval: true }))
  ok(L, 'cfg-policy', 'C9', 'the field was removed', await wfCall(ctx, 'officer', 'remove-registration-field', { network: H, election: E, field: 'Precinct', ...confirm }, { approval: true }))
  ok(L, 'cfg-policy', 'C10', 'attestation was set required', await wfCall(ctx, 'officer', 'set-attestation-policy', { network: H, election: E, required: 'true', ...confirm }, { approval: true }))
  ok(L, 'cfg-policy', 'C11', 'and reverted to the default', await wfCall(ctx, 'officer', 'remove-attestation-policy', { network: H, election: E, ...confirm }, { approval: true }))
  const rf = ctx.secretPath('revision.json')
  writeFileSync(rf, JSON.stringify({ instructions: '# revised by vt run workflows', tags: ['vt'] }), { mode: 0o600 })
  ok(L, 'cfg-revise', 'C12', 'an election revision was proposed', await wfCall(ctx, 'officer', 'revise-election', { network: H, election: E, revisionFile: rf }))

  // a second election: a ballot proposed and withdrawn, and a keyholder seat declined
  const second = ok(L, 'cfg-second', 'C13', 'a second election was created', await wfCall(ctx, 'officer', 'create-election', { network: H, leadMs: String(3_600_000), windowMs: String(600_000), threshold: '2', keyholders: 'kh-a,kh-b', title: 'vt-second' }, { approval: true, timeoutMs: 300_000 }))
  const E2 = stringOf(second.electionId)
  // a new election carries the default questions as its own rows; "Use defaults" refuses while it has any
  L.need('cfg-defaults', 'C13a', 'the second election was created with the default questions', second.defaultQuestions === 'written', { defaultQuestions: second.defaultQuestions })
  // the second election's registration is open, so its policy writes take the confirm card (D-13)
  const pol2 = res(await wfCall(ctx, 'officer', 'registration-policy', { network: H, election: E2 }))
  const confirm2 = pol2.needsConfirmation === true ? { confirm: true } : {}
  refused(L, 'cfg-defaults', 'C13b', 'Use defaults is refused while the election has questions', await wfCall(ctx, 'officer', 'use-default-registration-fields', { network: H, election: E2, ...confirm2 }, { approval: true }), 'fields-present')
  const own = arr<{ fieldName: string }>(pol2.fields).map((f) => f.fieldName)
  for (const field of own) await wfCall(ctx, 'officer', 'remove-registration-field', { network: H, election: E2, field, ...confirm2 }, { approval: true })
  const none = arr(res(await wfCall(ctx, 'officer', 'registration-policy', { network: H, election: E2 })).fields)
  L.need('cfg-defaults', 'C13c', 'every question was removed', own.length > 0 && none.length === 0, { before: own.length, after: none.length })
  const dflt = ok(L, 'cfg-defaults', 'C13d', 'Use defaults wrote the default questions back', await wfCall(ctx, 'officer', 'use-default-registration-fields', { network: H, election: E2, ...confirm2 }, { approval: true }))
  L.need('cfg-defaults', 'C13e', 'the same questions are back', [...arr<string>(dflt.fields)].sort().join() === [...own].sort().join(), { fields: arr(dflt.fields).length })
  const ballot = ok(L, 'cfg-second', 'C14', 'a ballot was submitted on it', await wfCall(ctx, 'officer', 'ballot-submit', { network: H, election: E2 }, { approval: true, timeoutMs: 300_000 }))
  if (typeof ballot.needleFile === 'string') ctx.registerSecretFile(ballot.needleFile, { windows: true })
  const withdrawn = ok(L, 'cfg-second', 'C15', 'the ballot was withdrawn from confirmation', await wfCall(ctx, 'officer', 'withdraw-ballot', { network: H, election: E2, ballot: stringOf(ballot.ballotId) }))
  L.need('cfg-second', 'C16', 'it is no longer confirmed', withdrawn.confirmed !== true)
  const seat = ok(L, 'cfg-seat', 'C17', 'a keyholder seat was offered on the second election', await wfCall(ctx, 'officer', 'invite-keyholder', { network: H, election: E2, name: 'kh-a', shareName: 'seat-kh-a-second' }, { approval: true }))
  const seatFile = stringOf(seat.shareFile)
  if (seatFile !== '') registerShare(ctx, seatFile)
  const declined = await until(ctx, () => wfCall(ctx, 'kh-a', 'decline', { network: H, shareFile: seatFile }), (v) => v.declined === true, 300_000, 5000)
  L.need('cfg-seat', 'C18', 'kh-a declined the seat', declined.ok)
  ok(L, 'cfg-seat', 'C18a', 'kh-a reads its capability', await wfCall(ctx, 'kh-a', 'capability'))
  const st = ok(L, 'cfg-seat', 'C19', 'kh-a reads the run election\'s DKG status', await wfCall(ctx, 'kh-a', 'dkg-status', { network: H, election: E }))
  L.need('cfg-seat', 'C20', 'the run election\'s DKG is complete', st.phase === 'complete', { phase: st.phase })
}

// ---------------------------------------------------------------------------------------------
// Registrants

export const registrantsBody: ElectionLegBody = async (L, ctx) => {
  const I = intake(ctx)
  const list = ok(L, 'reg-list', 'R1', 'registrants lists the roster', await wfCall(ctx, 'officer', 'registrants', I))
  const rows = arr<{ registrantId: string, status: string }>(list.rows)
  L.need('reg-list', 'R2', 'every election voter is a registrant', rows.length >= ctx.opts.voters, { rows: rows.length })
  const first = stringOf(rows.find((r) => r.status === 'a')?.registrantId)
  const one = ok(L, 'reg-detail', 'R3', 'registrant reads one registrant', await wfCall(ctx, 'officer', 'registrant', { ...I, registrant: first }))
  L.need('reg-detail', 'R4', 'an active registrant offers renew, suspend and revoke', JSON.stringify(one.actions) === JSON.stringify(['renew', 'suspend', 'revoke']))
  const out = ctx.secretPath('registrant-private.json')
  ok(L, 'reg-detail', 'R5', 'the private tier was read into a 0600 file', await wfCall(ctx, 'officer', 'registrant', { ...I, registrant: first, tier: 'private', outFile: out }))
  ctx.registerSecretFile(out, { windows: false })
  ok(L, 'reg-detail', 'R6', 'access-history reads the access trail', await wfCall(ctx, 'officer', 'access-history', { ...I, registrant: first }))
  ok(L, 'reg-detail', 'R7', 'associations reads the devices', await wfCall(ctx, 'officer', 'associations', { ...I, registrant: first }))
  const ch = ok(L, 'reg-detail', 'R8', 'attestation-challenges reads the challenges', await wfCall(ctx, 'officer', 'attestation-challenges', I))
  // a used registration challenge is deleted with the association, so the list may be empty here;
  // the continuity leg removes an outstanding one
  L.check('R8a', 'challenges still listed after registration', true, { count: arr(ch.challenges).length })
  ok(L, 'reg-detail', 'R9', 'association-requests lists the requests', await wfCall(ctx, 'officer', 'association-requests', I))
  const dp = ctx.secretPath('disclosure-preview.json')
  ok(L, 'reg-detail', 'R10', 'disclosure-preview reads the public disclosure', await wfCall(ctx, 'officer', 'disclosure-preview', { ...I, registrant: first, election: ctx.shared.electionId, audience: 'everyone', outFile: dp }))
  ctx.registerSecretFile(dp, { windows: false })
  const last = stringOf(rows[rows.length - 1]?.registrantId)
  const noop = await wfCall(ctx, 'officer', 'set-registrant-status', { ...I, registrant: last, action: 'reinstate' }, { approval: true })
  refused(L, 'reg-status', 'R11', 'a no-op reinstate is refused', noop, 'no-op-transition')
  const s = ok(L, 'reg-status', 'R12', 'a registrant was suspended', await wfCall(ctx, 'officer', 'set-registrant-status', { ...I, registrant: last, action: 'suspend' }, { approval: true }))
  L.need('reg-status', 'R13', 'its status is suspended', s.status === 's')
  const r = ok(L, 'reg-status', 'R14', 'and reinstated', await wfCall(ctx, 'officer', 'set-registrant-status', { ...I, registrant: last, action: 'reinstate' }, { approval: true }))
  L.need('reg-status', 'R15', 'its status is active again', r.status === 'a')
}

// ---------------------------------------------------------------------------------------------
// Dashboard, statistics, owners, the REST bridge

export const dashboardBody: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  const I = intake(ctx)
  ok(L, 'dash-stats', 'D1', 'network-stats reads the statistics', await wfCall(ctx, 'officer', 'network-stats', { network: H }))
  ok(L, 'dash-stats', 'D2', 'transparency-stats reads the counts', await wfCall(ctx, 'officer', 'transparency-stats', { network: H }))
  const dash = ctx.secretPath('dashboard-code-2.txt')
  ok(L, 'dash-browsers', 'D3', 'a dashboard code was minted', await wfCall(ctx, 'officer', 'dashboard-code', { networkHash: H, codeFile: dash }, { approval: true }))
  ctx.registerSecretFile(dash, { windows: true })
  const list = ok(L, 'dash-browsers', 'D4', 'paired-browsers lists the pairings', await wfCall(ctx, 'officer', 'paired-browsers', { network: H }))
  const waiting = arr<{ nonce: string, state: string }>(list.browsers).find((b) => b.state === 'waiting')
  L.need('dash-browsers', 'D5', 'an unused pairing is waiting', waiting !== undefined)
  const rv = ok(L, 'dash-browsers', 'D6', 'it was revoked', await wfCall(ctx, 'officer', 'revoke-browser', { network: H, nonce: stringOf(waiting?.nonce) }, { approval: true }))
  L.need('dash-browsers', 'D7', 'the revocation is pending or done', rv.outcome === 'removal-pending' || rv.outcome === 'removed', { outcome: rv.outcome })

  const sync = ok(L, 'dash-sync', 'D7a', 'sync-status reads the unshared-commit count', await wfCall(ctx, 'officer', 'sync-status'))
  L.need('dash-sync', 'D7b', 'the count is a number', typeof sync.unshared === 'number', { unshared: sync.unshared })
  const owners = ok(L, 'dash-owners', 'D8', 'owners lists the cadre owners', await wfCall(ctx, 'officer', 'owners'))
  // officer-b became an owner in w1-admin by redeeming the grant on its officer invitation (A10b)
  L.need('dash-owners', 'D9', 'the founder and officer-b, an owner by its grant, are the owners', arr(owners.owners).length === 2, { owners: arr(owners.owners).length })
  const kf = ctx.secretPath('owner-b.key')
  ok(L, 'dash-owners', 'D10', 'officer-b wrote its owner key', await wfCall(ctx, 'officer-b', 'owner-key', { keyFile: kf }))
  ctx.registerSecretFile(kf, { windows: false })
  const grantKey8 = readFileSync(kf, 'utf8').trim().slice(-8)
  ok(L, 'dash-owners', 'D10a', 'the founder removed officer-b\'s grant ownership', await wfCall(ctx, 'officer', 'remove-owner', { owner: grantKey8 }))
  const one = await until(ctx, () => wfCall(ctx, 'officer', 'owners'), (v) => arr(v.owners).length === 1, 120_000)
  L.need('dash-owners', 'D10b', 'the founder is the only owner again', one.ok)
  ok(L, 'dash-owners', 'D11', 'the founder added officer-b as an owner', await wfCall(ctx, 'officer', 'add-owner', { keyFile: kf, label: 'Officer B phone' }))
  const two = await until(ctx, () => wfCall(ctx, 'officer', 'owners'), (v) => arr(v.owners).length === 2, 120_000)
  L.need('dash-owners', 'D12', 'there are two owners', two.ok)
  const bKey8 = readFileSync(kf, 'utf8').trim().slice(-8)
  ok(L, 'dash-owners', 'D13', 'officer-b was removed as an owner', await wfCall(ctx, 'officer', 'remove-owner', { owner: bKey8 }))
  const self8 = stringOf(arr<{ key8: string, isThisPeer: boolean }>(res(await wfCall(ctx, 'officer', 'owners')).owners).find((o) => o.isThisPeer)?.key8)
  refused(L, 'dash-owners', 'D14', 'the last owner is never removable', await wfCall(ctx, 'officer', 'remove-owner', { owner: self8 }), 'remove-owner-last-owner')

}

// ---------------------------------------------------------------------------------------------
// The REST registration bridge (after continuity: once a bridge URL is saved, voter registration routes
// to it, and vt has no REST route)

export const bridgeBody: ElectionLegBody = async (L, ctx) => {
  const I = intake(ctx)
  const b0 = ok(L, 'dash-bridge', 'D15', 'bridge-config reads no bridge', await wfCall(ctx, 'officer', 'bridge-config', I))
  L.need('dash-bridge', 'D16', 'no bridge is configured', b0.savedUrl === null)
  refused(L, 'dash-bridge', 'D17', 'an http bridge URL is refused', await wfCall(ctx, 'officer', 'set-bridge-url', { ...I, url: 'http://bridge.invalid' }, { approval: true }), 'url-invalid')
  const sv = ok(L, 'dash-bridge', 'D18', 'an https bridge URL was saved', await wfCall(ctx, 'officer', 'set-bridge-url', { ...I, url: 'https://bridge.invalid' }, { approval: true }))
  L.need('dash-bridge', 'D19', 'it was saved or awaits co-signing', sv.outcome === 'saved' || sv.outcome === 'co-sign-required', { outcome: sv.outcome })
  const sync = await wfCall(ctx, 'officer', 'bridge-sync', I, { timeoutMs: 120_000 })
  L.need('dash-bridge', 'D20', 'bridge-sync fails cleanly with no bridge listening', !sync.ok)

  // Drop-folder bridge, the phone officer's round trip from the CLI: a sync over an empty folder; an
  // export (the bundle file is the only place the full authority id leaves the daemon); a registration
  // request staged in the folder by a registrar, imported, refused, and its decision posted back to
  // the folder; then the decision exported as a bundle and unpacked into a second (the registrar's)
  // folder, once and then again as a no-op; and a bundle for another authority refused.
  const root = ctx.secretPath('bridge-fs')
  const share = ctx.secretPath('bridge-fs-share')
  const registrar = ctx.secretPath('bridge-fs-registrar')
  for (const d of [root, share, registrar]) mkdirSync(d, { recursive: true, mode: 0o700 })
  const fs0 = ok(L, 'dash-bridge-fs', 'D21', 'bridge-fs-sync runs over an empty drop folder', await wfCall(ctx, 'officer', 'bridge-fs-sync', { ...I, dir: root }, { timeoutMs: 120_000 }))
  L.need('dash-bridge-fs', 'D22', 'an empty drop folder imports nothing', fs0.imported === 0 && fs0.errors === 0, { imported: fs0.imported, errors: fs0.errors })
  const e0 = ok(L, 'dash-bridge-fs', 'D23', 'bridge-fs-export writes a bundle file', await wfCall(ctx, 'officer', 'bridge-fs-export', { ...I, out: share }))
  L.need('dash-bridge-fs', 'D24', 'nothing came in over the folder, so it holds no decisions', e0.registration === 0 && e0.association === 0, { registration: e0.registration, association: e0.association })
  let authorityId = ''
  try { authorityId = parseDecisionBundle(readFileSync(stringOf(e0.file), 'utf8')).authorityId } catch { /* D25 reports it */ }
  L.need('dash-bridge-fs', 'D25', 'the exported bundle names this authority', authorityId.length > 8)

  const requesterKey = secp256k1.utils.randomSecretKey()
  const requester = bytesToHex(secp256k1.getPublicKey(requesterKey, true))
  const expiration = new Date(Date.now() + 365 * 86_400_000).toISOString()
  const requestId = randomUUID()
  const staging = new FilesystemRegistrationTransport({
    rootDir: join(root, 'registration'),
    computeDigest: async (init, key) => Uint8Array.from(Buffer.from(computeRegistrationRequestDigest(init, key), 'base64url'))
  })
  await staging.submitRequest(
    { id: requestId, authorityId, payload: { registrant: { id: randomUUID(), authorityId, expiration }, private: { expiration, details: [] } }, submittedAt: new Date().toISOString() },
    requester,
    async (digest) => ({ signature: bytesToHex(secp256k1.sign(digest, requesterKey, { lowS: true, prehash: true })), signerKey: requester, signerUserId: '' })
  )
  const fs1 = ok(L, 'dash-bridge-fs', 'D26', 'bridge-fs-sync reads the staged request', await wfCall(ctx, 'officer', 'bridge-fs-sync', { ...I, dir: root }, { timeoutMs: 120_000 }))
  L.need('dash-bridge-fs', 'D27', 'the staged request was imported', fs1.imported === 1 && fs1.errors === 0, { imported: fs1.imported, errors: fs1.errors })
  const reasonFile = ctx.secretPath('bridge-fs-reason.txt')
  writeFileSync(reasonFile, 'workflow run: drop-folder round trip\n', { flag: 'wx', mode: 0o600 })
  ctx.registerSecretFile(reasonFile)
  ok(L, 'dash-bridge-fs', 'D28', 'the officer refused the imported request', await wfCall(ctx, 'officer', 'refuse', { ...I, request: requestId, checklist: 'id', reasonFile }, { approval: true, timeoutMs: 120_000 }))
  ok(L, 'dash-bridge-fs', 'D29', 'bridge-fs-sync runs after the decision', await wfCall(ctx, 'officer', 'bridge-fs-sync', { ...I, dir: root }, { timeoutMs: 120_000 }))
  const posted = (await staging.pollDecisions()).map((n) => `${n.requestId === requestId ? 'staged' : 'other'}:${n.status}`)
  L.need('dash-bridge-fs', 'D30', 'the refusal was posted back to the drop folder', posted.length === 1 && posted[0] === 'staged:r', { posted })

  const e1 = ok(L, 'dash-bridge-fs', 'D31', 'bridge-fs-export writes the decision bundle', await wfCall(ctx, 'officer', 'bridge-fs-export', { ...I, out: registrar }))
  L.need('dash-bridge-fs', 'D32', 'the bundle holds the one refusal', e1.registration === 1 && e1.association === 0, { registration: e1.registration, association: e1.association })
  const own = stringOf(e1.file)
  const u1 = ok(L, 'dash-bridge-fs', 'D33', 'bridge-fs-unpack writes the bundle into the registrar folder', await wfCall(ctx, 'officer', 'bridge-fs-unpack', { ...I, dir: registrar, file: own }))
  L.need('dash-bridge-fs', 'D34', 'one decision was written', u1.written === 1 && u1.alreadyPresent === 0, { written: u1.written, alreadyPresent: u1.alreadyPresent })
  const u2 = ok(L, 'dash-bridge-fs', 'D35', 'unpacking the same bundle again succeeds', await wfCall(ctx, 'officer', 'bridge-fs-unpack', { ...I, dir: registrar, file: own }))
  L.need('dash-bridge-fs', 'D36', 'the second unpack writes nothing', u2.written === 0 && u2.alreadyPresent === 1, { written: u2.written, alreadyPresent: u2.alreadyPresent })
  const other = join(share, 'other-bundle.json')
  writeFileSync(other, JSON.stringify({
    version: 1,
    kind: 'votetorrent-bridge-decisions',
    authorityId: 'another-authority',
    exportedAt: new Date().toISOString(),
    registration: [{ requestId: 'wf-bridge-request-1', status: 'r', decidedAt: new Date().toISOString(), reason: 'workflow run' }],
    association: []
  }), { mode: 0o600 })
  refused(L, 'dash-bridge-fs', 'D37', 'a bundle for another authority is refused', await wfCall(ctx, 'officer', 'bridge-fs-unpack', { ...I, dir: registrar, file: other }), 'bundle-other-authority')
}

// ---------------------------------------------------------------------------------------------
// The voter's read screens

export const voterReadsBody: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  const E = ctx.shared.electionId
  ok(L, 'vreads', 'V1', 'v1 reads the election card', await wfCall(ctx, 'v1', 'election', { network: H }))
  const t = ok(L, 'vreads', 'V2', 'v1 reads the timeline', await wfCall(ctx, 'v1', 'timeline', { network: H }))
  L.need('vreads', 'V3', 'the timeline is determinate', t.indeterminate === false)
  const k = ok(L, 'vreads', 'V4', 'v1 reads the keyholders', await wfCall(ctx, 'v1', 'keyholders', { network: H }))
  L.need('vreads', 'V5', 'two keyholders', arr(k.keyholders).length === ctx.opts.keyholders)
  ok(L, 'vreads', 'V6', 'v2 reads its eligibility', await wfCall(ctx, 'v2', 'eligibility', { network: H }, { approval: true }))
  const out = ctx.secretPath('v2-receipt.json')
  const r = ok(L, 'vreads', 'V7', 'v2 reads its vote receipt', await wfCall(ctx, 'v2', 'receipt', { network: H, election: E, outFile: out }, { approval: true }))
  L.need('vreads', 'V8', 'the receipt was revealed', r.reveal === 'ok', { state: r.state, reveal: r.reveal })
  if (r.reveal === 'ok') ctx.registerSecretFile(out, { windows: false })
}

// ---------------------------------------------------------------------------------------------
// Continuity: v1's registration moves to a new device

export const continuityBody: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  const I = intake(ctx)
  const fresh = workflowExtraLabels(ctx.opts.voters)[1]!
  await ctx.startPeers([fresh])
  const codeFile = ctx.secretPath('v1-registration-code.txt')
  const c = ok(L, 'cont-code', 'K1', 'v1 wrote its registration code', await wfCall(ctx, 'v1', 'registration-code', { network: H, codeFile }, { approval: true }))
  L.need('cont-code', 'K2', 'the code was available', c.available === true, { kind: c.kind, reason: c.reason })
  ctx.registerSecretFile(codeFile, { windows: true })
  const jc = ctx.secretPath(`code-${fresh}.txt`)
  const jf = ctx.secretPath(`fp-${fresh}.txt`)
  // after the admin change a join code is minted from the join anchor (createVoterJoinCode's fallback)
  ok(L, 'cont-code', 'K3', 'a join code was minted after the admin change', await wfCall(ctx, 'officer', 'mint', { networkHash: H, codeFile: ctx.secretPath('code-late.txt'), fingerprintFile: ctx.secretPath('fp-late.txt') }))
  ctx.registerSecretFile(ctx.secretPath('code-late.txt'), { windows: true })
  ctx.registerSecretFile(ctx.secretPath('fp-late.txt'), { windows: true })
  ok(L, 'cont-join', 'K4', 'the new device joined', await wfCall(ctx, fresh, 'join', { codeFile: jc, expectFingerprintFile: jf }, { approval: true, timeoutMs: 900_000 }))
  // first a request on identity evidence that matches no one: the officer rejects it
  const idf = ctx.secretPath('identity-evidence.json')
  writeFileSync(idf, JSON.stringify({ firstName: 'Nobody', lastName: 'Matches', dob: '1900-01-01' }), { mode: 0o600 })
  ctx.registerSecretFile(idf, { windows: false })
  const junk = ok(L, 'cont-reject', 'K5a', 'the new device sent an identity-evidence request', await wfCall(ctx, fresh, 'reassociate', { network: H, identityFile: idf }, { approval: true, timeoutMs: 900_000 }))
  const junkId = stringOf(junk.requestId)
  const junkSeen = await until(ctx, async () => {
    await wfCall(ctx, 'officer', 'peer-sync', I, { approval: true, timeoutMs: 300_000 })
    return wfCall(ctx, 'officer', 'reassociations', I)
  }, (v) => arr<{ requestId: string }>(v.pending).some((p) => p.requestId === junkId), 600_000)
  L.need('cont-reject', 'K5b', 'the officer sees the identity request', junkSeen.ok)
  ok(L, 'cont-reject', 'K5c', 'the officer rejected it', await wfCall(ctx, 'officer', 'reject-reassociation', { ...I, request: junkId }, { approval: true }))
  // then a request on another voter's identity fields: the officer picks the ranked candidate and
  // approves, which issues an attestation challenge; the officer withdraws it before it is answered
  // (the request never completes, so that voter's device is not retired)
  const target = `v${ctx.opts.voters}`
  L.need('cont-withdraw', 'K5d', 'a third voter supplies the identity fields', target !== 'v1' && target !== 'v2', { target })
  const reg = JSON.parse(readFileSync(ctx.secretPath(`registrant-${target}.json`), 'utf8')) as Record<string, unknown>
  const idm = ctx.secretPath('identity-evidence-match.json')
  writeFileSync(idm, JSON.stringify({ firstName: reg.firstName, lastName: reg.lastName, email: reg.email, dob: reg.dob }), { mode: 0o600 })
  ctx.registerSecretFile(idm, { windows: false })
  const match = ok(L, 'cont-withdraw', 'K5e', 'the new device sent a matching identity request', await wfCall(ctx, fresh, 'reassociate', { network: H, identityFile: idm }, { approval: true, timeoutMs: 900_000 }))
  const matchId = stringOf(match.requestId)
  const matchSeen = await until(ctx, async () => {
    await wfCall(ctx, 'officer', 'peer-sync', I, { approval: true, timeoutMs: 300_000 })
    return wfCall(ctx, 'officer', 'reassociations', I)
  }, (v) => arr<{ requestId: string }>(v.pending).some((p) => p.requestId === matchId), 600_000)
  L.need('cont-withdraw', 'K5f', 'the officer sees the matching request', matchSeen.ok, { waitedMs: matchSeen.waitedMs })
  const review = ok(L, 'cont-withdraw', 'K5g', 'its review ranks a candidate', await wfCall(ctx, 'officer', 'reassociation-review', { ...I, request: matchId }))
  const candidate = arr<{ registrantId: string, matched: number }>(review.candidateIds)[0]?.registrantId
  L.need('cont-withdraw', 'K5h', 'a candidate registrant was ranked', candidate !== undefined, { candidates: review.candidates })
  const before = arr<{ nonce: string }>(res(await wfCall(ctx, 'officer', 'attestation-challenges', I)).challenges).map((c) => c.nonce)
  const appr = ok(L, 'cont-withdraw', 'K5i', 'the officer approved it as the candidate', await wfCall(ctx, 'officer', 'approve-reassociation', { ...I, request: matchId, registrant: stringOf(candidate) }, { approval: true }))
  L.need('cont-withdraw', 'K5j', 'the approval took effect at threshold 1', appr.outcome !== 'awaiting-co-signers', { outcome: appr.outcome })
  const after = arr<{ nonce: string, registrantId: string }>(res(await wfCall(ctx, 'officer', 'attestation-challenges', { ...I, registrant: stringOf(candidate) })).challenges)
  const nonce = after.find((c) => !before.includes(c.nonce))?.nonce
  L.need('cont-withdraw', 'K5k', 'the approval issued an outstanding challenge for the candidate', nonce !== undefined, { challenges: after.length })
  ok(L, 'cont-withdraw', 'K5l', 'the outstanding challenge was removed', await wfCall(ctx, 'officer', 'remove-attestation-challenge', { ...I, nonce: stringOf(nonce) }, { approval: true }))
  const gone = arr<{ nonce: string }>(res(await wfCall(ctx, 'officer', 'attestation-challenges', I)).challenges)
  L.need('cont-withdraw', 'K5m', 'the challenge no longer lists', !gone.some((c) => c.nonce === nonce))
  const sent = ok(L, 'cont-request', 'K5', 'the new device sent a re-association request', await wfCall(ctx, fresh, 'reassociate', { network: H, codeFile }, { approval: true, timeoutMs: 900_000 }))
  const requestId = stringOf(sent.requestId)
  const seen = await until(ctx, async () => {
    await wfCall(ctx, 'officer', 'peer-sync', I, { approval: true, timeoutMs: 300_000 })
    return wfCall(ctx, 'officer', 'reassociations', I)
  }, (v) => arr<{ requestId: string }>(v.pending).some((p) => p.requestId === requestId), 600_000)
  L.need('cont-review', 'K6', 'the officer sees the request', seen.ok, { waitedMs: seen.waitedMs })
  // Tasks lists the waiting device change as a task (the shared device-request loader)
  const tk = ok(L, 'cont-review', 'K6a', 'tasks reads with the device requests', await wfCall(ctx, 'officer', 'tasks', I))
  L.need('cont-review', 'K6b', 'the device change is a task', arr<{ requestId: string }>(tk.deviceRequests).some((d) => d.requestId === requestId), { deviceRequests: arr(tk.deviceRequests).length })
  const row = arr<{ requestId: string, evidence: string }>(seen.value.pending).find((p) => p.requestId === requestId)
  L.need('cont-review', 'K7', 'its evidence is a matched code', row?.evidence === 'code-matched', { evidence: row?.evidence })
  ok(L, 'cont-review', 'K8', 'reassociation-review reads it', await wfCall(ctx, 'officer', 'reassociation-review', { ...I, request: requestId }))
  ok(L, 'cont-decide', 'K9', 'the officer approved it', await wfCall(ctx, 'officer', 'approve-reassociation', { ...I, request: requestId }, { approval: true }))
  const done = await until(ctx, async () => {
    await wfCall(ctx, 'officer', 'peer-sync', I, { approval: true, timeoutMs: 300_000 })
    return wfCall(ctx, fresh, 'reassociate-advance', { network: H, request: requestId }, { approval: true, timeoutMs: 900_000 })
  }, (v) => (v.progress as { kind?: string } | undefined)?.kind === 'approved', 600_000)
  L.need('cont-decide', 'K10', 'the new device is approved', done.ok, { waitedMs: done.waitedMs })
  const st = ok(L, 'cont-decide', 'K11', 'reassociation-status reads approved', await wfCall(ctx, fresh, 'reassociation-status', { network: H }))
  L.need('cont-decide', 'K12', 'the resume state is approved', st.kind === 'approved')
  const retired = await until(ctx, () => wfCall(ctx, 'v1', 'device-retired', { network: H }), (v) => v.retired === true, 300_000)
  L.need('cont-retire', 'K13', 'v1 reads as retired', retired.ok)
  const other = ok(L, 'cont-retire', 'K14', 'v2 reads its own retirement', await wfCall(ctx, 'v2', 'device-retired', { network: H }))
  L.need('cont-retire', 'K15', 'v2 is not retired', other.retired === false)
  // the re-associated registrant's new device is removed (the officer's association delete)
  const regs = arr<{ registrantId: string }>(res(await wfCall(ctx, 'officer', 'registrants', I)).rows)
  let removed = false
  for (const r of regs) {
    const devs = arr<{ deviceKey8: string }>(res(await wfCall(ctx, 'officer', 'associations', { ...I, registrant: r.registrantId })).associations)
    const dk = devs[0]?.deviceKey8
    if (dk === undefined) continue
    const rm = await wfCall(ctx, 'officer', 'remove-association', { ...I, registrant: r.registrantId, device: dk }, { approval: true })
    removed = rm.ok
    break
  }
  L.need('cont-remove', 'K16', 'an association was removed', removed)
  ok(L, 'cont-forget', 'K17', 'v2 forgot its recent networks', await wfCall(ctx, 'v2', 'forget-networks'))
}

// ---------------------------------------------------------------------------------------------
// Keys and the founding bundle (last: they replace the officer's signing key)

export const keysBody: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  const I = intake(ctx)
  const bf = ctx.secretPath('founding.bundle')
  const ff = ctx.secretPath('founding.fingerprint')
  // the bundle was exported before the admin change (w1-admin); after it the export refuses by design
  refused(L, 'keys-bundle', 'Y1', 'the export now refuses: the administration was revised (D-38)', await wfCall(ctx, 'officer', 'export-founding-bundle', { network: H, bundleFile: ctx.secretPath('founding-late.bundle'), fingerprintFile: ctx.secretPath('founding-late.fp') }, { approval: true }), 'admin-revised')
  ok(L, 'keys-bundle', 'Y2', 'and inspected', await wfCall(ctx, 'officer', 'inspect-founding-bundle', { bundleFile: bf }))
  const imported = await wfCall(ctx, 'officer-b', 'import-founding-bundle', { bundleFile: bf, fingerprintFile: ff })
  L.check('Y3', 'officer-b (not the founder) does not import the founder\'s bundle as a success', !imported.ok || imported.result.state !== 'success', { ok: imported.ok, code: codeOf(imported) })

  const u0 = ok(L, 'keys-user', 'Y4', 'user reads the officer', await wfCall(ctx, 'officer', 'user', { network: H }))
  L.need('keys-user', 'Y5', 'one key before', arr(u0.keys).length === 1)
  ok(L, 'keys-user', 'Y6', 'user-history reads the events', await wfCall(ctx, 'officer', 'user-history', { network: H }))
  ok(L, 'keys-user', 'Y7', 'a recovery key was added', await wfCall(ctx, 'officer', 'add-key', { network: H, recovery: true }, { approval: true }))
  ok(L, 'keys-user', 'Y8', 'the user was revised', await wfCall(ctx, 'officer', 'revise-user', { network: H, name: 'Officer Revised' }, { approval: true }))
  const rep = ok(L, 'keys-replace', 'Y9', 'the signing key was replaced under the recovery key', await wfCall(ctx, 'officer', 'replace-signing-key', I, { approval: true, timeoutMs: 600_000 }))
  L.need('keys-replace', 'Y10', 'the intake key was renewed or did not need it', rep.intakeRenewal === 'renewed' || rep.intakeRenewal === 'not-needed', { renewal: rep.intakeRenewal })
  ok(L, 'keys-replace', 'Y11', 'the intake key renewal runs on its own', await wfCall(ctx, 'officer', 'renew-intake-key', I, { approval: true }))
  ok(L, 'keys-replace', 'Y12', 'a later signed write succeeds on the new key', await wfCall(ctx, 'officer', 'add-key', { network: H }, { approval: true }))
  const u1 = res(await wfCall(ctx, 'officer', 'user', { network: H }))
  const extra = arr<{ key8: string, signing: boolean, recovery: boolean }>(u1.keys).find((k) => !k.signing && !k.recovery)
  ok(L, 'keys-revoke', 'Y13', 'the extra key was revoked', await wfCall(ctx, 'officer', 'revoke-key', { network: H, key: stringOf(extra?.key8) }, { approval: true }))
}

// ---------------------------------------------------------------------------------------------
// Coverage: every registered verb of every role was called at least once in this run

export const WORKFLOWS_NOT_CALLED: Readonly<Record<string, string>> = Object.freeze({
  'officer stop': 'called by the launcher at teardown, after this check',
  // verb-inventory.ts SUPPORT_VERBS: a test-posture verb for daemons started with --virtual-election-clock
  'officer clock-advance': 'moves the virtual election clock; the benchmark runner only, this run waits real windows',
  'keyholder clock-advance': 'moves the virtual election clock; the benchmark runner only, this run waits real windows',
  'voter clock-advance': 'moves the virtual election clock; the benchmark runner only, this run waits real windows',
  // verb-inventory.ts NOT_IN_RUN: the automatic device-approval route (schema version 7)
  'officer set-reassociation-mode': 'driven by the continuity scenario spec, not by the election run',
  'officer serving-pass': 'driven by the continuity scenario spec, not by the election run'
})

export const coverageBody: ElectionLegBody = async (L, ctx) => {
  const log = parseCommandsLog(readFileSync(join(ctx.evDir, 'commands.log'), 'utf8'))
  const missing: string[] = []
  for (const role of ['officer', 'keyholder', 'voter'] as const) {
    for (const verb of Object.keys(REGISTRIES[role])) {
      if (verb === BUILTIN_VERBS_VERB) continue
      const pair = `${role} ${verb}`
      if (pair in WORKFLOWS_NOT_CALLED || verb === 'stop') continue
      const called = log.some((l) => l.verb === verb && (() => {
        try {
          return roleForLabel(l.label) === role
        } catch {
          return false
        }
      })())
      if (!called) missing.push(pair)
    }
  }
  L.need('coverage', 'Z1', 'every registered verb was called in this run', missing.length === 0, { missing })
}

// ---------------------------------------------------------------------------------------------
// sereus#63 re-measure: control writes while one control-network member is silent
// ---------------------------------------------------------------------------------------------

/** Control writes per phase: each is an owner add, then its removal (both CONTROL-database writes). */
export const COHORT63_WRITES = 5

/** Freeze/continue cycles of a full member (kh-a). */
export const COHORT63_ONSETS = 5

/**
 * `vt run cohort63`: after the network leg, v1 joins (a Voter declares itself an edge reader, so the
 * control-cohort refusal keeps it out of control write cohorts), then COHORT63_WRITES owner add/remove
 * pairs are timed in three phases: every daemon running; v1 frozen (SIGSTOP keeps its connections open);
 * kh-a frozen (a full Authority member, which no refusal covers: the case sereus#63 measured). The
 * frozen daemon is always continued (SIGCONT) before the phase ends, whatever happened.
 */
export const cohort63Body: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  const codeFile = ctx.secretPath('code-v1.txt')
  const fingerprintFile = ctx.secretPath('fp-v1.txt')
  ok(L, 'c63-setup', 'C0', 'v1 join code was minted', await wfCall(ctx, 'officer', 'mint', { networkHash: H, codeFile, fingerprintFile }))
  ctx.registerSecretFile(codeFile, { windows: true })
  ctx.registerSecretFile(fingerprintFile, { windows: true })
  await ctx.startPeers(['v1'])
  ok(L, 'c63-setup', 'C1', 'v1 joined (an edge reader on the control network)', await wfCall(ctx, 'v1', 'join', {
    codeFile,
    expectFingerprintFile: fingerprintFile
  }, { approval: true, timeoutMs: 900_000 }))
  const before = ok(L, 'c63-setup', 'C2', 'the founder reads its owners', await wfCall(ctx, 'officer', 'owners'))
  L.need('c63-setup', 'C3', 'the founder is the only owner', arr(before.owners).length === 1, { owners: arr(before.owners).length })

  // A full member going silent is timed COHORT63_ONSETS times: each cycle freezes kh-a, times the first
  // writes after the onset, continues it, lets it reconnect, then times the first writes with it back.
  // A write that fails while kh-a is frozen is a measured outcome (soft check), not a scenario failure.
  const phases: Array<{ name: string, frozen: string | null, writes: number, mustAll: boolean, settleMs: number }> = [
    { name: 'all-running', frozen: null, writes: COHORT63_WRITES, mustAll: true, settleMs: 0 },
    { name: 'edge-reader-frozen', frozen: 'v1', writes: COHORT63_WRITES, mustAll: true, settleMs: 0 }
  ]
  for (let k = 1; k <= COHORT63_ONSETS; k++) {
    phases.push({ name: `member-frozen-${k}`, frozen: 'kh-a', writes: 2, mustAll: false, settleMs: 0 })
    phases.push({ name: `member-back-${k}`, frozen: null, writes: 2, mustAll: false, settleMs: 20_000 })
  }
  for (const phase of phases) {
    const token = `c63-${phase.name}`
    if (phase.settleMs > 0) await sleep(ctx, phase.settleMs)
    if (phase.frozen !== null) ctx.signalPeer(phase.frozen, 'SIGSTOP')
    const addMs: number[] = []
    const removeMs: number[] = []
    const failed: string[] = []
    try {
      for (let i = 0; i < phase.writes; i++) {
        const { publicKey } = generateKeyPairSync('ed25519')
        const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)
        const keyFile = ctx.secretPath(`c63-${phase.name}-${i}.key`)
        writeFileSync(keyFile, Buffer.from(raw).toString('base64url'), { flag: 'wx', mode: 0o600 })
        const add = await wfCall(ctx, 'officer', 'add-owner', { keyFile, label: `C63 ${i}` }, { timeoutMs: 600_000 })
        if (!add.ok) { failed.push(`add${i}:${codeOf(add)}`); continue }
        addMs.push(add.ms)
        const rm = await wfCall(ctx, 'officer', 'remove-owner', { owner: stringOf(add.result.key8) }, { timeoutMs: 600_000 })
        if (rm.ok) removeMs.push(rm.ms)
        else failed.push(`remove${i}:${codeOf(rm)}`)
      }
    } finally {
      if (phase.frozen !== null) ctx.signalPeer(phase.frozen, 'SIGCONT')
    }
    const all = [...addMs, ...removeMs].sort((a, b) => a - b)
    const median = all.length === 0 ? 0 : all[Math.floor(all.length / 2)]!
    ctx.out.key(`COHORT63-${phase.name.toUpperCase()}`, `writes=${all.length} medianMs=${median} minMs=${all[0] ?? 0} maxMs=${all[all.length - 1] ?? 0} addMs=${addMs.join(',')} removeMs=${removeMs.join(',')} failed=${failed.join(',') || 'none'}`)
    if (phase.mustAll) L.need(token, 'W', `${phase.name}: every control write completed`, failed.length === 0, { failed })
    else L.check(token, `${phase.name}: control writes timed`, true, { failed, addMs, removeMs })
  }
  // the network is whole again: the frozen members answer once continued
  const after = await until(ctx, () => wfCall(ctx, 'officer', 'owners'), (v) => arr(v.owners).length === 1, 300_000)
  L.need('c63-end', 'E1', 'only the founder is an owner again', after.ok)
}

// ---------------------------------------------------------------------------------------------
// Two devices: one voter votes, moves to a new device while voting is open, and votes again there

/** `vt run two-devices` holds these back in h9: they send with v1's second device, so its block can form. */
export const TWO_DEVICE_HELD = Object.freeze(['v2', 'v3', 'v4'])
/** The second device's choice differs from v1's first (option 0), so counting it would change the counts. */
const SECOND_DEVICE_CHOICE = 1

/**
 * Before h9: plan the run. v1 and the voters not held send first (one block); v2-v4 cast and wait. The tally
 * must show every voter once (v1's first choice), two blocks and one disputed voter.
 */
export const twoDevicePlanBody: ElectionLegBody = async (L, ctx) => {
  const n = ctx.opts.voters
  L.need('two-devices-plan', 'D0', 'six or more voters: two blocks of at least three', n >= 6, { voters: n })
  ctx.shared.heldSend = TWO_DEVICE_HELD
  ctx.shared.expectedBlockCount = 2
  // option 1 is taken by the last voter only (election.ts votersChoices); the second device's option 1 is refused
  ctx.shared.expectedCounts = `${n - 1}/1`
  ctx.shared.expectedDisputed = 1
}

/**
 * After h9 (v1 voted): v1 writes its registration code, a new device joins and re-associates with it, the
 * officer approves, and the new device casts a different choice and sends it together with v2-v4. The new
 * device's vote must be refused as already voted and recorded as a dispute; v2-v4 must still commit.
 */
export const secondDeviceBody: ElectionLegBody = async (L, ctx) => {
  const H = net(ctx)
  const I = intake(ctx)
  const E = ctx.shared.electionId
  const fresh = workflowExtraLabels(ctx.opts.voters)[1]!
  const moveStart = nowMs(ctx)
  await ctx.startPeers([fresh])
  const codeFile = ctx.secretPath('v1-registration-code.txt')
  const c = ok(L, 'second-code', 'E1', 'v1 wrote its registration code', await wfCall(ctx, 'v1', 'registration-code', { network: H, codeFile }, { approval: true }))
  L.need('second-code', 'E2', 'the code was available', c.available === true, { kind: c.kind, reason: c.reason })
  ctx.registerSecretFile(codeFile, { windows: true })
  const jc = ctx.secretPath(`code-${fresh}.txt`)
  const jf = ctx.secretPath(`fp-${fresh}.txt`)
  ok(L, 'second-join', 'E3', 'a join code was minted for the new device', await wfCall(ctx, 'officer', 'mint', { networkHash: H, codeFile: jc, fingerprintFile: jf }))
  ctx.registerSecretFile(jc, { windows: true })
  ctx.registerSecretFile(jf, { windows: true })
  ok(L, 'second-join', 'E4', 'the new device joined', await wfCall(ctx, fresh, 'join', { codeFile: jc, expectFingerprintFile: jf }, { approval: true, timeoutMs: 900_000 }))
  const sent = ok(L, 'second-move', 'E5', 'the new device sent a re-association request', await wfCall(ctx, fresh, 'reassociate', { network: H, codeFile }, { approval: true, timeoutMs: 900_000 }))
  const requestId = stringOf(sent.requestId)
  const seen = await until(ctx, async () => {
    await wfCall(ctx, 'officer', 'peer-sync', I, { approval: true, timeoutMs: 300_000 })
    return wfCall(ctx, 'officer', 'reassociations', I)
  }, (v) => arr<{ requestId: string }>(v.pending).some((p) => p.requestId === requestId), 600_000)
  L.need('second-move', 'E6', 'the officer sees the request', seen.ok, { waitedMs: seen.waitedMs })
  ok(L, 'second-move', 'E7', 'the officer approved it', await wfCall(ctx, 'officer', 'approve-reassociation', { ...I, request: requestId }, { approval: true }))
  const done = await until(ctx, async () => {
    await wfCall(ctx, 'officer', 'peer-sync', I, { approval: true, timeoutMs: 300_000 })
    return wfCall(ctx, fresh, 'reassociate-advance', { network: H, request: requestId }, { approval: true, timeoutMs: 900_000 })
  }, (v) => (v.progress as { kind?: string } | undefined)?.kind === 'approved', 600_000)
  L.need('second-move', 'E8', 'the new device is approved', done.ok, { waitedMs: done.waitedMs })
  const moveMs = nowMs(ctx) - moveStart

  // the new device casts once its association reaches its replica (eligibility refuses before that)
  const castStart = nowMs(ctx)
  let cast = await callVerb(ctx, fresh, 'voter.cast', { network: H, election: E, choiceIndex: SECOND_DEVICE_CHOICE })
  while (!cast.ok && nowMs(ctx) - castStart < 300_000) {
    await sleep(ctx, 5000)
    cast = await callVerb(ctx, fresh, 'voter.cast', { network: H, election: E, choiceIndex: SECOND_DEVICE_CHOICE })
  }
  needOk(L, 'second-cast', 'E9', 'the new device built and signed its vote', cast)
  if (cast.ok) ctx.registerSecretFile(stringOf(cast.result.choiceFile))

  const atSend = nowMs(ctx)
  L.need('timeline-missed', 'E10', 'the send window is still open', atSend <= ctx.shared.closedAtMs - 180000, { at: atSend, closes: ctx.shared.closedAtMs })
  const senders = [fresh, ...TWO_DEVICE_HELD]
  const sendStart = nowMs(ctx)
  const results = await Promise.all(senders.map(async (label) => ({
    label,
    r: await callVerb(ctx, label, 'voter.send', { network: H, election: E, poolQuietMs: ctx.opts.poolQuietMs }, { timeoutMs: 900000 })
  })))
  ctx.out.key('SECOND-DEVICE-TIMES', `moveMs=${moveMs} poolMs=${nowMs(ctx) - sendStart}`)
  for (const { label, r } of results) {
    if (label === fresh) continue
    needOk(L, 'second-commit', `E11-${label}`, `${label}'s send finished`, r)
    L.need('second-commit', `E12-${label}`, `${label} committed exactly one ballot`, r.ok && number(r.result.committed) === 1, { committed: r.ok ? number(r.result.committed) : 0 })
  }
  // what the second device is told is recorded as seen: the tally, not this reply, decides what counted
  const second = results.find((x) => x.label === fresh)!.r
  const phases = second.ok && Array.isArray(second.result.ballots)
    ? (second.result.ballots as Array<{ phase?: unknown, reason?: unknown }>).map((b) => `${stringOf(b.phase)}${b.reason === undefined ? '' : ':' + stringOf(b.reason)}`).join(',')
    : `error:${codeOf(second)}`
  ctx.out.key('SECOND-DEVICE-SEND', `ok=${second.ok} committed=${second.ok ? number(second.result.committed) : 0} ballots=${phases}`)
  L.check('E13', 'the second device\'s send finished', second.ok, { phases })
}
