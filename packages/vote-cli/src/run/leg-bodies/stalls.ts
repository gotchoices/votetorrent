// `vt run stalls`: the four stalls seen on phones, reproduced on the CLI after the network leg (officer,
// kh-a, kh-b; voters v1..v3 join here). Each leg times what a person waited for and records the outcome;
// the upstream side is read afterwards from the per-peer debug logs (--debug). "Frozen" = SIGSTOP: the
// process keeps its connections open but answers nothing, like a phone closed or asleep. Every freeze is
// continued (SIGCONT) before its leg ends, whatever happened.
//   s1-join-stall    a new device joins while the other full members are frozen (the 19-minute rehearsal stall)
//   s2-not-shared    the officer writes while the other members are frozen ("Not shared: N"), then they return
//   s3-restart-read  the officer restarts and reads its network while the other members are frozen ("Loading…")
//   s4-relay-bounce  the relay restarts under the run, then a new device joins ("Syncing" / relay re-booking)
// Every result line is `STALL-<id>: …` on stdout; ids, counts and times only.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { DaemonCallResult } from '../daemon-launcher.js'
import type { ElectionLegBody, RunContext } from '../election-legs.js'
import type { LegCtx } from '../legs.js'
import { nowMs, sleep, stringOf } from './common.js'
import { wfCall } from './workflows.js'

const MEMBERS = ['kh-a', 'kh-b'] as const
const codeOf = (r: DaemonCallResult): string => (r.ok ? '' : stringOf((r.error as { code?: unknown, name?: unknown } | undefined)?.code) || stringOf((r.error as { name?: unknown } | undefined)?.name))

function freeze (ctx: RunContext, labels: readonly string[]): void { for (const l of labels) ctx.signalPeer(l, 'SIGSTOP') }
function thaw (ctx: RunContext, labels: readonly string[]): void { for (const l of labels) ctx.signalPeer(l, 'SIGCONT') }

async function mintFor (ctx: RunContext, L: LegCtx, label: string, tag: string): Promise<{ codeFile: string, fingerprintFile: string } | null> {
  const codeFile = ctx.secretPath(`code-${label}-${tag}.txt`)
  const fingerprintFile = ctx.secretPath(`fp-${label}-${tag}.txt`)
  const r = await wfCall(ctx, 'officer', 'mint', { networkHash: ctx.shared.networkHash, codeFile, fingerprintFile })
  L.check(`mint-${label}-${tag}`, `a join code for ${label} was minted (${tag})`, r.ok, { ms: r.ms, code: codeOf(r) })
  if (!r.ok) return null
  ctx.registerSecretFile(codeFile, { windows: true })
  ctx.registerSecretFile(fingerprintFile, { windows: true })
  return { codeFile, fingerprintFile }
}

async function timedJoin (ctx: RunContext, L: LegCtx, label: string, tag: string, timeoutMs: number): Promise<DaemonCallResult | null> {
  const code = await mintFor(ctx, L, label, tag)
  if (code === null) return null
  const r = await wfCall(ctx, label, 'join', { codeFile: code.codeFile, expectFingerprintFile: code.fingerprintFile }, { approval: true, timeoutMs })
  ctx.out.key(`STALL-JOIN-${tag.toUpperCase()}`, `label=${label} ok=${r.ok} ms=${r.ms} code=${codeOf(r) || '-'}`)
  return r
}

async function untilOk (ctx: RunContext, call: () => Promise<DaemonCallResult>, timeoutMs: number, everyMs: number): Promise<{ ok: boolean, ms: number, tries: number, last: string }> {
  const t0 = nowMs(ctx)
  let tries = 0
  let last = ''
  for (;;) {
    tries++
    const r = await call()
    if (r.ok) return { ok: true, ms: nowMs(ctx) - t0, tries, last: '' }
    last = codeOf(r)
    if (nowMs(ctx) - t0 >= timeoutMs) return { ok: false, ms: nowMs(ctx) - t0, tries, last }
    await sleep(ctx, everyMs)
  }
}

/** s1: a new device joins while the other full members are frozen; then with one frozen; then all back. */
export const joinStallBody: ElectionLegBody = async (L, ctx) => {
  await ctx.startPeers(['v1', 'v2', 'v3'])
  // the rehearsal's order: the code was minted while everyone was up, the join came after the others went quiet
  const early = await mintFor(ctx, L, 'v3', 'minted-early')
  if (early !== null) {
    freeze(ctx, MEMBERS)
    let r: DaemonCallResult
    try {
      r = await wfCall(ctx, 'v3', 'join', { codeFile: early.codeFile, expectFingerprintFile: early.fingerprintFile }, { approval: true, timeoutMs: 300_000 })
    } finally {
      thaw(ctx, MEMBERS)
    }
    ctx.out.key('STALL-JOIN-MINTED-EARLY-BOTH-FROZEN', `label=v3 ok=${r.ok} ms=${r.ms} code=${codeOf(r) || '-'}`)
    L.check('s1-early', 'join on a code minted before the members froze (outcome recorded)', true, { ok: r.ok, ms: r.ms, code: codeOf(r) })
    await sleep(ctx, 20_000)
  }
  freeze(ctx, MEMBERS)
  let both: DaemonCallResult | null
  try {
    both = await timedJoin(ctx, L, 'v1', 'both-frozen', 300_000)
  } finally {
    thaw(ctx, MEMBERS)
  }
  L.check('s1-both', 'join with every other full member frozen (outcome recorded)', true, { ok: both?.ok, ms: both?.ms, code: both === null ? 'no-code' : codeOf(both) })
  await sleep(ctx, 20_000)
  if (both?.ok !== true) {
    const again = await timedJoin(ctx, L, 'v1', 'after-thaw', 300_000)
    L.need('s1-after', 'S1b', 'v1 joins once the members are back', again?.ok === true, { ms: again?.ms, code: again === null ? 'no-code' : codeOf(again) })
  }
  freeze(ctx, ['kh-a'])
  let one: DaemonCallResult | null
  try {
    one = await timedJoin(ctx, L, 'v2', 'one-frozen', 300_000)
  } finally {
    thaw(ctx, ['kh-a'])
  }
  L.check('s1-one', 'join with one full member frozen (outcome recorded)', true, { ok: one?.ok, ms: one?.ms, code: one === null ? 'no-code' : codeOf(one) })
  await sleep(ctx, 20_000)
}

/** s2: officer writes while the members are frozen; how many stay unshared, and how long until shared. */
export const notSharedBody: ElectionLegBody = async (L, ctx) => {
  const H = ctx.shared.networkHash
  const base = await wfCall(ctx, 'officer', 'sync-status')
  L.need('s2-attach', 'S2a', 'sync-status attaches the commit-durability tracker', base.ok, { code: codeOf(base) })
  const hash = Array.from({ length: 64 }, (_, i) => '0123456789abcdef'[(i * 7 + 1) % 16]).join('')
  const writes: string[] = []
  freeze(ctx, MEMBERS)
  let unsharedWhileFrozen = -1
  try {
    // several writes: the first may fail on the silent cohort; later ones may commit once the cohort shrinks
    for (let i = 0; i < 4; i++) {
      const h = hash.slice(0, 62) + i.toString(16).padStart(2, '0')
      const add = await wfCall(ctx, 'officer', 'add-polling-device', { network: H, hash: h, label: `Stall Hall ${i}` }, { approval: true, timeoutMs: 300_000 })
      const s = await wfCall(ctx, 'officer', 'sync-status')
      unsharedWhileFrozen = s.ok ? Number(s.result.unshared) : -1
      writes.push(`add${i} ok=${add.ok} ms=${add.ms} code=${codeOf(add) || '-'} unshared=${unsharedWhileFrozen}`)
    }
  } finally {
    thaw(ctx, MEMBERS)
  }
  const t0 = nowMs(ctx)
  let drained = false
  let last = unsharedWhileFrozen
  while (nowMs(ctx) - t0 < 300_000) {
    const s = await wfCall(ctx, 'officer', 'sync-status')
    last = s.ok ? Number(s.result.unshared) : -1
    if (last === 0) { drained = true; break }
    await sleep(ctx, 2_000)
  }
  ctx.out.key('STALL-NOT-SHARED', `writes=[${writes.join('; ')}] unsharedWhileFrozen=${unsharedWhileFrozen} drained=${drained} drainMs=${nowMs(ctx) - t0} last=${last}`)
  L.check('s2', 'not-shared count while frozen and time to drain (recorded)', true, { writes, unsharedWhileFrozen, drained, drainMs: nowMs(ctx) - t0 })
}

/** s3: the officer restarts, then reads its network and elections; first with everyone running, then with the members frozen. */
export const restartReadBody: ElectionLegBody = async (L, ctx) => {
  const H = ctx.shared.networkHash
  for (const variant of ['all-running', 'members-frozen'] as const) {
    if (variant === 'members-frozen') freeze(ctx, MEMBERS)
    try {
      const tr = nowMs(ctx)
      await ctx.restart('officer')
      const restartMs = nowMs(ctx) - tr
      const net = await untilOk(ctx, () => wfCall(ctx, 'officer', 'network', { network: H }, { timeoutMs: 120_000 }), 600_000, 2_000)
      const els = await untilOk(ctx, () => wfCall(ctx, 'officer', 'elections', { network: H }, { timeoutMs: 120_000 }), 600_000, 2_000)
      ctx.out.key(`STALL-RESTART-${variant.toUpperCase()}`, `restartMs=${restartMs} networkOk=${net.ok} networkMs=${net.ms} networkTries=${net.tries} electionsOk=${els.ok} electionsMs=${els.ms} electionsTries=${els.tries} last=${net.last || els.last || '-'}`)
      L.check(`s3-${variant}`, `officer reads after a restart, ${variant} (recorded)`, true, { restartMs, net, els })
    } finally {
      if (variant === 'members-frozen') thaw(ctx, MEMBERS)
    }
    await sleep(ctx, 20_000)
  }
}

/**
 * s3v: a Voter (an edge reader: it stores nothing, so its reads go to the network) restarts and reads its election,
 * with everyone running and with the members frozen. Run after an election exists (`vt run stalls-read`).
 */
export const voterRestartReadBody: ElectionLegBody = async (L, ctx) => {
  const H = ctx.shared.networkHash
  await ctx.startPeers(['v1'])
  const j = await timedJoin(ctx, L, 'v1', 'for-read', 300_000)
  L.need('s3v-join', 'S3v1', 'v1 joined', j?.ok === true, { code: j === null ? 'no-code' : codeOf(j) })
  const base = await untilOk(ctx, () => wfCall(ctx, 'v1', 'election', { network: H }, { timeoutMs: 120_000 }), 300_000, 2_000)
  ctx.out.key('STALL-VOTER-BASELINE', `electionOk=${base.ok} ms=${base.ms} tries=${base.tries} last=${base.last || '-'}`)
  L.need('s3v-base', 'S3v2', 'v1 reads its election before any restart', base.ok, base)
  for (const variant of ['all-running', 'members-frozen'] as const) {
    if (variant === 'members-frozen') freeze(ctx, MEMBERS)
    try {
      const tr = nowMs(ctx)
      await ctx.restart('v1')
      const restartMs = nowMs(ctx) - tr
      const el = await untilOk(ctx, () => wfCall(ctx, 'v1', 'election', { network: H }, { timeoutMs: 120_000 }), 600_000, 2_000)
      ctx.out.key(`STALL-VOTER-RESTART-${variant.toUpperCase()}`, `restartMs=${restartMs} electionOk=${el.ok} electionMs=${el.ms} tries=${el.tries} last=${el.last || '-'}`)
      L.check(`s3-voter-${variant}`, `voter reads its election after a restart, ${variant} (recorded)`, true, { restartMs, el })
    } finally {
      if (variant === 'members-frozen') thaw(ctx, MEMBERS)
    }
    await sleep(ctx, 20_000)
  }
}

/** s4: the relay restarts under the run (the driver does it on RELAY-BOUNCE-REQUEST), then a new device joins. */
export const relayBounceBody: ElectionLegBody = async (L, ctx) => {
  await ctx.startPeers(['v4'])
  const marker = join(ctx.opts.stateDir, 'relay-bounced')
  ctx.out.key('RELAY-BOUNCE-REQUEST', marker)
  const tw = nowMs(ctx)
  while (!existsSync(marker) && nowMs(ctx) - tw < 180_000) await sleep(ctx, 500)
  const bounced = existsSync(marker)
  L.need('s4-bounce', 'S4a', 'the driver restarted the relay', bounced, { waitedMs: nowMs(ctx) - tw })
  if (!bounced) return
  const t0 = nowMs(ctx)
  const attempts: string[] = []
  let joined = false
  while (nowMs(ctx) - t0 < 900_000) {
    const r = await timedJoin(ctx, L, 'v4', `after-bounce-${attempts.length + 1}`, 120_000)
    attempts.push(`ok=${r?.ok} ms=${r?.ms} code=${r === null ? 'no-code' : codeOf(r) || '-'}`)
    if (r?.ok === true) { joined = true; break }
    await sleep(ctx, 5_000)
  }
  ctx.out.key('STALL-RELAY-BOUNCE', `joined=${joined} sinceBounceMs=${nowMs(ctx) - t0} attempts=${attempts.length} [${attempts.join('; ')}]`)
  L.check('s4', 'a new device joins after the relay restarted (recorded)', true, { joined, sinceBounceMs: nowMs(ctx) - t0, attempts })
}
