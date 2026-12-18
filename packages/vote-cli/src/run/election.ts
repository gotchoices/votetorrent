// runElection: the `vt run election` orchestrator core. Order: refuse a stale build, refuse an over-budget
// topology (both before any disk or process side effect), create <state>/{ev,secrets} and ev/driver.log,
// build the run's secret registry, masker, line writer and leg runner, run the legs with lazily started,
// per-party isolated daemons, mark p1/p2 once each, and in every case stop the daemons, scan the evidence
// for registered secrets, write results.json once and end with SUMMARY as the last line (exit 0/1).

import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { writeApprovalTokenFile } from '../approval/token.js'
import { EXIT, type ExitCode } from '../cli/exit-codes.js'
import type { CliIo } from '../cli/run-cli.js'
import { StaleBuildError, assertFreshBuild } from '../engine.js'
import { DaemonBootError, createDaemonLauncher, kindOfLabel, roleOfLabel, type DaemonHandle, type DaemonLauncherOptions, type DaemonSpec } from './daemon-launcher.js'
import { ELECTION_LEGS, type ElectionLeg, type RunContext, type RunPeer, type RunShared } from './election-legs.js'
import { createRunInstruments, type RunInstruments } from './instruments/run-instruments.js'
import { d14Verdict } from './instruments/wall.js'
import { LegFail, SOFT_TOKENS, createLegRunner, type LegD14, type LegD14Snapshot } from './legs.js'
import { authorityLabels, peerLabels, type RunOptions } from './options.js'
import { hasNonMemberRelay } from '@votetorrent/workflows'
import { RELAY_ENV_MAX, readRelayEnv, writeRelayEnv } from '../relay/relay-env.js'
import { createRunOutput } from './output.js'
import { assertPeerBudget, defaultMaxPeers } from './peer-budget.js'
import { RESULTS_TOOL, buildResults, exitCodeFor, summaryLine, writeResults } from './results.js'
import { SecretRegistry, createLineMasker, registerRelay } from './secret-scan.js'

export interface RunDeps {
  io: CliIo
  legs?: readonly ElectionLeg[]
  assertFresh?: () => unknown
  launcherFactory?: typeof createDaemonLauncher
  launcherOverrides?: Partial<DaemonLauncherOptions>
  nowMs?: () => number
  perfNow?: () => number
  /** A scripted clock may advance instantly instead of waiting on a real timer. */
  sleepMs?: (ms: number) => Promise<void>
  /** Instruments seam: the scripted tier supplies a stub RunInstruments. */
  instrumentsFactory?: (opts: Parameters<typeof createRunInstruments>[0]) => RunInstruments | null
  totalmem?: number
  handleSignals?: boolean
}

const SECRET_NAME_RE = /^[a-z0-9][a-z0-9.-]*$/

/** The file a relaying daemon writes its own address to (daemon/main.ts RELAY_SERVER_FILE; not imported, it loads the engine). */
export const RUN_RELAY_SERVER_FILE = 'relay-server.env'

/** The host a relaying peer listens on: the relay.env's LAN_IP when it names one, else loopback. */
export function relayPeerHost (relayEnvText: string): string {
  for (const line of relayEnvText.split('\n')) {
    const m = /^LAN_IP=(\d{1,3}(?:\.\d{1,3}){3})\s*$/.exec(line)
    if (m?.[1] !== undefined) return m[1]
  }
  return '127.0.0.1'
}

/** `--relay-peers`: which labels relay, on which listen address each (ports portBase, portBase+1, ...). */
export function relayPeerListen (opts: Pick<RunOptions, 'keyholders' | 'relayPeers'>, host: string): Record<string, string> {
  if (opts.relayPeers === undefined) return {}
  const { count, portBase } = opts.relayPeers
  return Object.fromEntries(authorityLabels(opts.keyholders).slice(0, count).map((label, i) => [label, `/ip4/${host}/tcp/${portBase + i}/ws`]))
}
const CRASH_MESSAGE_CHARS = 200

function errorName (e: unknown): string {
  const n = typeof e === 'object' && e !== null ? (e as { name?: unknown }).name : undefined
  const clean = typeof n === 'string' ? n.replace(/[^A-Za-z0-9_.-]/g, '') : ''
  return clean.length > 0 ? clean : 'Error'
}

function errorMessage (e: unknown): string {
  if (typeof e === 'object' && e !== null && typeof (e as { message?: unknown }).message === 'string') return (e as { message: string }).message
  try {
    return String(e)
  } catch {
    return 'unprintable'
  }
}

export async function runElection (opts: RunOptions, deps: RunDeps): Promise<ExitCode> {
  const { io } = deps
  const legs = deps.legs ?? ELECTION_LEGS
  const nowMs = deps.nowMs ?? Date.now
  const voidLine = (reason: string, extra: Record<string, unknown> = {}): void => {
    io.out('RESULT ' + JSON.stringify({ tool: RESULTS_TOOL, verdict: 'VOID', reason, ...extra }) + '\n')
  }

  // 1. a stale dist makes every result vacuous: refuse first
  try {
    (deps.assertFresh ?? assertFreshBuild)()
  } catch (e) {
    io.err('vt run: refused stale-build\n')
    voidLine('stale-build', { code: e instanceof StaleBuildError ? e.code : 'error' })
    return EXIT.USAGE
  }

  // 2. the peer budget, before any mkdir or spawn
  const labels = peerLabels(opts)
  const requested = labels.length
  const max = opts.maxPeers ?? defaultMaxPeers(deps.totalmem)
  try {
    assertPeerBudget(requested, max)
  } catch {
    io.err(`vt run: refused max-peers requested=${requested} max=${max}\n`)
    voidLine('max-peers', { requested, max })
    return EXIT.USAGE
  }

  // 3. the state layout: evidence is never overwritten
  const stateDir = opts.stateDir
  const evDir = join(stateDir, 'ev')
  const secretsDir = join(stateDir, 'secrets')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  try {
    mkdirSync(evDir, { mode: 0o700 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      io.err('vt run: refused state-used\n')
      voidLine('state-used')
      return EXIT.USAGE
    }
    throw e
  }
  mkdirSync(secretsDir, { mode: 0o700 })
  const driverFd = openSync(join(evDir, 'driver.log'), 'wx', 0o600)

  // 4. secrets, masker, line writer, leg runner
  const registry = new SecretRegistry()
  // One approval token per peer, written 0600 and registered by file path only. The budget was
  // asserted above, before this (or any other) disk side effect.
  for (const label of labels) {
    const path = join(secretsDir, `${label}.token`)
    writeApprovalTokenFile(path)
    registry.registerFile(path, { windows: true })
  }
  registerRelay(registry, opts.relayEnvPath, opts.relayMultiaddr)
  // --relay-peers (T4): the relaying peers' listen addresses are private, so they are secrets too
  let relayEnvText = ''
  try {
    relayEnvText = readFileSync(opts.relayEnvPath, 'utf8')
  } catch {
    relayEnvText = ''
  }
  const relayListen = relayPeerListen(opts, relayPeerHost(relayEnvText))
  const relayLabels = Object.keys(relayListen)
  for (const addr of Object.values(relayListen)) registry.register(addr)
  const poolEnvPath = join(secretsDir, 'relay-pool.env')
  const mask = createLineMasker({ registry, stateDir })
  const out = createRunOutput({
    write: (line) => {
      io.out(line + '\n')
      writeSync(driverFd, line + '\n')
    },
    mask,
    nowMs,
    ...(deps.perfNow !== undefined ? { perfNow: deps.perfNow } : {}),
    ...(opts.marksFile !== undefined ? { marksFile: opts.marksFile } : {})
  })
  let resolveAbort!: (reason: string) => void
  const abort = new Promise<string>((resolve) => {
    resolveAbort = resolve
  })
  const launcherOptions: DaemonLauncherOptions = {
    stateDir,
    party: opts.party,
    relayEnvPath: opts.relayEnvPath,
    evDir,
    registry,
    mask,
    cpuProf: opts.cpuProf,
    instruments: opts.instruments,
    ...(opts.profile ? { profile: true } : {}),
    nowMs,
    onStep: (w) => {
      runner.steps.push(w)
    },
    ...(opts.debug !== undefined ? { debug: opts.debug } : {}),
    ...(opts.importFile !== undefined ? { importFile: opts.importFile } : {}),
    ...(opts.ping !== undefined ? { ping: opts.ping } : {}),
    ...(relayLabels.length > 0 ? { relayPlan: { listen: relayListen, poolEnvPath } } : {}),
    ...(deps.launcherOverrides ?? {})
  }
  const launcher = deps.launcherFactory !== undefined ? deps.launcherFactory(launcherOptions) : createDaemonLauncher(launcherOptions)
  const instruments = opts.instruments
    ? (deps.instrumentsFactory ?? createRunInstruments)({
      enabled: true,
      stateDir,
      party: opts.party,
      evDir,
      launcher,
      out,
      ...(deps.nowMs !== undefined ? { nowMs } : {})
    })
    : null
  const d14: LegD14 | undefined = instruments === null ? undefined : {
    async snapshot () {
      return { wall: instruments.wall.snapshot(), probe: await instruments.probeSnapshot() }
    },
    async verdict (before, after) {
      return d14Verdict({
        before: before.wall,
        after: after.wall,
        probeBefore: before.probe,
        probeAfter: after.probe,
        probeInstalled: after.probe.installed
      })
    }
  }
  const runner = createLegRunner({ evDir, flagsDir: secretsDir, out, mask, nowMs, ...(deps.perfNow !== undefined ? { perfNow: deps.perfNow } : {}), ...(d14 !== undefined ? { d14 } : {}), abort })
  const startedAt = new Date(nowMs()).toISOString()
  out.key('VT-START', `at=${startedAt} party=${opts.party} peers=${requested} maxPeers=${max}`)
  out.runMark('p1-start')

  // 5. watchdog and signals
  const alarm = setTimeout(() => resolveAbort('alarm'), opts.alarmS * 1000)
  alarm.unref()
  const onSignal = (): void => resolveAbort('interrupted')
  if (deps.handleSignals === true) {
    process.on('SIGINT', onSignal)
    process.on('SIGTERM', onSignal)
  }

  // 6. the run context. A failed or aborted leg leaves its parallel branches (voter flows, the officer
  // loop) pending; once the legs are over, their next call or sleep ends them, so no branch polls a
  // stopped daemon and the process can exit right after SUMMARY.
  let over = false
  const endIfOver = (): void => {
    if (over) throw new LegFail('FAIL', 'interrupted')
  }
  const groupOf = (label: string): string[] => (opts.colocate?.includes(label) === true ? [...opts.colocate] : [label])
  const starts = new Map<string, Promise<void>>()
  const startGroup = (group: string[]): Promise<void> => {
    const primary = group[0] as string
    let p = starts.get(primary)
    if (p === undefined) {
      const spec: DaemonSpec = { label: primary, role: roleOfLabel(primary), kind: kindOfLabel(primary), labels: group }
      // every non-relaying peer takes the pool file, so it starts only once the relaying peers are up
      const before = relayLabels.length > 0 && !relayLabels.includes(primary) ? relayPoolReady() : Promise.resolve()
      p = before.then(() => launcher.start(spec)).then(() => undefined)
      p.catch(() => undefined)
      starts.set(primary, p)
    }
    return p
  }
  // --relay-peers: start the relaying peers, then write the pool (the static relays, then each relaying
  // peer's own address) as a 0600 relay.env that every other peer takes. Ports and counts only on stdout.
  let poolReady: Promise<void> | undefined
  const relayPoolReady = (): Promise<void> => {
    poolReady ??= (async () => {
      await Promise.all(relayLabels.map((label) => startGroup([label])))
      let pool: string[]
      try {
        const own = relayLabels.map((label) => readRelayEnv(join(stateDir, opts.party, label, RUN_RELAY_SERVER_FILE)).multiaddr)
        const statics = readRelayEnv(opts.relayEnvPath).multiaddrs
        // F-S4-1: a joiner needs a relay that is not a member, and every relaying peer is one; the static relay
        // must be a different relay from all of them
        if (!hasNonMemberRelay(statics, own)) throw new LegFail('FAIL', 'relay-pool-no-non-member')
        pool = [...statics, ...own]
        if (pool.length > RELAY_ENV_MAX) throw new LegFail('FAIL', 'relay-pool-too-many')
        writeRelayEnv(poolEnvPath, pool)
      } catch (e) {
        if (e instanceof LegFail) throw e
        throw new LegFail('FAIL', 'relay-pool')
      }
      registerRelay(registry, poolEnvPath, pool[0] as string)
      const ports = relayLabels.map((label) => /\/tcp\/(\d+)\//.exec(relayListen[label] ?? '')?.[1] ?? '?')
      out.key('RELAY-PEERS', `count=${relayLabels.length} peers=${relayLabels.join(',')} ports=${ports.join(',')} pool=${pool.length}`)
    })()
    poolReady.catch(() => undefined)
    return poolReady
  }
  const peers = new Map<string, RunPeer>()
  const peer = (label: string): RunPeer => {
    if (!labels.includes(label)) throw new TypeError('run: unknown-peer')
    let p = peers.get(label)
    if (p !== undefined) return p
    const ready = async (): Promise<void> => {
      try {
        await startGroup(groupOf(label))
      } catch (e) {
        if (e instanceof DaemonBootError) throw new LegFail('FAIL', e.code)
        throw e
      }
    }
    const handleOf = (): DaemonHandle => {
      const h = launcher.handle(label)
      if (h === undefined) throw new TypeError('run: peer-not-started')
      return h
    }
    p = {
      label,
      ready,
      async call (verb, args, o) {
        endIfOver()
        await ready()
        endIfOver()
        return handleOf().call(verb, args, o)
      },
      stage (name) {
        endIfOver()
        handleOf().stage(name)
      }
    }
    peers.set(label, p)
    return p
  }
  // The election's own voters v1..vN; a scenario's extra voter device never takes part in the tally.
  const voters = labels.filter((label) => /^v[0-9]+$/.test(label) && Number(label.slice(1)) <= opts.voters)
  const shared: RunShared = {
    topology: opts.reduced ? 'reduced' : 'full',
    networkHash: '',
    networkName: '',
    authorityId: '',
    electionId: '',
    ballotId: '',
    votingStartsAtMs: 0,
    closedAtMs: 0,
    releasingKeysAtMs: 0,
    seatFiles: {},
    codeFiles: {},
    fingerprintFiles: {},
    needleFile: '',
    votersChoices: Object.fromEntries(voters.map((label, i) => [label, i === voters.length - 1 && voters.length >= 3 ? 1 : 0])),
    peerId8: ''
  }
  out.key('TOPOLOGY', shared.topology === 'full'
    ? `full voters=${opts.voters}`
    : `reduced voters=${opts.voters} skipped=cast,send,pool,tally,publish,results`)
  out.key('HANDOFF-TOKEN-FILES', 'kh-a=secrets/kh-a.token kh-b=secrets/kh-b.token')

  const ctx: RunContext = {
    opts,
    out,
    peer,
    startPeers: async (ls) => {
      await Promise.all(ls.map((l) => peer(l).ready()))
    },
    secretPath (name) {
      if (!SECRET_NAME_RE.test(name)) throw new TypeError('run: secret-name')
      return join(secretsDir, name)
    },
    registerSecretFile (path, o) {
      registry.registerFile(path, o)
    },
    registerSecret (value, o) {
      registry.register(value, o)
    },
    evDir,
    tokenFile (label) {
      if (!labels.includes(label)) throw new TypeError('run: unknown-peer')
      return join(secretsDir, `${label}.token`)
    },
    restart: (label) => launcher.restart(label),
    signalPeer: (label, signal) => {
      const pid = launcher.handle(label)?.pid ?? -1
      if (pid > 0) process.kill(pid, signal)
    },
    shared,
    instruments,
    nowMs,
    async sleep (ms) {
      endIfOver()
      await (deps.sleepMs ?? ((t: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, t))))(ms)
      endIfOver()
    }
  }

  // 6b. --tsa: the development timestamp authority, in this process, for the whole run
  let devTsa: { close: () => Promise<void>, counts: { tsa: number, proxy: number, refused: number } } | null = null
  if (opts.tsa === true) {
    const { loadOrCreateDevTsa, startDevTsaServer, writeDevTsaEntryFile } = await import('../tsa/dev-tsa-server.js')
    const tsaDir = join(stateDir, 'tsa')
    const server = await startDevTsaServer({ tsa: loadOrCreateDevTsa(tsaDir).tsa, port: 0 })
    const entryFile = writeDevTsaEntryFile(tsaDir, server.entry)
    devTsa = server
    Object.assign(ctx, { tsa: { entryFile, counts: () => ({ ...server.counts }) } })
    out.key('TSA', `port=${server.port} required=1`)
  }

  // 7. the legs
  let driverToken: string | undefined
  try {
    for (const leg of legs) {
      if (leg.part === 'p2' && !out.hasMark('p2-start')) {
        if (!out.hasMark('p1-end')) out.runMark('p1-end')
        out.runMark('p2-start')
      }
      const body = leg.body
      const st = await runner.runLeg(leg.name, async (L) => {
        if (body === undefined) {
          L.need('leg-unwired', 'W0', `${leg.name} has a registered body`, false)
          return
        }
        await body(L, ctx)
      })
      if (st.status !== 'PASS' && !(st.status === 'FAIL' && SOFT_TOKENS.has(st.token))) break
    }
  } catch (e) {
    driverToken = 'crash'
    try {
      out.say('FATAL', `${errorName(e)} ${errorMessage(e).replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, CRASH_MESSAGE_CHARS)}`)
    } catch {
      // the summary below still names the crash
    }
  }

  // 8. teardown: marks, daemons, scan, results, RESULT, SUMMARY (always the last line)
  over = true
  if (!out.hasMark('p1-end')) out.runMark('p1-end')
  if (out.hasMark('p2-start') && !out.hasMark('p2-end')) out.runMark('p2-end')
  clearTimeout(alarm)
  if (deps.handleSignals === true) {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
  try {
    await launcher.stopAll()
  } catch {
    driverToken ??= 'crash'
  }
  if (devTsa !== null) {
    out.key('TSA-COUNTS', `tsa=${devTsa.counts.tsa} proxy=${devTsa.counts.proxy} refused=${devTsa.counts.refused}`)
    await devTsa.close().catch(() => undefined)
  }
  const partyDir = join(stateDir, opts.party)
  const scan = registry.scanTree([evDir, partyDir], {
    exclude: [secretsDir],
    include: (p) => p.startsWith(evDir + '/') || p.endsWith('.log')
  })
  let summary = summaryLine({ statuses: runner.statuses, planLength: legs.length, scan, ...(driverToken !== undefined ? { driverToken } : {}) })
  let wall: Record<string, unknown> | undefined
  if (instruments !== null) {
    try {
      await instruments.lateFromCrashLogs()
      await instruments.writeClassify(evDir, legs)
      wall = await instruments.wallForResults() as unknown as Record<string, unknown>
    } catch {
      driverToken ??= 'crash'
    }
  }
  try {
    writeResults(
      join(evDir, 'results.json'),
      buildResults({
        summary,
        legs: runner.statuses,
        durations: runner.durations,
        steps: runner.steps,
        secretScan: scan,
        keys: out.keys(),
        startedAt,
        endedAt: new Date(nowMs()).toISOString(),
        ...(wall !== undefined ? { wall } : {})
      })
    )
  } catch {
    summary = summaryLine({ statuses: runner.statuses, planLength: legs.length, scan, driverToken: 'results-write' })
  }
  out.result({ tool: RESULTS_TOOL, summary, legs: runner.statuses.length, secretScan: scan })
  out.summary(summary)
  closeSync(driverFd)
  return exitCodeFor(summary)
}
