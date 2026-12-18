// The h10-release-decrypt leg: wait for the key-release window, let both keyholders release, then (in a
// full topology) tally, publish and read identical results on every peer. A reduced topology stops at
// key release and records results-skipped instead of failing a vote it can never cast.

import type { ElectionLegBody } from '../election-legs.js'
import type { Role } from '../../ctl/protocol.js'
import { identityKeyName, RESULTS_IDENTICAL_KEY, resultsTag } from '../results-identity.js'
import { callVerb, needOk, nowMs, number, poll, sleep, stringOf } from './common.js'

/** The run timeline's Certification Starts precedes Closed by one step (parse-timeline.ts STEP_MS). */
const CERTIFICATION_LEAD_BEFORE_CLOSE_MS = 60_000

function roleOf (label: string): Role {
  if (label === 'officer') return 'officer'
  if (label.startsWith('kh-')) return 'keyholder'
  return 'voter'
}

const resultKey = (label: string): 'officer.results' | 'keyholder.results' | 'voter.results' =>
  roleOf(label) === 'officer' ? 'officer.results' : roleOf(label) === 'keyholder' ? 'keyholder.results' : 'voter.results'

const readbackKey = (label: string): 'officer.readback' | 'keyholder.readback' | 'voter.readback' =>
  roleOf(label) === 'officer' ? 'officer.readback' : roleOf(label) === 'keyholder' ? 'keyholder.readback' : 'voter.readback'

export const releaseBody: ElectionLegBody = async (L, ctx) => {
  const labels: string[] = ['officer', 'kh-a', 'kh-b']
  for (let i = 1; i <= ctx.opts.voters; i++) labels.push(`v${i}`)
  const network = ctx.shared.networkHash
  const election = ctx.shared.electionId

  // The wait is bounded: an instant further away than the run's window plus ten minutes is refused
  // before waiting, and the run alarm covers a wait that never ends.
  const waitStart = nowMs(ctx)
  const bound = ctx.opts.leadMs + ctx.opts.windowMs + 600000
  L.need('release-wait', 'Q0', 'the key-release instant is within the wait bound',
    ctx.shared.releasingKeysAtMs - waitStart <= bound, { remainingMs: ctx.shared.releasingKeysAtMs - waitStart, boundMs: bound })
  while (nowMs(ctx) < ctx.shared.releasingKeysAtMs) await sleep(ctx, 1000)

  const window = await callVerb(ctx, 'officer', 'officer.release-window', { network, election })
  needOk(L, 'release-wait', 'Q1', 'the officer sees the release window open', window)

  const releaseStart = nowMs(ctx)
  const released = await Promise.all(['kh-a', 'kh-b'].map((label) => callVerb(ctx, label, 'keyholder.release', {
    network,
    election,
    awaitCount: 2
  }, { timeoutMs: 900000 })))
  for (let i = 0; i < released.length; i++) needOk(L, 'release', `L-${i}`, `keyholder ${i + 1} released its share`, released[i]!)
  L.need('release', 'L-2', 'two releases are accepted and none rejected',
    released.every((r) => r.ok && number(r.result.rejected) === 0) && released.some((r) => r.ok && number(r.result.releasedCount) >= 2))
  L.duration('releaseMs', nowMs(ctx) - releaseStart)
  L.window('release', releaseStart, nowMs(ctx))

  if (ctx.opts.reduced) {
    L.check('results-skipped', 'a reduced topology skips tally, publish and results', true, { voters: ctx.opts.voters })
  } else {
    const tallyStart = nowMs(ctx)
    const tally = await callVerb(ctx, 'officer', 'officer.tally', { network, election }, { timeoutMs: 900000 })
    needOk(L, 'decrypt', 'X1', 'the officer tallied the votes', tally)
    const cast = ctx.opts.voters
    L.need('decrypt', 'X2', 'every cast vote is valid, none invalid or excluded', tally.ok && number(tally.result.valid) === cast && number(tally.result.invalid) === 0 && number(tally.result.excluded) === 0,
      tally.ok ? { cast, valid: number(tally.result.valid), invalid: number(tally.result.invalid), excluded: number(tally.result.excluded), disputed: number(tally.result.disputed), blocks: number(tally.result.blockCount) } : { cast })
    const blocks = ctx.shared.expectedBlockCount ?? 1
    L.need('block', 'X2b', blocks === 1 ? 'every vote is in one pool block' : `the votes are in ${blocks} pool blocks`, tally.ok && number(tally.result.blockCount) === blocks, { blocks: tally.ok ? number(tally.result.blockCount) : 0 })
    if (ctx.shared.expectedDisputed !== undefined) {
      L.need('disputed', 'X2c', `the tally lists ${ctx.shared.expectedDisputed} disputed voter(s)`, tally.ok && number(tally.result.disputed) === ctx.shared.expectedDisputed, { disputed: tally.ok ? number(tally.result.disputed) : -1 })
    }
    L.duration('decryptMs', nowMs(ctx) - tallyStart)
    L.window('tally', tallyStart, nowMs(ctx))
    if (ctx.tsa !== undefined) {
      // X2/X2b already prove the block counted under k = 1; this shows the run's TSA is what vouched for it
      const c = ctx.tsa.counts()
      L.need('tsa-stamps', 'T4', 'the run TSA issued tokens (voter proxy or officer sweep)', c.tsa + c.proxy >= 1, c)
    }

    const published = await callVerb(ctx, 'officer', 'officer.publish', { network, election })
    needOk(L, 'results', 'X3', 'the officer published the tally', published)
    L.need('results', 'X3b', 'the tally was published by this call', published.ok && stringOf(published.result.outcome) === 'published')

    const reads = await Promise.all(labels.map(async (label) => {
      if (roleOf(label) === 'voter') ctx.peer(label).stage('results-wait')
      // every peer waits for the verified publication too: the agreement hash covers its flags
      const read = await poll<Record<string, unknown>>(ctx, label, resultKey(label), { network, election, waitMs: 0, requirePublished: 'true' },
        (v) => v.status === 'tallied', { timeoutMs: 600000, intervalMs: 5000 })
      if (roleOf(label) === 'voter' && read.ok) ctx.peer(label).stage('results-read')
      return { label, read }
    }))
    for (const r of reads) L.need('results', `X4-${r.label}`, `${r.label} read tallied results`, r.read.ok, { waitedMs: r.read.waitedMs })
    const voters = labels.filter((l) => roleOf(l) === 'voter')
    L.duration('voterResultsMs', Math.max(0, ...reads.filter((r) => voters.includes(r.label)).map((r) => r.read.waitedMs)))

    const tags: string[] = []
    let firstTag = ''
    let equal = true
    for (const r of reads) {
      const result = r.read.value ?? {}
      // a reply that cannot be projected is a differing peer, never a crash
      let tag = 'unreadable'
      try {
        tag = resultsTag(result)
      } catch {
        equal = false
      }
      tags.push(tag)
      if (firstTag.length === 0) firstTag = tag
      if (tag !== firstTag) equal = false
      const counts = Array.isArray(result.counts) ? result.counts.map((c) => String(c)).join('/') : ''
      ctx.out.key(identityKeyName(r.label), `tag=${tag} status=${stringOf(result.status)} valid=${number(result.valid)} counts=${counts} disputed=${number(result.disputed)}`)
    }
    ctx.out.key(RESULTS_IDENTICAL_KEY, `peers=${reads.length} tag=${firstTag} equal=${equal}`)
    L.need('results-identity', 'X5', 'all peers read byte-identical canonical results', equal, { peers: tags.length })
    const officerResult: Record<string, unknown> = reads.find((r) => r.label === 'officer')?.read.value ?? {}
    const counts = Array.isArray(officerResult.counts) ? officerResult.counts.map((c) => number(c)) : []
    // option 0 for every voter but the last, who takes option 1 (election.ts votersChoices)
    const expectedCounts = ctx.shared.expectedCounts ?? `${ctx.opts.voters - 1}/1`
    L.need('results', 'X6', 'the count multiset equals the cast choices',
      [...counts].sort((a, b) => b - a).join('/') === expectedCounts, { counts: counts.join('/'), expected: expectedCounts })
    if (ctx.shared.expectedDisputed !== undefined) {
      const want = ctx.shared.expectedDisputed
      const off = reads.filter((r) => number((r.read.value ?? {}).disputed) !== want).map((r) => r.label)
      L.need('disputed', 'X6b', `every peer's results list ${want} disputed voter(s)`, off.length === 0, { off: off.join(',') })
    }

    // Certification (election.md; schema version 3): opens at Certification Starts, one step before
    // the election closes on the run's timeline. A one-officer authority certifies at threshold 1.
    const certifyAt = ctx.shared.closedAtMs - CERTIFICATION_LEAD_BEFORE_CLOSE_MS + 1000
    while (nowMs(ctx) < certifyAt) await sleep(ctx, 1000)
    const certifyStart = nowMs(ctx)
    const certified = await callVerb(ctx, 'officer', 'officer.certify-election', { network, election, outcome: 'positive', statement: 'vt run' })
    needOk(L, 'certification', 'C1', 'the officer certified the published tally', certified)
    const certification = (certified.ok ? certified.result.certification : undefined) as Record<string, unknown> | undefined
    L.need('certification', 'C2', 'the certification is in effect and positive',
      stringOf(certification?.status) === 'certified' && stringOf(certification?.outcome) === 'positive')
    const listed = await callVerb(ctx, 'officer', 'officer.certifications', { network, election })
    needOk(L, 'certification', 'C3', 'the officer read the certifications back', listed)
    const rows = listed.ok && Array.isArray(listed.result.certifications) ? listed.result.certifications as Array<Record<string, unknown>> : []
    L.need('certification', 'C4', 'exactly one certification, naming the published tally', rows.length === 1 && stringOf(rows[0]?.tallyRoot) === stringOf(certification?.tallyRoot))
    L.duration('certifyMs', nowMs(ctx) - certifyStart)
  }

  const reads = await Promise.all(labels.map((label) => callVerb(ctx, label, readbackKey(label), {})))
  for (let i = 0; i < reads.length; i++) needOk(L, 'reopen-peers', `RB-${labels[i]}`, `${labels[i]} answered readback`, reads[i]!)
  ctx.out.key('PEER-RSS-MB', labels.map((label, i) => `${label}=${reads[i]!.ok ? number(reads[i]!.result.rssMb) : 0}`).join(' '))

  if (ctx.instruments !== null) {
    const pre = await ctx.instruments.forkPrecheck('exit', L.dir, ['officer', 'kh-a', 'kh-b'])
    L.need(`fork-precheck-${pre.token || 'unreadable'}`, 'X7', 'fork precheck at exit', pre.pass)
  }
}
