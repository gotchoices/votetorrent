/**
 * silent-member-absence.harness.spec.ts — how long one silent cohort member blocks reads of a NEVER-WRITTEN table,
 * and whether leaving the strand first (option D) shortens it. RUN_P2P_HARNESS=1 like every *.harness.spec.ts;
 * pending otherwise.
 *
 * Phone run 2026-12-09 (vt-lean-runs/run-autointake-1209, findings 1-2): `AuthorityIntakePolicy` is never written,
 * and optimystic needs EVERY cohort member to vouch for a block's absence. A half-joined, force-stopped or asleep
 * Redmi Voter turned every read of it into `BlockUnavailableError (peers-unreachable)`; the outage outlived the
 * Redmi's force-stop by ~6 min (14:32:47 -> ~14:40 NPT) and ended only when the Redmi came back.
 *
 * Topology: node-A (founder) and node-B (enrolled member) of the two-node harness, in this process; node-C, a
 * Voter-shaped node (nodeClass 'device', cadre invitation redeemed at A, joiner addStrand), in a CHILD process
 * (test/harness/silent-member-child.ts) so it can go silent the way a phone does. strandClusterSize 4 (cadre-core's
 * default, which the apps do not override), so with three nodes every block's cohort is all three.
 *
 * One leg = a fresh A+B harness and strand, C joins, a baseline read with all three up, then C goes silent:
 *   K = SIGKILL (the app process dies; the OS closes its sockets).
 *   S = SIGSTOP (the phone sleeps; sockets stay open and nothing answers).
 *   D = option D: C calls forgetJoinedStrand (stopStrand if that refuses), then SIGKILL 2 s later.
 * Order from SMA_ORDER (default KDDKS), so a fixed order does not confound arm with position.
 *
 * Second pass (2026-12-09): an arm may carry prefixes, comma-separated in SMA_ORDER (e.g. `RK,NS,RNK`):
 *   R = relay: a loopback circuit relay; C has no listen address and its gater refuses every dial that is not to the
 *       relay or a `/p2p-circuit` address, so C reaches A and B only through it (A and B hold reservations on it
 *       and dial each other directly), as a phone does.
 *   N = never synced: C's strand block store never finishes a write, so C is admitted and meshed but its first
 *       sync cannot complete (the Redmi's "join gave up" case); C holds SMA_HOLD_MS (default 30 s) like that,
 *       still not writable, before it goes silent. `cWritable` records whether the stall held.
 *   X = the phones' relay instead of R's plain libp2p one: an in-process CadreNode built exactly as
 *       packages/p2p-probe-host/relay-only.mjs builds it (party `votetorrent-relay`, nodeClass server, strandFilter
 *       none, no relay init, so cadre-core's party relay defaults: no data or duration cap, 128 slots, a 2 h
 *       reservation TTL, and cadre-core's connection monitor, a ping every 35 s with a 30 s deadline). Loopback
 *       ws, not the rig's LAN address. For every relayed leg (R or X) the relay's own reservation store and its
 *       connections to C are watched, and A's control node probes a dial to C every 15 s.
 *
 * Polled every second on A and on B, capped at SMA_CAP_MS (default 180 s, scaled by P2P_HARNESS_TIMEOUT_SCALE):
 *   T1 = Registration.AuthorityIntakePolicy (read once before the silence, as the apps had);
 *   T2 = ElectionRecordValidityPolicy (App schema), on A only, never touched before the silence;
 *   T3 = Registration.RegistrationBridgeKey, on A only, never touched before the silence (a first open, as the
 *        run's "connect failed for table" reads were).
 * Measured: first failure (and its reason), first success after it, the read latency, and A's strand connections
 * to C. Asserted (the item-4 end-to-end check): whenever `readIntakePolicyFrom` fails with peers-unreachable,
 * `readIntakePolicyOrDefault` over the same db gives the default marked `absenceUnconfirmed`. Everything else
 * is reported, not asserted.
 */

import { expect } from 'chai'
import { fork, type ChildProcess } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describeP2PHarness, startTwoNodeHarness, type TwoNodeHarness } from './harness/two-node-strand.js'
import { intakeQueryPortFromDb } from '../src/intake/query-port.js'
import { readIntakePolicyFrom, readIntakePolicyOrDefault } from '../src/intake/policy.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

const SCALE = Number(process.env.P2P_HARNESS_TIMEOUT_SCALE ?? 1)
const ms = (n: number): number => Math.round(n * SCALE)
const CAP_MS = Number(process.env.SMA_CAP_MS ?? ms(180_000))
const ORDER_RAW = (process.env.SMA_ORDER ?? 'KDDKS').toUpperCase()
const ORDER: string[] = (ORDER_RAW.includes(',') ? ORDER_RAW.split(',') : /^[KSD]+$/.test(ORDER_RAW) ? ORDER_RAW.split('') : [ORDER_RAW]).map((t) => t.trim()).filter((t) => /^[RX]?N?[KSD]$/.test(t))
const HOLD_MS = Number(process.env.SMA_HOLD_MS ?? ms(30_000))
const CLUSTER_SIZE = 4
const AUTHORITY_ID = 'authority-never-wrote-a-policy'
const ELECTION_ID = 'election-never-wrote-a-validity-policy'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_DIR = join(HERE, '..')
const CHILD = join(HERE, 'harness', 'silent-member-child.ts')

type Act = 'K' | 'S' | 'D'
interface Arm { label: string, relay: boolean, relayKind: 'loopback' | 'cadre' | null, stall: boolean, act: Act }
function parseArm (token: string): Arm {
  const relayKind = token.startsWith('R') ? 'loopback' : token.startsWith('X') ? 'cadre' : null
  return { label: token, relay: relayKind !== null, relayKind, stall: token.includes('N'), act: token.slice(-1) as Act }
}

interface RelayWatch {
  /** ms from the silence until the relay no longer held a reservation for C's control / strand peer (null: held to the end). */
  ctlReservationGoneMs: number | null
  strandReservationGoneMs: number | null
  /** ms from the silence until the relay had no connection left to C's control / strand peer. */
  ctlConnGoneMs: number | null
  strandConnGoneMs: number | null
  /** Did C's strand node hold a reservation at the silence? */
  strandReserved: boolean
  /** The relay's configured reservation TTL, read back from its store. */
  reservationTtlMs: number | null
  /** A's control node dialling C's control peer every 15 s: at (ms from silence), took ms, outcome. */
  probes: Array<{ at: number, ms: number, outcome: string }>
  watchedMs: number
}

const sleep = async (n: number): Promise<void> => { await new Promise<void>((resolve) => setTimeout(resolve, n)) }

/** 'ok' or the failure's name/reason, walking the cause chain (quereus wraps optimystic's error). */
function classify (err: unknown): string {
  let cur: any = err
  for (let depth = 0; depth <= 5 && cur !== null && typeof cur === 'object'; depth++) {
    if (cur.name === 'BlockUnavailableError') return `BlockUnavailableError(${String(cur.reason ?? '?')})`
    if (cur.name === 'BlockPossiblyStaleError') return 'BlockPossiblyStaleError'
    const m = typeof cur.message === 'string' ? /is unavailable \(([a-z-]+)\)/.exec(cur.message) : null
    if (m) return `BlockUnavailableError(${m[1]})`
    cur = cur.cause
  }
  return `${(err as any)?.name ?? 'Error'}: ${String((err as any)?.message ?? err).slice(0, 120)}`
}

interface Series {
  firstFailMs: number | null
  firstFailReason: string | null
  /** First success AFTER a failure (null: never within the cap, or never failed). */
  recoveredMs: number | null
  /** Failures after the first recovery. */
  relapses: number
  /** Successes after the first recovery. */
  afterRecovery: number
  failures: number
  successes: number
  maxReadMs: number
}

function newSeries (): Series {
  return { firstFailMs: null, firstFailReason: null, recoveredMs: null, relapses: 0, afterRecovery: 0, failures: 0, successes: 0, maxReadMs: 0 }
}

interface LegResult {
  leg: number
  arm: string
  cJoinMs: number
  /** Was C writable when it went silent? (false is the point of an N arm) */
  cWritable: boolean | null
  /** Were A's strand connections to C relayed (`/p2p-circuit`)? */
  aToCRelayed: boolean | null
  relayWatch?: RelayWatch
  baselineAMs: number
  baselineBMs: number
  baselineOk: boolean
  leaveHow?: string
  leaveMs?: number
  leaveError?: string
  a: Series
  b: Series
  t2: Series
  t3: Series
  /** Did A's strand node still hold a connection to C's strand peer at the first failure / at the end? */
  aConnToCAtFail: number | null
  aConnToCAtEnd: number
  fallbackChecks: number
  error?: string
}

interface ChildHandle {
  proc: ChildProcess
  next: (type: string, timeoutMs: number) => Promise<any>
  tail: () => string
}

function spawnChild (): ChildHandle {
  const proc = fork(CHILD, [], {
    cwd: PKG_DIR,
    execArgv: ['--import', './register-ts-node.mjs'],
    env: { ...process.env, TS_NODE_PROJECT: './tsconfig.test.json', FORCE_COLOR: '0' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc']
  })
  const lines: string[] = []
  const keep = (chunk: Buffer): void => {
    for (const l of chunk.toString().split('\n')) {
      if (!l.trim()) continue
      lines.push(l)
      if (l.startsWith('[node-C]')) console.log(`[sma] ${l}`)
    }
    while (lines.length > 40) lines.shift()
  }
  proc.stdout?.on('data', keep)
  proc.stderr?.on('data', keep)
  const inbox: any[] = []
  const waiters: Array<(m: any) => void> = []
  proc.on('message', (m: any) => {
    const w = waiters.shift()
    if (w) w(m)
    else inbox.push(m)
  })
  return {
    proc,
    tail: () => lines.slice(-15).join('\n'),
    next: async (type: string, timeoutMs: number) => {
      const m = inbox.length > 0
        ? inbox.shift()
        : await new Promise<any>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`node-C: no '${type}' within ${timeoutMs}ms`)), timeoutMs)
          waiters.push((msg) => { clearTimeout(timer); resolve(msg) })
        })
      if (m?.type === 'error') throw new Error(`node-C failed: ${m.error}`)
      if (m?.type !== type) throw new Error(`node-C: expected '${type}', got ${JSON.stringify(m)}`)
      return m
    }
  }
}

describeP2PHarness('one silent cohort member and a never-written table (silent member absence)', function () {
  this.timeout(ms(7_200_000))
  const results: LegResult[] = []
  let fallbackChecksTotal = 0
  let relay: any
  let relayAddr = ''
  let cadreRelay: any
  let cadreRelayAddr = ''

  before(async function () {
    this.timeout(ms(120_000))
    if (ORDER.some((t) => t.startsWith('X'))) {
      // relay-only.mjs's node, verbatim where it matters (no relay init: cadre-core's party relay defaults).
      const { CadreNode } = await import('@serfab/cadre-core')
      const { memoryNodeStorage } = await import('@optimystic/db-p2p')
      const { webSockets } = await import('@libp2p/websockets')
      const { generateKeyPair } = await import('@libp2p/crypto/keys')
      const byScope = new Map<string, any>()
      cadreRelay = new CadreNode({
        privateKey: await generateKeyPair('Ed25519'),
        controlNetwork: { partyId: 'votetorrent-relay', bootstrapNodes: [] },
        nodeClass: 'server',
        strandFilter: { mode: 'none' },
        requireSignedSchemas: false,
        storage: {
          open: async (scope: unknown) => {
            const id = typeof scope === 'string' ? scope : JSON.stringify(scope ?? 'default')
            if (!byScope.has(id)) byScope.set(id, memoryNodeStorage())
            return byScope.get(id)
          }
        },
        hibernation: { enabled: false },
        network: { transports: [webSockets()], listenAddrs: ['/ip4/127.0.0.1/tcp/0/ws'] }
      } as any)
      await cadreRelay.start()
      const ctl = cadreRelay.getControlNode()
      cadreRelayAddr = ctl.getMultiaddrs().map((m: any) => m.toString()).find((a: string) => a.includes('/ws/p2p/')) ?? ''
      const store = ctl.services.relay.reservationStore
      console.log(`[sma] cadre relay ${cadreRelayAddr} limits ${JSON.stringify({ applyDefaultLimit: store.applyDefaultLimit, maxReservations: store.maxReservations, reservationTtlMs: store.reservationTtl })}`)
      expect(store.applyDefaultLimit, 'the rig relay is uncapped').to.equal(false)
    }
    if (!ORDER.some((t) => t.startsWith('R'))) return
    const { createLibp2p } = await import('libp2p')
    const { webSockets } = await import('@libp2p/websockets')
    const { noise } = await import('@chainsafe/libp2p-noise')
    const { yamux } = await import('@chainsafe/libp2p-yamux')
    const { identify } = await import('@libp2p/identify')
    const { circuitRelayServer } = await import('@libp2p/circuit-relay-v2')
    relay = await createLibp2p({
      transports: [webSockets()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
      services: { identify: identify(), relay: circuitRelayServer({ reservations: { applyDefaultLimit: false, maxReservations: 128 } }) }
    } as any)
    relayAddr = relay.getMultiaddrs().map((m: any) => m.toString()).find((a: string) => a.includes('/ws')) ?? ''
    expect(relayAddr, 'relay ws address').to.match(/\/ws\/p2p\//)
  })
  let peersUnreachableSeen = 0
  const fallbackLeaks: string[] = []

  after(async function () {
    try { await relay?.stop() } catch { /* idempotent */ }
    try { await cadreRelay?.stop() } catch { /* idempotent */ }
    if (results.length === 0) return
    const f = (s: Series): string => `${s.firstFailMs ?? '-'}/${s.firstFailReason ?? '-'}/${s.recoveredMs ?? 'never'} f${s.failures} s${s.successes} relapse${s.relapses} max${s.maxReadMs}`
    console.log(`[sma] RESULTS cap=${CAP_MS}ms (series = firstFailMs/reason/recoveredMs, counts, slowest read; ms from the silence)`)
    console.log('[sma] leg arm cJoin cWritable relayed baselineA baselineB ok leave | A.T1 | B.T1 | A.T2 | A.T3 | A->C conns at fail/end | fallbackChecks')
    for (const r of results) {
      console.log(`[sma] ${r.leg} ${r.arm} ${r.cJoinMs} ${String(r.cWritable)} ${String(r.aToCRelayed)} ${r.baselineAMs} ${r.baselineBMs} ${String(r.baselineOk)} ${r.leaveHow ?? '-'}${r.leaveMs !== undefined ? `(${r.leaveMs}ms)` : ''}${r.leaveError ? ` [${r.leaveError}]` : ''} | ${f(r.a)} | ${f(r.b)} | ${f(r.t2)} | ${f(r.t3)} | ${r.aConnToCAtFail ?? '-'}/${r.aConnToCAtEnd} | ${r.fallbackChecks}${r.error ? ` ERROR ${r.error}` : ''}`)
    }
    for (const r of results) {
      const w = r.relayWatch
      if (!w) continue
      console.log(`[sma] relay ${r.leg} ${r.arm}: ttl=${w.reservationTtlMs} resvGone ctl=${w.ctlReservationGoneMs ?? 'held'} strand=${w.strandReserved ? (w.strandReservationGoneMs ?? 'held') : 'none'} connGone ctl=${w.ctlConnGoneMs ?? 'held'} strand=${w.strandConnGoneMs ?? 'held'} watched=${w.watchedMs} probes=${w.probes.map((p) => `${p.at}:${p.ms}:${p.outcome}`).join(' ')}`)
    }
    console.log(`[sma] JSON ${JSON.stringify(results)}`)
  })

  async function runLeg (leg: number, arm: Arm): Promise<LegResult> {
    const result: LegResult = {
      leg, arm: arm.label, cJoinMs: 0, cWritable: null, aToCRelayed: null, baselineAMs: 0, baselineBMs: 0, baselineOk: false,
      a: newSeries(), b: newSeries(), t2: newSeries(), t3: newSeries(), aConnToCAtFail: null, aConnToCAtEnd: 0, fallbackChecks: 0
    }
    let harness: TwoNodeHarness | undefined
    let child: ChildHandle | undefined
    let watching = false
    try {
      let extraConfig: Record<string, unknown> | undefined
      const legRelayAddr = arm.relayKind === 'cadre' ? cadreRelayAddr : relayAddr
      if (arm.relay) {
        const { webSockets } = await import('@libp2p/websockets')
        const { circuitRelayTransport } = await import('@libp2p/circuit-relay-v2')
        extraConfig = {
          network: {
            transports: [webSockets(), circuitRelayTransport({ reservationConcurrency: 1 })],
            listenAddrs: ['/ip4/127.0.0.1/tcp/0/ws'],
            relayAddrs: [legRelayAddr],
            requireRelay: false
          }
        }
      }
      harness = await startTwoNodeHarness({ clusterSize: CLUSTER_SIZE, log: () => undefined, ...(extraConfig ? { extraConfig } : {}) })
      const { strandId, dbA, dbB } = await harness.openSharedStrand()
      const portA = intakeQueryPortFromDb(dbA)
      const portB = intakeQueryPortFromDb(dbB)
      const ctlAddr = (harness.nodeA.node.getControlNode()?.getMultiaddrs() ?? []).map((m: any) => m.toString())
        .find((a: string) => a.includes('/ip4/127.0.0.1/') && a.includes('/ws')) ?? ''

      // --- C joins, as a Voter that scanned a join code.
      child = spawnChild()
      const { encoded } = await harness.nodeA.node.createCadreInvitation({ uses: 1, expiresInMs: 15 * 60_000 })
      const aStrandNode = harness.nodeA.node.getStrand(strandId).libp2pNode
      const bStrandNode = harness.nodeB.node.getStrand(strandId).libp2pNode
      child.proc.send({
        type: 'join',
        partyId: harness.partyId,
        bootstrap: ctlAddr,
        invitation: encoded,
        strandId,
        clusterSize: CLUSTER_SIZE,
        ...(arm.relay ? { relayAddr: legRelayAddr } : {}),
        ...(arm.stall ? { stallSync: true, holdMs: HOLD_MS, memberStrandPeers: [aStrandNode.peerId.toString(), bStrandNode.peerId.toString()] } : {})
      })
      const ready = await child.next('ready', ms(240_000) + (arm.stall ? HOLD_MS : 0))
      result.cJoinMs = ready.joinMs
      result.cWritable = ready.writable === true
      const cStrand: string = ready.strandPeerId
      const connsTo = (n: any, peer: string): number => (n.getConnections() ?? []).filter((c: any) => c.remotePeer.toString() === peer).length
      // A never-synced C may be meshed with only one of them; a synced one is expected to reach both.
      const meshed = (): boolean => arm.stall
        ? connsTo(aStrandNode, cStrand) + connsTo(bStrandNode, cStrand) > 0
        : connsTo(aStrandNode, cStrand) > 0 && connsTo(bStrandNode, cStrand) > 0
      for (const deadline = Date.now() + ms(60_000); !meshed(); await sleep(250)) {
        if (Date.now() > deadline) throw new Error(`A/B strand nodes never connected to C (A=${connsTo(aStrandNode, cStrand)} B=${connsTo(bStrandNode, cStrand)})`)
      }
      const aToC = [...aStrandNode.getConnections(), ...bStrandNode.getConnections()].filter((c: any) => c.remotePeer.toString() === cStrand)
      result.aToCRelayed = aToC.length === 0 ? null : aToC.every((c: any) => String(c.remoteAddr).includes('/p2p-circuit'))
      if (!arm.stall) await sleep(5000)

      // --- Baseline: all three up. The absence is confirmed by everyone, so the read gives the default.
      let t = Date.now()
      const baseA = await readIntakePolicyFrom(portA, AUTHORITY_ID)
      result.baselineAMs = Date.now() - t
      t = Date.now()
      const baseB = await readIntakePolicyFrom(portB, AUTHORITY_ID)
      result.baselineBMs = Date.now() - t
      result.baselineOk = baseA.isDefault && baseB.isDefault && baseA.revision === 0
      console.log(`[sma] leg ${leg} ${arm.label}: C ready in ${result.cJoinMs}ms writable=${String(result.cWritable)} relayed=${String(result.aToCRelayed)}; baseline A ${result.baselineAMs}ms B ${result.baselineBMs}ms default=${String(result.baselineOk)}`)

      // --- C goes silent.
      if (arm.act === 'D') {
        child.proc.send({ type: 'leave' })
        const left = await child.next('left', ms(60_000))
        result.leaveHow = left.how
        result.leaveMs = left.ms
        if (left.error) result.leaveError = left.error
        await sleep(2000)
      }
      // The relay side, for relayed legs: its reservation store and its connections to C, from the silence on.
      const relayCtl = arm.relayKind === 'cadre' ? cadreRelay.getControlNode() : arm.relayKind === 'loopback' ? relay : undefined
      const store = relayCtl?.services?.relay?.reservationStore
      const cCtl: string = ready.ctlPeerId
      const { peerIdFromString } = await import('@libp2p/peer-id')
      const held = (peer: string): boolean => store?.get(peerIdFromString(peer)) != null
      const relayConns = (peer: string): number => (relayCtl?.getConnections(peerIdFromString(peer)) ?? []).length
      const watch: RelayWatch | undefined = relayCtl
        ? {
            ctlReservationGoneMs: null,
            strandReservationGoneMs: null,
            ctlConnGoneMs: null,
            strandConnGoneMs: null,
            strandReserved: held(cStrand),
            reservationTtlMs: store?.reservationTtl ?? null,
            probes: [],
            watchedMs: 0
          }
        : undefined
      if (watch) {
        result.relayWatch = watch
        console.log(`[sma] leg ${leg} ${arm.label}: at silence relay holds C ctl resv=${String(held(cCtl))} strand resv=${String(watch.strandReserved)} conns ctl=${relayConns(cCtl)} strand=${relayConns(cStrand)}`)
      }

      const t0 = Date.now()
      child.proc.kill(arm.act === 'S' ? 'SIGSTOP' : 'SIGKILL')

      watching = watch !== undefined
      const watcher = (async () => {
        while (watching && watch) {
          const at = Date.now() - t0
          if (watch.ctlReservationGoneMs === null && !held(cCtl)) watch.ctlReservationGoneMs = at
          if (watch.strandReserved && watch.strandReservationGoneMs === null && !held(cStrand)) watch.strandReservationGoneMs = at
          if (watch.ctlConnGoneMs === null && relayConns(cCtl) === 0) watch.ctlConnGoneMs = at
          if (watch.strandConnGoneMs === null && relayConns(cStrand) === 0) watch.strandConnGoneMs = at
          watch.watchedMs = at
          await sleep(250)
        }
      })()
      const prober = (async () => {
        const aCtlNode = harness!.nodeA.node.getControlNode()
        while (watching && watch) {
          const at = Date.now() - t0
          const existing = (aCtlNode.getConnections(peerIdFromString(cCtl)) ?? []).length
          const p0 = Date.now()
          let outcome = existing > 0 ? 'ok(existing)' : 'ok'
          try {
            await aCtlNode.dial(peerIdFromString(cCtl), { signal: AbortSignal.timeout(ms(60_000)) })
          } catch (err) {
            outcome = `${(err as Error)?.name ?? 'Error'}:${String((err as Error)?.message ?? '').replace(/\s+/g, ' ').slice(0, 80)}`
          }
          watch.probes.push({ at, ms: Date.now() - p0, outcome })
          for (const until = Date.now() + 15_000; watching && Date.now() < until;) await sleep(250)
        }
      })()

      const readOnce = async (series: Series, read: () => Promise<unknown>, onFail?: (reason: string) => Promise<void>): Promise<void> => {
        const r0 = Date.now()
        let reason: string | null = null
        try {
          await read()
        } catch (err) {
          reason = classify(err)
        }
        const at = Date.now() - t0
        series.maxReadMs = Math.max(series.maxReadMs, Date.now() - r0)
        if (reason === null) {
          series.successes++
          if (series.recoveredMs !== null) series.afterRecovery++
          if (series.failures > 0 && series.recoveredMs === null) series.recoveredMs = at
        } else {
          series.failures++
          if (series.recoveredMs !== null) series.relapses++
          if (series.firstFailMs === null) { series.firstFailMs = at; series.firstFailReason = reason }
          await onFail?.(reason)
        }
      }

      const t2Read = async (): Promise<unknown> => {
        const rows: unknown[] = []
        for await (const row of dbA.eval('select RegistrantValidityDays from ElectionRecordValidityPolicy where ElectionId = :e', { e: ELECTION_ID })) rows.push(row)
        return rows
      }

      const t3Read = async (): Promise<unknown> => {
        const rows: unknown[] = []
        for await (const row of dbA.eval('select count(*) as n from Registration.RegistrationBridgeKey', {})) rows.push(row)
        return rows
      }

      while (Date.now() - t0 < CAP_MS) {
        await readOnce(result.a, async () => await readIntakePolicyFrom(portA, AUTHORITY_ID), async (reason) => {
          if (result.aConnToCAtFail === null) result.aConnToCAtFail = connsTo(aStrandNode, cStrand)
          if (reason === 'BlockUnavailableError(peers-unreachable)') {
            peersUnreachableSeen++
            // Item 4, end to end: the same silence gives the default through the fallback reader.
            // A fallback read may itself race into a confirmed absence (a plain default) or meet another
            // failure kind; it must never let peers-unreachable through.
            try {
              const view = await readIntakePolicyOrDefault(portA, AUTHORITY_ID)
              expect(view.isDefault, 'fallback view is the default').to.equal(true)
              expect(view.reassociationMode).to.equal('manual')
              expect(view.restBridgeUrl).to.equal(null)
              if (view.absenceUnconfirmed === true) { result.fallbackChecks++; fallbackChecksTotal++ }
            } catch (err) {
              const why = classify(err)
              if (why.includes('peers-unreachable')) fallbackLeaks.push(`leg ${leg}: ${why}`)
            }
          }
        })
        await readOnce(result.b, async () => await readIntakePolicyFrom(portB, AUTHORITY_ID))
        await readOnce(result.t2, t2Read)
        await readOnce(result.t3, t3Read)
        // Done once every series has stayed good for 10 reads (after a recovery, or from the start), and on a
        // relayed leg once the relay has dropped its connections to C (its reservation lives the full TTL).
        const readsDone = [result.a, result.b, result.t2, result.t3].every((s) => s.recoveredMs !== null ? s.afterRecovery >= 10 : (s.failures === 0 && s.successes >= 10))
        const relayDone = watch === undefined || (watch.ctlConnGoneMs !== null && watch.strandConnGoneMs !== null && watch.probes.length >= 2)
        const done = readsDone && relayDone
        if (done) break
        await sleep(1000)
      }
      result.aConnToCAtEnd = connsTo(aStrandNode, cStrand)
      watching = false
      await watcher
      await prober
    } catch (err) {
      result.error = `${(err as Error)?.name}: ${String((err as Error)?.message).slice(0, 300)}`
      if (child) console.log(`[sma] leg ${leg} node-C tail:\n${child.tail()}`)
    } finally {
      watching = false
      try { child?.proc.kill('SIGKILL') } catch { /* gone */ }
      try { await harness?.stop() } catch { /* idempotent */ }
    }
    return result
  }

  for (const [i, token] of ORDER.entries()) {
    it(`leg ${i + 1} (${token}): reads of a never-written table after node-C goes silent`, async function () {
      this.timeout(CAP_MS + HOLD_MS + ms(600_000))
      const r = await runLeg(i + 1, parseArm(token))
      results.push(r)
      const f = (s: Series): string => `firstFail=${s.firstFailMs ?? '-'} (${s.firstFailReason ?? '-'}) recovered=${s.recoveredMs ?? 'never'} f=${s.failures} s=${s.successes} relapses=${s.relapses} maxRead=${s.maxReadMs}`
      console.log(`[sma] leg ${r.leg} ${r.arm}: A.T1 ${f(r.a)} | B.T1 ${f(r.b)} | A.T2 ${f(r.t2)} | A.T3 ${f(r.t3)} | A->C conns ${r.aConnToCAtFail ?? '-'}/${r.aConnToCAtEnd} | fallback ok ${r.fallbackChecks}${r.error ? ` | ERROR ${r.error}` : ''}`)
      expect(r.error, 'leg ran to the end').to.equal(undefined)
      expect(r.baselineOk, 'with all three up, the never-written table reads as the default').to.equal(true)
    })
  }

  it('the fallback reader gave the default on every peers-unreachable read (item 4, end to end)', function () {
    if (peersUnreachableSeen === 0) this.skip()
    expect(fallbackLeaks, 'readIntakePolicyOrDefault never lets peers-unreachable through').to.deep.equal([])
    expect(fallbackChecksTotal, 'readIntakePolicyOrDefault marked absenceUnconfirmed at least once').to.be.greaterThan(0)
  })
})
