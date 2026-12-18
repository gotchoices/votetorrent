// `vt <role> start` argument validation. Every refusal is a StartArgsError whose message is its code
// alone: an argument may be a path under $HOME or a party id, and nothing from argv is echoed. The
// layout rule `<run>/<party>/<label>/` is enforced here (the state basename is the label, its parent's
// basename is the party), and the party/posture rules come from ./posture.js. No I/O beyond a
// realpath of the state dir's deepest existing ancestor (the in-repo refusal); nothing is created.
//
// Start-path module: node built-ins and relative imports only (no package specifier), because the
// daemon env must be applied before any engine package loads.

import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve, sep } from 'node:path'
import type { Role } from '../ctl/protocol.js'
import { StartArgsError, assertStartPosture, isReservedParty, startPostureOf, type StartPosture } from './posture.js'

export { StartArgsError }

export type StartArgsCode =
  | 'state-missing'
  | 'state-relative'
  | 'state-in-repo'
  | 'label-shape'
  | 'layout-party'
  | 'party-missing'
  | 'party-shape'
  | 'party-reserved'
  | 'production-party'
  | 'relay-missing'
  | 'colocate-shape'
  | 'colocate-duplicate'
  | 'colocate-primary'
  | 'colocate-label'
  | 'colocate-voter'
  | 'posture-role'
  | 'posture-shape'
  | 'max-peers-shape'
  | 'max-peers'
  | 'relay-ready-ms'
  | 'ping-ms'
  | 'boot-timeout-ms'
  | 'max-runtime-ms'
  | 'relay-server-shape'
  | 'relay-server-colocate'
  | 'relay-slots'
  | 'relay-unauthorized-slots'
  | 'unknown-flag'

export interface StartOptions {
  role: Role
  /** The `--state` basename. */
  label: string
  partyId: string
  /** The resolved `--state` dir: `<run>/<party>/<label>`. */
  peerDir: string
  partyDir: string
  runRoot: string
  repoRoot: string
  relayEnvPath: string
  colocate: string[] | null
  /** Every peer this process serves, the primary LAST (so its ctl.port is the last file written). */
  labels: Array<{ label: string, role: Role }>
  acceptTokenAttestations: boolean
  /** `--virtual-election-clock`: this process may jump its election clock (`clock-advance`). Test posture. */
  virtualElectionClock: boolean
  posture: StartPosture
  instruments: boolean
  maxPeers: number
  relayReadyMs: number
  bootTimeoutMs: number
  maxRuntimeMs: number
  /** The node's silent-peer detection (libp2p connection monitor); absent = cadre-core's default (35 s / 30 s). */
  connectionMonitor?: { pingIntervalMs: number, pingTimeoutMs: number }
  /** T4 `--relay-server`: this daemon relays for others on `listen`. Absent: off (the default). */
  relayServer?: { listen: string, announce?: string, slots: number, unauthorizedSlots: number }
  /** `--timestamp-sweeper-off`: an officer daemon does not stamp vote blocks (a phone-run control, so the phones are the only stampers). */
  timestampSweeperOff: boolean
}

export interface StartArgsEnv {
  totalmem: () => number
  /** The repo root (trailing separator optional): a state dir inside it is refused. */
  repoRoot: string
  defaultMaxPeers: (totalmem: number) => number
}

const KNOWN_KEYS: ReadonlySet<string> = new Set([
  'state',
  'relay',
  'party',
  'colocate',
  'instruments',
  'acceptTokenAttestations',
  'virtualElectionClock',
  'maxPeers',
  'relayReadyMs',
  'pingIntervalMs',
  'pingTimeoutMs',
  'bootTimeoutMs',
  'maxRuntimeMs',
  'relayServer',
  'relayListen',
  'relayAnnounce',
  'relaySlots',
  'relayUnauthorizedSlots',
  'timestampSweeperOff'
])

export const LABEL_RE = /^[a-z][a-z0-9-]{0,31}$/
export const PARTY_RE = /^[a-z0-9][a-z0-9-]{2,62}$/
const KH_LABEL_RE = /^kh-[a-z0-9][a-z0-9-]*$/

export const DEFAULT_RELAY_READY_MS = 90_000
export const DEFAULT_BOOT_TIMEOUT_MS = 300_000
export const DEFAULT_MAX_RUNTIME_MS = 14_400_000
/** `--relay-slots` default and ceiling (the shared builder refuses more than 32). */
export const DEFAULT_RELAY_SLOTS = 8
export const MAX_RELAY_SLOTS = 32
/** `--relay-unauthorized-slots` default: slots for peers the control node cannot yet place as members. */
export const DEFAULT_RELAY_UNAUTHORIZED_SLOTS = 2

/** A fixed-port plain WebSocket listen entry; port 0 is refused because peers must be told the port. */
const RELAY_LISTEN_RE = /^\/(ip4\/(?:\d{1,3}\.){3}\d{1,3}|ip6\/[0-9a-fA-F:]+)\/tcp\/(\d{1,5})\/ws$/
const RELAY_ANNOUNCE_RE = /^\/(ip4\/(?:\d{1,3}\.){3}\d{1,3}|ip6\/[0-9a-fA-F:]+|dns[46]?\/[A-Za-z0-9.-]+)\/tcp\/(\d{1,5})\/(ws|wss)$/

function deepestExistingAncestor(path: string): string {
  let cur = path
  for (;;) {
    if (existsSync(cur)) return cur
    const parent = dirname(cur)
    if (parent === cur) return cur
    cur = parent
  }
}

function insideRepo(path: string, repoRoot: string): boolean {
  const root = resolve(repoRoot)
  let real: string
  try {
    real = realpathSync(deepestExistingAncestor(path))
  } catch {
    real = deepestExistingAncestor(path)
  }
  let realRoot = root
  try {
    realRoot = realpathSync(root)
  } catch {
    // the root does not exist: nothing can be inside it
  }
  return real === realRoot || real.startsWith(realRoot + sep)
}

function integer(value: unknown, min: number, max: number, code: StartArgsCode): number {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string' || !/^\d{1,12}$/.test(text)) throw new StartArgsError(code)
  const n = Number(text)
  if (!Number.isInteger(n) || n < min || n > max) throw new StartArgsError(code)
  return n
}

export function parseStartArgs(role: Role, args: Record<string, unknown>, env: StartArgsEnv): StartOptions {
  for (const key of Object.keys(args)) if (!KNOWN_KEYS.has(key)) throw new StartArgsError('unknown-flag')

  // state
  const state = args.state
  if (typeof state !== 'string' || state.length === 0) throw new StartArgsError('state-missing')
  if (!isAbsolute(state)) throw new StartArgsError('state-relative')
  const peerDir = resolve(state)
  if (insideRepo(peerDir, env.repoRoot)) throw new StartArgsError('state-in-repo')
  const label = basename(peerDir)
  if (!LABEL_RE.test(label)) throw new StartArgsError('label-shape')

  // party
  const party = args.party
  if (typeof party !== 'string' || party.length === 0) throw new StartArgsError('party-missing')
  if (!PARTY_RE.test(party)) throw new StartArgsError('party-shape')
  const partyDir = dirname(peerDir)
  if (basename(partyDir) !== party) throw new StartArgsError('layout-party')

  // relay
  const relay = args.relay
  if (typeof relay !== 'string' || relay.length === 0 || !isAbsolute(relay)) throw new StartArgsError('relay-missing')

  // colocate
  let colocate: string[] | null = null
  if (args.colocate !== undefined) {
    if (typeof args.colocate !== 'string') throw new StartArgsError('colocate-shape')
    const entries = args.colocate.split(',')
    if (entries.length < 2 || entries.some((e) => !LABEL_RE.test(e))) throw new StartArgsError('colocate-shape')
    if (new Set(entries).size !== entries.length) throw new StartArgsError('colocate-duplicate')
    if (!entries.includes(label)) throw new StartArgsError('colocate-primary')
    if (role === 'voter') {
      // A voter daemon stands for one phone. Several voters in one process exist only so a single host
      // can run elections with hundreds of voters: voters only (never with an authority role), and never
      // on a reserved party. Each voter still gets its own dir, lock, node and ctl server.
      if (entries.some((e) => e === 'officer' || KH_LABEL_RE.test(e))) throw new StartArgsError('colocate-voter')
      if (isReservedParty(party)) throw new StartArgsError('colocate-voter')
    } else {
      for (const e of entries) if (e !== label && e !== 'officer' && !KH_LABEL_RE.test(e)) throw new StartArgsError('colocate-label')
    }
    colocate = entries
  }
  const labels: Array<{ label: string, role: Role }> = []
  for (const e of colocate ?? []) if (e !== label) labels.push({ label: e, role: role === 'voter' ? 'voter' : e === 'officer' ? 'officer' : 'keyholder' })
  labels.push({ label, role })

  // posture (shape, role, reserved party, 67-20)
  const postureArgs: Record<string, unknown> = {}
  if (args.acceptTokenAttestations !== undefined) postureArgs.acceptTokenAttestations = args.acceptTokenAttestations
  if (args.virtualElectionClock !== undefined) postureArgs.virtualElectionClock = args.virtualElectionClock
  assertStartPosture({ role, partyId: party, args: postureArgs })
  const posture = startPostureOf(postureArgs)
  const acceptTokenAttestations = postureArgs.acceptTokenAttestations === true
  const virtualElectionClock = postureArgs.virtualElectionClock === true

  if (args.instruments !== undefined && args.instruments !== true) throw new StartArgsError('unknown-flag')
  const instruments = args.instruments === true
  if (args.timestampSweeperOff !== undefined && args.timestampSweeperOff !== true) throw new StartArgsError('unknown-flag')
  const timestampSweeperOff = args.timestampSweeperOff === true

  // numeric bounds
  const maxPeers = args.maxPeers === undefined ? env.defaultMaxPeers(env.totalmem()) : integer(args.maxPeers, 1, 9999, 'max-peers-shape')
  if (labels.length > maxPeers) throw new StartArgsError('max-peers')
  const relayReadyMs = args.relayReadyMs === undefined ? DEFAULT_RELAY_READY_MS : integer(args.relayReadyMs, 1000, 90_000, 'relay-ready-ms')
  const bootTimeoutMs = args.bootTimeoutMs === undefined ? DEFAULT_BOOT_TIMEOUT_MS : integer(args.bootTimeoutMs, 30_000, 900_000, 'boot-timeout-ms')
  const maxRuntimeMs = args.maxRuntimeMs === undefined ? DEFAULT_MAX_RUNTIME_MS : integer(args.maxRuntimeMs, 60_000, 86_400_000, 'max-runtime-ms')
  // both or neither; the interval must exceed the timeout (libp2p's connection monitor)
  let connectionMonitor: { pingIntervalMs: number, pingTimeoutMs: number } | undefined
  if (args.pingIntervalMs !== undefined || args.pingTimeoutMs !== undefined) {
    if (args.pingIntervalMs === undefined || args.pingTimeoutMs === undefined) throw new StartArgsError('ping-ms')
    const pingIntervalMs = integer(args.pingIntervalMs, 1000, 120_000, 'ping-ms')
    const pingTimeoutMs = integer(args.pingTimeoutMs, 500, 120_000, 'ping-ms')
    if (pingIntervalMs <= pingTimeoutMs) throw new StartArgsError('ping-ms')
    connectionMonitor = { pingIntervalMs, pingTimeoutMs }
  }

  // relay server (T4): all of its flags need --relay-server, and --relay-server needs --relay-listen
  let relayServer: StartOptions['relayServer']
  const relayFlags = [args.relayListen, args.relayAnnounce, args.relaySlots, args.relayUnauthorizedSlots]
  if (args.relayServer === undefined) {
    if (relayFlags.some((v) => v !== undefined)) throw new StartArgsError('relay-server-shape')
  } else {
    if (args.relayServer !== true) throw new StartArgsError('relay-server-shape')
    // a fixed listen port can belong to one node only, and colocated peers would each bind it
    if (colocate !== null) throw new StartArgsError('relay-server-colocate')
    const listen = args.relayListen
    const lm = typeof listen === 'string' ? RELAY_LISTEN_RE.exec(listen) : null
    if (lm === null || Number(lm[2]) < 1 || Number(lm[2]) > 65535) throw new StartArgsError('relay-server-shape')
    let announce: string | undefined
    if (args.relayAnnounce !== undefined) {
      const am = typeof args.relayAnnounce === 'string' ? RELAY_ANNOUNCE_RE.exec(args.relayAnnounce) : null
      if (am === null || Number(am[2]) < 1 || Number(am[2]) > 65535) throw new StartArgsError('relay-server-shape')
      announce = args.relayAnnounce as string
    }
    const slots = args.relaySlots === undefined ? DEFAULT_RELAY_SLOTS : integer(args.relaySlots, 1, MAX_RELAY_SLOTS, 'relay-slots')
    const unauthorizedSlots = args.relayUnauthorizedSlots === undefined
      ? Math.min(DEFAULT_RELAY_UNAUTHORIZED_SLOTS, slots)
      : integer(args.relayUnauthorizedSlots, 0, slots, 'relay-unauthorized-slots')
    relayServer = { listen: listen as string, ...(announce !== undefined ? { announce } : {}), slots, unauthorizedSlots }
  }

  return {
    role,
    label,
    partyId: party,
    peerDir,
    partyDir,
    runRoot: dirname(partyDir),
    repoRoot: resolve(env.repoRoot),
    relayEnvPath: resolve(relay),
    colocate,
    labels,
    acceptTokenAttestations,
    virtualElectionClock,
    posture,
    instruments,
    maxPeers,
    relayReadyMs,
    bootTimeoutMs,
    maxRuntimeMs,
    timestampSweeperOff,
    ...(connectionMonitor !== undefined ? { connectionMonitor } : {}),
    ...(relayServer !== undefined ? { relayServer } : {})
  }
}
