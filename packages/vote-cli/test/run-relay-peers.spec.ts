// T4 `vt run election --relay-peers K --relay-port-base P`: option parsing, the listen plan, the
// launcher argv, and the run order (relaying peers first, then everyone else on the pool file).

import { expect } from 'chai'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CliIo } from '../src/cli/run-cli.js'
import { readRelayEnv, writeRelayEnv } from '../src/relay/relay-env.js'
import { defaultDaemonArgv, type DaemonHandle, type DaemonLauncher, type DaemonLauncherOptions, type DaemonSpec } from '../src/run/daemon-launcher.js'
import type { ElectionLeg } from '../src/run/election-legs.js'
import { RUN_RELAY_SERVER_FILE, relayPeerHost, relayPeerListen, runElection } from '../src/run/election.js'
import { relayCircuitOk } from '../src/run/leg-bodies/network.js'
import { RunUsageError, parseRunElectionArgs } from '../src/run/options.js'

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url))
const STATIC = '/ip4/127.0.0.1/tcp/1/ws/p2p/12D3KooWSyntheticStaticRe1ayXyzABCDEFGHJKMNPQRSTUVWxyz'
const relayOf = (n: number): string => `/ip4/127.0.0.1/tcp/${47120 + n}/ws/p2p/12D3KooWSyntheticRe1ayPeer${n}xyzABCDEFGHJKMNPQRSTUVWxy`

function usageCode (argv: string[]): string {
  try {
    parseRunElectionArgs(argv)
  } catch (e) {
    expect(e).to.be.instanceOf(RunUsageError)
    return (e as RunUsageError).code
  }
  return expect.fail('parseRunElectionArgs did not throw')
}

describe('run: --relay-peers (T4)', function () {
  this.timeout(60000)
  let dir: string
  let relay: string
  let base: string[]

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'vt-run-relay-peers-'))
    relay = join(dir, 'relay.env')
    writeRelayEnv(relay, STATIC)
    base = ['--relay', relay, '--state', join(dir, 'state'), '--party', 'vt-test-' + randomBytes(3).toString('hex')]
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('parses K and the port base; absent means no relaying peers', () => {
    expect(parseRunElectionArgs(base).relayPeers).to.equal(undefined)
    expect(parseRunElectionArgs([...base, '--relay-peers', '2', '--relay-port-base', '47120']).relayPeers).to.deep.equal({ count: 2, portBase: 47120 })
    expect(parseRunElectionArgs([...base, '--relay-peers', '3', '--relay-port-base', '47120']).relayPeers).to.deep.equal({ count: 3, portBase: 47120 })
  })

  it('refuses a bad K, a missing or bad port base, and a relaying peer that is colocated', () => {
    expect(usageCode([...base, '--relay-port-base', '47120'])).to.equal('relay-peers')
    expect(usageCode([...base, '--relay-peers', '1'])).to.equal('relay-port-base')
    expect(usageCode([...base, '--relay-peers', '0', '--relay-port-base', '47120'])).to.equal('relay-peers')
    expect(usageCode([...base, '--relay-peers', '4', '--relay-port-base', '47120'])).to.equal('relay-peers')
    expect(usageCode([...base, '--relay-peers', 'x', '--relay-port-base', '47120'])).to.equal('relay-peers')
    expect(usageCode([...base, '--relay-peers', '1', '--relay-port-base', '1023'])).to.equal('relay-port-base')
    expect(usageCode([...base, '--relay-peers', '2', '--relay-port-base', '65535'])).to.equal('relay-port-base')
    expect(usageCode([...base, '--relay-peers', '1', '--relay-port-base', '47120', '--colocate', 'officer,kh-a'])).to.equal('relay-peers-colocate')
    // kh-a and kh-b may share a process while only the officer relays
    expect(parseRunElectionArgs([...base, '--relay-peers', '1', '--relay-port-base', '47120', '--colocate', 'kh-a,kh-b']).relayPeers).to.deep.equal({ count: 1, portBase: 47120 })
  })

  it('takes the first K authority peers, one port each, on LAN_IP when the relay.env names one', () => {
    expect(relayPeerHost('RELAY_MULTIADDR=' + STATIC + '\n')).to.equal('127.0.0.1')
    expect(relayPeerHost('RELAY_MULTIADDR=' + STATIC + '\nLAN_IP=192.168.1.20\n')).to.equal('192.168.1.20')
    expect(relayPeerHost('LAN_IP=not-an-ip\n')).to.equal('127.0.0.1')
    expect(relayPeerListen({ keyholders: 2 }, '127.0.0.1')).to.deep.equal({})
    expect(relayPeerListen({ keyholders: 2, relayPeers: { count: 2, portBase: 47120 } }, '127.0.0.1')).to.deep.equal({
      officer: '/ip4/127.0.0.1/tcp/47120/ws',
      'kh-a': '/ip4/127.0.0.1/tcp/47121/ws'
    })
  })

  it('the launcher argv: relaying peers keep the static relay.env and relay; the others take the pool', () => {
    const plan = { listen: { officer: '/ip4/127.0.0.1/tcp/47120/ws' }, poolEnvPath: join(dir, 'pool.env') }
    const argv = defaultDaemonArgv({ relayEnvPath: relay, party: 'p', instruments: false, relayPlan: plan })
    const spec = (label: string, role: DaemonSpec['role']): DaemonSpec => ({ label, role, kind: role === 'voter' ? 'voter' : 'authority', labels: [label] } as DaemonSpec)
    const officer = argv(spec('officer', 'officer'), '/x/officer')
    expect(officer[officer.indexOf('--relay') + 1]).to.equal(relay)
    expect(officer.slice(-3)).to.deep.equal(['--relay-server', '--relay-listen', '/ip4/127.0.0.1/tcp/47120/ws'])
    const voter = argv(spec('v1', 'voter'), '/x/v1')
    expect(voter[voter.indexOf('--relay') + 1]).to.equal(plan.poolEnvPath)
    expect(voter).to.not.include('--relay-server')
    // no plan: exactly the old argv
    const plain = defaultDaemonArgv({ relayEnvPath: relay, party: 'p', instruments: false })(spec('officer', 'officer'), '/x/officer')
    expect(plain[plain.indexOf('--relay') + 1]).to.equal(relay)
    expect(plain).to.not.include('--relay-server')
  })

  it('the file name matches the one the daemon writes', () => {
    const main = readFileSync(join(PACKAGE_ROOT, 'src', 'daemon', 'main.ts'), 'utf8')
    expect(main).to.include(`export const RELAY_SERVER_FILE = '${RUN_RELAY_SERVER_FILE}'`)
  })

  it('a run starts the relaying peers first, then the others on a 0600 pool of the static relay plus theirs', async () => {
    const opts = parseRunElectionArgs([...base, '--relay-peers', '2', '--relay-port-base', '47120', '--voters', '1'])
    const order: string[] = []
    let poolAtVoterStart: string[] | null = null
    let poolMode = 0
    const fakeLauncher = (lo: DaemonLauncherOptions): DaemonLauncher => {
      const handles = new Map<string, DaemonHandle>()
      return {
        async start (spec) {
          order.push(spec.label)
          const peerDir = join(lo.stateDir, lo.party, spec.label)
          const listen = lo.relayPlan?.listen[spec.label]
          if (listen !== undefined) {
            const n = Number(/\/tcp\/(\d+)\//.exec(listen)?.[1]) - 47120
            // the daemon writes its own address once it relays (fake: the dir and file only)
            mkdirSync(peerDir, { recursive: true, mode: 0o700 })
            writeRelayEnv(join(peerDir, RUN_RELAY_SERVER_FILE), relayOf(n))
          } else if (spec.label === 'v1') {
            const pool = lo.relayPlan?.poolEnvPath as string
            poolAtVoterStart = readRelayEnv(pool).multiaddrs
            poolMode = statSync(pool).mode & 0o777
          }
          const h = { label: spec.label, role: spec.role, kind: spec.kind, dir: peerDir, pid: -1, instrDir: peerDir, async call () { return { ok: true, result: {} } as never }, stage () {} } as unknown as DaemonHandle
          handles.set(spec.label, h)
          return h
        },
        handle: (label) => handles.get(label),
        restart: async () => { throw new Error('unused') },
        stopAll: async () => ({ stopped: handles.size, killed: 0 }),
        startedCount: () => handles.size
      }
    }
    const legs: ElectionLeg[] = [{
      name: 'network',
      part: 'p1',
      body: async (L, ctx) => {
        await ctx.peer('v1').ready()
        L.need('network', 'N1', 'v1 started', true)
      }
    }]
    let out = ''
    const io: CliIo = { out: (t) => { out += t }, err: () => {} }
    const code = await runElection(opts, { io, legs, assertFresh: () => {}, launcherFactory: fakeLauncher })
    expect(order.slice(0, 2).sort()).to.deep.equal(['kh-a', 'officer'])
    expect(order[2]).to.equal('v1')
    expect(poolAtVoterStart).to.deep.equal([STATIC, relayOf(0), relayOf(1)])
    expect(poolMode).to.equal(0o600)
    const key = out.split('\n').find((l) => l.includes('RELAY-PEERS'))
    expect(key).to.match(/count=2 peers=officer,kh-a ports=47120,47121 pool=3/)
    // the relaying peers' addresses are private (loopback): none reaches stdout
    expect(out).to.not.include('47120/ws')
    expect(out).to.not.include('12D3KooWSyntheticRe1ayPeer')
    expect(code).to.equal(0)
  })

  it('a relaying peer that writes no address fails the run with relay-pool and starts no other peer', async () => {
    const opts = parseRunElectionArgs([...base, '--relay-peers', '1', '--relay-port-base', '47120', '--voters', '1'])
    const order: string[] = []
    const fakeLauncher = (lo: DaemonLauncherOptions): DaemonLauncher => ({
      async start (spec) {
        order.push(spec.label)
        return { label: spec.label, role: spec.role, kind: spec.kind, dir: join(lo.stateDir, lo.party, spec.label), pid: -1, instrDir: '', async call () { return { ok: true, result: {} } as never }, stage () {} } as unknown as DaemonHandle
      },
      handle: () => undefined,
      restart: async () => { throw new Error('unused') },
      stopAll: async () => ({ stopped: 0, killed: 0 }),
      startedCount: () => 0
    })
    const legs: ElectionLeg[] = [{ name: 'network', part: 'p1', body: async (_L, ctx) => { await ctx.peer('v1').ready() } }]
    let out = ''
    const code = await runElection(opts, { io: { out: (t) => { out += t }, err: () => {} }, legs, assertFresh: () => {}, launcherFactory: fakeLauncher })
    expect(order).to.deep.equal(['officer'])
    expect(code).to.equal(1)
    expect(out).to.match(/SUMMARY FAIL network relay-pool/)
  })

  it('a pool whose static relay is also a relaying peer fails with relay-pool-no-non-member (F-S4-1)', async () => {
    const opts = parseRunElectionArgs([...base, '--relay-peers', '1', '--relay-port-base', '47120', '--voters', '1'])
    const order: string[] = []
    const fakeLauncher = (lo: DaemonLauncherOptions): DaemonLauncher => ({
      async start (spec) {
        order.push(spec.label)
        const peerDir = join(lo.stateDir, lo.party, spec.label)
        if (lo.relayPlan?.listen[spec.label] !== undefined) {
          // the relaying peer reports the static relay's own peer id, on another port: one relay, and a member
          mkdirSync(peerDir, { recursive: true, mode: 0o700 })
          writeRelayEnv(join(peerDir, RUN_RELAY_SERVER_FILE), STATIC.replace('/tcp/1/', '/tcp/47120/'))
        }
        return { label: spec.label, role: spec.role, kind: spec.kind, dir: peerDir, pid: -1, instrDir: '', async call () { return { ok: true, result: {} } as never }, stage () {} } as unknown as DaemonHandle
      },
      handle: () => undefined,
      restart: async () => { throw new Error('unused') },
      stopAll: async () => ({ stopped: 0, killed: 0 }),
      startedCount: () => 0
    })
    const legs: ElectionLeg[] = [{ name: 'network', part: 'p1', body: async (_L, ctx) => { await ctx.peer('v1').ready() } }]
    let out = ''
    const code = await runElection(opts, { io: { out: (t) => { out += t }, err: () => {} }, legs, assertFresh: () => {}, launcherFactory: fakeLauncher })
    expect(order).to.deep.equal(['officer'])
    expect(code).to.equal(1)
    expect(out).to.match(/SUMMARY FAIL network relay-pool-no-non-member/)
  })

  it('R1: a relaying peer passes on a circuit plus its relay counters; any other node with a direct address fails', () => {
    const counters = { reservations: 1, holders: 1 }
    // a node with no direct address and a circuit: as before
    expect(relayCircuitOk({ circuitReady: true, circuitViaRelay: true, nonCircuitAddrs: 0 })).to.equal(true)
    // a relaying peer: direct address published, circuit through its relay list, counters present
    expect(relayCircuitOk({ circuitReady: false, circuitViaRelay: true, nonCircuitAddrs: 1, relayServer: counters })).to.equal(true)
    // not a relaying peer, but a direct address shows: still a FAIL
    expect(relayCircuitOk({ circuitReady: false, circuitViaRelay: true, nonCircuitAddrs: 1 })).to.equal(false)
    expect(relayCircuitOk({ circuitReady: false, circuitViaRelay: true, nonCircuitAddrs: 1, relayServer: null })).to.equal(false)
    // a relaying peer with no circuit: FAIL
    expect(relayCircuitOk({ circuitReady: false, circuitViaRelay: false, nonCircuitAddrs: 1, relayServer: counters })).to.equal(false)
  })
})
