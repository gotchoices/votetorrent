/**
 * parked-write-reads.harness.spec.ts — do node-A's reads wait behind its own write when a cohort member is dead,
 * and does `routeReadsPastParkedWrites` let them answer? RUN_P2P_HARNESS=1 like every *.harness.spec.ts.
 *
 * Device run 2026-12-10 (`.planning/todos/pending/2026-12-10-officer-reads-block-on-dead-voter.md`): with one Voter
 * dead, the iPhone officer's election loads queued for ~11 min and finished in start order once the Voter came
 * back, while the Samsung Authority on the same strand read in 92-266 ms. The suspected cause is a strand write on
 * the iPhone parked in its commit, holding Quereus's exec mutex.
 *
 * Topology: the two-node harness (A founder, B member) in this process plus PWR_CHILDREN (default 1) Voter-shaped
 * children (test/harness/silent-member-child.ts), strandClusterSize 4. Child 1 goes silent (PWR_SIGNAL: KILL, the
 * default, or STOP, a sleeping phone whose sockets stay open); the others stay up.
 *
 * Arms (PWR_ORDER, default PRC):
 *   P = plain: after the kill, A starts a write (TidHighWater insert) and does not await it; A's reads are plain.
 *   R = routed: the same, with routeReadsPastParkedWrites(dbA) applied first (what NetworksEngine now does).
 *   C = control: the kill, no write, plain reads.
 * Reads on A, one after another, ~1/s: the seed row of TidHighWater (a block that exists) and count(*).
 * Measured: the write's duration and outcome; per read, its latency and whether it overlapped the write.
 * Reported, not asserted, except that each leg ran and the baseline read worked.
 */

import { expect } from 'chai'
import { fork, type ChildProcess } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeP2PHarness, startTwoNodeHarness, type TwoNodeHarness } from './harness/two-node-strand.js'
import { routeReadsPastParkedWrites } from '../src/database/committed-reads.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

const SCALE = Number(process.env.P2P_HARNESS_TIMEOUT_SCALE ?? 1)
const ms = (n: number): number => Math.round(n * SCALE)
const CAP_MS = Number(process.env.PWR_CAP_MS ?? ms(360_000))
const ORDER = (process.env.PWR_ORDER ?? 'PRC').toUpperCase().split('').filter((t) => /^[PRC]$/.test(t))
const CHILDREN = Math.max(1, Number(process.env.PWR_CHILDREN ?? 1))
const CLUSTER_SIZE = 4
/** KILL: the app dies and the OS closes its sockets. STOP: the phone sleeps; sockets stay open and nothing answers. */
const SIGNAL = (process.env.PWR_SIGNAL ?? 'KILL').toUpperCase() === 'STOP' ? 'SIGSTOP' : 'SIGKILL'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = join(HERE, '..')
const CHILD = join(HERE, 'harness', 'silent-member-child.ts')

const sleep = async (n: number): Promise<void> => { await new Promise<void>((resolve) => setTimeout(resolve, n)) }

interface ReadSample { at: number, ms: number, kind: 'seed' | 'count', ok: boolean, duringWrite: boolean, sawParked?: boolean, error?: string }

interface LegResult {
  leg: number
  arm: string
  children: number
  baselineMs: number
  writeMs: number | null
  writeOutcome: string | null
  reads: ReadSample[]
  readsDuringWrite: number
  maxReadDuringWriteMs: number
  maxReadMs: number
  /** A read was still unanswered when the cap ran out. */
  stalledAtCapMs: number | null
  routedReads?: number
  error?: string
}

interface ChildHandle { proc: ChildProcess, next: (type: string, timeoutMs: number) => Promise<any>, tail: () => string }

function spawnChild (name: string): ChildHandle {
  const proc = fork(CHILD, [], {
    cwd: PKG_DIR,
    execArgv: ['--import', './register-ts-node.mjs'],
    env: { ...process.env, TS_NODE_PROJECT: './tsconfig.test.json', FORCE_COLOR: '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  })
  const lines: string[] = []
  const keep = (chunk: Buffer): void => {
    for (const l of chunk.toString().split('\n')) if (l.trim()) lines.push(`${name} ${l}`)
    while (lines.length > 40) lines.shift()
  }
  proc.stdout?.on('data', keep)
  proc.stderr?.on('data', keep)
  const inbox: any[] = []
  const waiters: Array<(m: any) => void> = []
  proc.on('message', (m: any) => { const w = waiters.shift(); if (w) w(m); else inbox.push(m) })
  return {
    proc,
    tail: () => lines.slice(-15).join('\n'),
    next: async (type: string, timeoutMs: number) => {
      const m = inbox.length > 0
        ? inbox.shift()
        : await new Promise<any>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`${name}: no '${type}' within ${timeoutMs}ms`)), timeoutMs)
          waiters.push((msg) => { clearTimeout(timer); resolve(msg) })
        })
      if (m?.type === 'error') throw new Error(`${name} failed: ${m.error}`)
      if (m?.type !== type) throw new Error(`${name}: expected '${type}', got ${JSON.stringify(m)}`)
      return m
    }
  }
}

function why (err: unknown): string {
  let cur: any = err
  for (let depth = 0; depth <= 5 && cur !== null && typeof cur === 'object'; depth++) {
    if (cur.name === 'BlockUnavailableError') return `BlockUnavailableError(${String(cur.reason ?? '?')})`
    cur = cur.cause
  }
  return `${(err as any)?.name ?? 'Error'}: ${String((err as any)?.message ?? err).replace(/\s+/g, ' ').slice(0, 120)}`
}

describeP2PHarness('reads beside a write parked on a dead cohort member (parked write reads)', function () {
  this.timeout(ms(7_200_000))
  const results: LegResult[] = []

  after(function () {
    if (results.length === 0) return
    console.log(`[pwr] RESULTS cap=${CAP_MS}ms children=${CHILDREN} signal=${SIGNAL} (ms from the silence)`)
    console.log('[pwr] leg arm baseline | write ms/outcome | reads during write (max ms) | max read ms | stalled at cap | routed')
    for (const r of results) {
      console.log(`[pwr] ${r.leg} ${r.arm} ${r.baselineMs} | ${r.writeMs ?? '-'}/${r.writeOutcome ?? '-'} | ${r.readsDuringWrite} (${r.maxReadDuringWriteMs}) | ${r.maxReadMs} | ${r.stalledAtCapMs ?? '-'} | ${r.routedReads ?? '-'}${r.error ? ` ERROR ${r.error}` : ''}`)
    }
    console.log(`[pwr] JSON ${JSON.stringify(results)}`)
  })

  async function runLeg (leg: number, arm: string): Promise<LegResult> {
    const result: LegResult = { leg, arm, children: CHILDREN, baselineMs: 0, writeMs: null, writeOutcome: null, reads: [], readsDuringWrite: 0, maxReadDuringWriteMs: 0, maxReadMs: 0, stalledAtCapMs: null }
    let harness: TwoNodeHarness | undefined
    const children: ChildHandle[] = []
    try {
      harness = await startTwoNodeHarness({ clusterSize: CLUSTER_SIZE, log: () => undefined })
      const { strandId, dbA } = await harness.openSharedStrand()
      await dbA.exec("insert into TidHighWater (Namespace, HighWater) values ('pwr-seed', 1)")
      const ctlAddr = (harness.nodeA.node.getControlNode()?.getMultiaddrs() ?? []).map((m: any) => m.toString())
        .find((a: string) => a.includes('/ip4/127.0.0.1/') && a.includes('/ws')) ?? ''
      const aStrandNode = harness.nodeA.node.getStrand(strandId).libp2pNode
      const connsTo = (n: any, peer: string): number => (n.getConnections() ?? []).filter((c: any) => c.remotePeer.toString() === peer).length

      for (let i = 0; i < CHILDREN; i++) {
        const child = spawnChild(`[C${i + 1}]`)
        children.push(child)
        const { encoded } = await harness.nodeA.node.createCadreInvitation({ uses: 1, expiresInMs: 15 * 60_000 })
        child.proc.send({ type: 'join', partyId: harness.partyId, bootstrap: ctlAddr, invitation: encoded, strandId, clusterSize: CLUSTER_SIZE })
        const ready = await child.next('ready', ms(240_000))
        for (const deadline = Date.now() + ms(60_000); connsTo(aStrandNode, ready.strandPeerId) === 0; await sleep(250)) {
          if (Date.now() > deadline) throw new Error(`A never connected to C${i + 1}'s strand node`)
        }
        console.log(`[pwr] leg ${leg} ${arm}: C${i + 1} ready in ${ready.joinMs}ms writable=${String(ready.writable)}`)
      }
      await sleep(5000)

      const readSeed = async (): Promise<boolean> => {
        let parked = false
        for await (const row of dbA.eval("select Namespace from TidHighWater where Namespace in ('pwr-seed', 'pwr-parked')")) if (row.Namespace === 'pwr-parked') parked = true
        return parked
      }
      const readCount = async (): Promise<void> => { for await (const _ of dbA.eval('select count(*) as n from TidHighWater')) { /* drain */ } }

      const tBase = Date.now()
      await readSeed()
      result.baselineMs = Date.now() - tBase
      const routing = arm === 'R' ? routeReadsPastParkedWrites(dbA) : undefined

      const t0 = Date.now()
      children[0]!.proc.kill(SIGNAL)
      console.log(`[pwr] leg ${leg} ${arm}: C1 ${SIGNAL}`)
      await sleep(1000)

      let writeSettled = arm === 'C'
      let writeStartedAt = 0
      if (arm !== 'C') {
        writeStartedAt = Date.now()
        void dbA.exec("insert into TidHighWater (Namespace, HighWater) values ('pwr-parked', 2)").then(
          () => { result.writeOutcome = 'ok' },
          (err) => { result.writeOutcome = why(err) }
        ).finally(() => {
          writeSettled = true
          result.writeMs = Date.now() - writeStartedAt
          console.log(`[pwr] leg ${leg} ${arm}: write settled in ${result.writeMs}ms: ${result.writeOutcome}`)
        })
        await sleep(200)
      }

      let afterWrite = 0
      while (Date.now() - t0 < CAP_MS) {
        for (const kind of ['seed', 'count'] as const) {
          const duringWrite = !writeSettled
          const r0 = Date.now()
          let sample: ReadSample
          const left = CAP_MS - (r0 - t0)
          const read = (kind === 'seed' ? readSeed() : readCount().then(() => undefined)).then(
            (parked) => ({ ok: true, parked }),
            (err) => ({ ok: false, error: why(err) })
          )
          const outcome: any = await Promise.race([read, sleep(Math.max(left, 1000)).then(() => null)])
          if (outcome === null) {
            result.stalledAtCapMs = Date.now() - t0
            console.log(`[pwr] leg ${leg} ${arm}: a ${kind} read started at ${r0 - t0}ms was still waiting at the cap`)
            break
          }
          sample = { at: r0 - t0, ms: Date.now() - r0, kind, ok: outcome.ok, duringWrite, ...(outcome.parked !== undefined ? { sawParked: outcome.parked } : {}), ...(outcome.error ? { error: outcome.error } : {}) }
          result.reads.push(sample)
          result.maxReadMs = Math.max(result.maxReadMs, sample.ms)
          if (duringWrite) { result.readsDuringWrite++; result.maxReadDuringWriteMs = Math.max(result.maxReadDuringWriteMs, sample.ms) }
          if (sample.ms > 2000 || !sample.ok) console.log(`[pwr] leg ${leg} ${arm}: ${kind} read at ${sample.at}ms took ${sample.ms}ms ok=${String(sample.ok)}${sample.error ? ` ${sample.error}` : ''} duringWrite=${String(duringWrite)}`)
        }
        if (result.stalledAtCapMs !== null) break
        if (writeSettled) afterWrite++
        if (writeSettled && afterWrite >= 10 && Date.now() - t0 > 30_000) break
        await sleep(1000)
      }
      if (routing) result.routedReads = routing.routedReads()
    } catch (err) {
      result.error = `${(err as Error)?.name}: ${String((err as Error)?.message).slice(0, 300)}`
      for (const c of children) console.log(`[pwr] leg ${leg} child tail:\n${c.tail()}`)
    } finally {
      for (const c of children) { try { c.proc.kill('SIGKILL') } catch { /* gone */ } }
      try { await harness?.stop() } catch { /* idempotent */ }
    }
    return result
  }

  for (const [i, arm] of ORDER.entries()) {
    it(`leg ${i + 1} (${arm}): reads on A after a cohort member dies`, async function () {
      this.timeout(CAP_MS + ms(900_000))
      const r = await runLeg(i + 1, arm)
      results.push(r)
      console.log(`[pwr] leg ${r.leg} ${r.arm}: write ${r.writeMs ?? '-'}ms ${r.writeOutcome ?? '-'}; ${r.readsDuringWrite} reads during it, slowest ${r.maxReadDuringWriteMs}ms; slowest overall ${r.maxReadMs}ms; stalled at cap ${r.stalledAtCapMs ?? '-'}; routed ${r.routedReads ?? '-'}${r.error ? `; ERROR ${r.error}` : ''}`)
      expect(r.error, 'leg ran to the end').to.equal(undefined)
    })
  }
})
