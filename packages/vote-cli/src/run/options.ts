// `vt run election` argument parsing and validation. argv is untrusted: a word may be a code or the path
// to a secret, so every refusal is a RunUsageError whose message is the code alone and nothing from argv
// is ever echoed. The peer budget is NOT checked here: runElection refuses it, so it can print the VOID
// RESULT line.

import { existsSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { RelayEnvError, readRelayEnv } from '../relay/relay-env.js'

/** The repository root, from src/run/ and dist/run/ alike. */
export const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))

export type RunUsageCode =
  | 'bad-flag'
  | 'workflows-topology'
  | 'relay-missing'
  | 'relay-unreadable'
  | 'state-missing'
  | 'state-relative'
  | 'state-in-repo'
  | 'state-used'
  | 'party-missing'
  | 'party-shape'
  | 'party-production'
  | 'lead-ms'
  | 'window-ms'
  | 'marks-relative'
  | 'max-peers-shape'
  | 'keyholders'
  | 'keyholders-min'
  | 'voters'
  | 'colocate'
  | 'import-relative'
  | 'alarm-s'
  | 'pool-quiet-ms'
  | 'send-stagger-ms'
  | 'ping-ms'
  | 'relay-peers'
  | 'relay-port-base'
  | 'relay-peers-colocate'

export class RunUsageError extends Error {
  readonly code: RunUsageCode

  constructor (code: RunUsageCode) {
    super(code)
    this.name = 'RunUsageError'
    this.code = code
  }
}

export interface RunOptions {
  relayEnvPath: string
  relayMultiaddr: string
  stateDir: string
  party: string
  leadMs: number
  windowMs: number
  marksFile?: string
  /** undefined = defaultMaxPeers() at run time. */
  maxPeers?: number
  keyholders: number
  voters: number
  /** True when voters < 3: the reduced leg set (no pool, no tally). */
  reduced: boolean
  colocate?: string[]
  debug?: string
  importFile?: string
  cpuProf: boolean
  instruments: boolean
  /** Code-level profiling: the span-tracer preload in every daemon plus a 1 ms V8 CPU profile. */
  profile: boolean
  alarmS: number
  /** The vote pool's quiet window for every voter send (vote-engine's POOL_QUIET_MS_DEFAULT when absent). */
  poolQuietMs?: number
  /** Start voter i's send i × this many ms after the first (voters arriving spread out); 0 or absent = together. */
  sendStaggerMs?: number
  /** Every daemon's silent-peer detection: ping interval and timeout (both, interval > timeout). */
  ping?: { intervalMs: number, timeoutMs: number }
  /**
   * `election` (the default), `workflows` (every workflow; adds officer-b and one extra voter device) or
   * `two-devices` (adds only the extra voter device: v1's second device).
   */
  scenario?: RunScenario
  /**
   * T4: the first K authority peers (officer, kh-a, kh-b order) run as relay servers on ports
   * relayPortBase .. relayPortBase+K-1, and every other peer's relay list becomes the static relays plus
   * theirs. Absent = no relaying peers.
   */
  relayPeers?: { count: number, portBase: number }
  /**
   * Run a development timestamp authority (vt tsa serve, in-process) and require one timestamp per vote
   * block: the network is revised to k = 1 with its entry before the election is created, voters stamp
   * through its proxy, the officer daemon's sweeper calls it directly, and the tally must count every vote.
   */
  tsa?: boolean
}

export type RunScenario = 'election' | 'workflows' | 'two-devices'

/** The extra peers the workflows scenario runs: a second officer and a new device for the continuity flow. */
export function workflowExtraLabels (voters: number): string[] {
  return ['officer-b', `v${voters + 1}`]
}

export const DEFAULT_LEAD_MS = 600000
export const DEFAULT_WINDOW_MS = 480000
export const DEFAULT_ALARM_S = 7200
export const DEFAULT_KEYHOLDERS = 2
export const DEFAULT_VOTERS = 3
export const MIN_KEYHOLDERS = 2
export const FULL_VOTERS = 3

const PARTY_RE = /^[a-z0-9][a-z0-9-]{2,62}$/
/** The apps' production party id and the loopback relay's own party: never a test run's party. */
const PRODUCTION_PARTIES: ReadonlySet<string> = new Set(['votetorrent', 'votetorrent-relay'])

function intOption (raw: string | undefined, code: RunUsageCode, min: number, max: number, fallback: number): number {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw)) throw new RunUsageError(code)
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new RunUsageError(code)
  return n
}

/** The realpath of the deepest existing ancestor of `p` (p itself when it exists). */
function existingAncestorRealpath (p: string): string {
  let cur = p
  for (;;) {
    if (existsSync(cur)) return realpathSync(cur)
    const parent = dirname(cur)
    if (parent === cur) return cur
    cur = parent
  }
}

function isInside (path: string, root: string): boolean {
  const r = root.endsWith(sep) ? root.slice(0, -1) : root
  return path === r || path.startsWith(r + sep)
}

/** The authority labels of a topology: colocation is only ever among these. */
export function authorityLabels (keyholders: number): string[] {
  return ['officer', 'kh-a', ...(keyholders >= 2 ? ['kh-b'] : [])]
}

/** officer, kh-a, kh-b, v1 .. v<voters>: every role identity holds its own CadreNode, colocated or not. */
export function peerLabels (opts: Pick<RunOptions, 'keyholders' | 'voters' | 'scenario'>): string[] {
  const voters: string[] = []
  for (let i = 1; i <= opts.voters; i++) voters.push(`v${i}`)
  const extra = opts.scenario === 'workflows' ? workflowExtraLabels(opts.voters) : opts.scenario === 'two-devices' ? [workflowExtraLabels(opts.voters)[1]!] : []
  return [...authorityLabels(opts.keyholders), ...voters, ...extra]
}

export function parseRunElectionArgs (argv: readonly string[], scenario: RunScenario = 'election'): RunOptions {
  let values: Record<string, string | boolean | undefined>
  try {
    const parsed = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        relay: { type: 'string' },
        state: { type: 'string' },
        party: { type: 'string' },
        'lead-ms': { type: 'string' },
        'window-ms': { type: 'string' },
        'marks-file': { type: 'string' },
        'max-peers': { type: 'string' },
        keyholders: { type: 'string' },
        voters: { type: 'string' },
        colocate: { type: 'string' },
        debug: { type: 'string' },
        import: { type: 'string' },
        'cpu-prof': { type: 'boolean' },
        instruments: { type: 'boolean' },
        profile: { type: 'boolean' },
        'alarm-s': { type: 'string' },
        'pool-quiet-ms': { type: 'string' },
        'send-stagger-ms': { type: 'string' },
        'ping-interval-ms': { type: 'string' },
        'ping-timeout-ms': { type: 'string' },
        'relay-peers': { type: 'string' },
        'relay-port-base': { type: 'string' },
        tsa: { type: 'boolean' }
      }
    })
    values = parsed.values as Record<string, string | boolean | undefined>
  } catch {
    throw new RunUsageError('bad-flag')
  }
  const str = (name: string): string | undefined => {
    const v = values[name]
    return typeof v === 'string' ? v : undefined
  }

  // relay
  const relayEnvPath = str('relay')
  if (relayEnvPath === undefined) throw new RunUsageError('relay-missing')
  let relayMultiaddr: string
  try {
    if (!isAbsolute(relayEnvPath)) throw new RelayEnvError('missing')
    relayMultiaddr = readRelayEnv(relayEnvPath).multiaddr
  } catch {
    throw new RunUsageError('relay-unreadable')
  }

  // state
  const stateDir = str('state')
  if (stateDir === undefined) throw new RunUsageError('state-missing')
  if (!isAbsolute(stateDir)) throw new RunUsageError('state-relative')
  const anchored = existingAncestorRealpath(resolve(stateDir))
  const repoReal = existingAncestorRealpath(REPO_ROOT)
  if (isInside(anchored, repoReal) || isInside(resolve(stateDir), REPO_ROOT)) throw new RunUsageError('state-in-repo')
  if (existsSync(join(stateDir, 'ev'))) throw new RunUsageError('state-used')

  // party
  const party = str('party')
  if (party === undefined) throw new RunUsageError('party-missing')
  if (!PARTY_RE.test(party)) throw new RunUsageError('party-shape')
  if (PRODUCTION_PARTIES.has(party)) throw new RunUsageError('party-production')

  // numbers
  const leadMs = intOption(str('lead-ms'), 'lead-ms', 60000, Number.MAX_SAFE_INTEGER, DEFAULT_LEAD_MS)
  const windowMs = intOption(str('window-ms'), 'window-ms', 60000, Number.MAX_SAFE_INTEGER, DEFAULT_WINDOW_MS)
  const maxPeers = str('max-peers') === undefined ? undefined : intOption(str('max-peers'), 'max-peers-shape', 1, 9999, 0)
  // Only two keyholders are runnable: the shipped DKG refuses a threshold below 2
  // (assertDkgThreshold in keyholder/dkg.ts), so a one-keyholder election could never pass.
  const keyholdersRaw = str('keyholders')
  if (keyholdersRaw !== undefined && /^\d+$/.test(keyholdersRaw) && Number(keyholdersRaw) < MIN_KEYHOLDERS) throw new RunUsageError('keyholders-min')
  const keyholders = intOption(keyholdersRaw, 'keyholders', MIN_KEYHOLDERS, 2, DEFAULT_KEYHOLDERS)
  const voters = intOption(str('voters'), 'voters', 1, 9, DEFAULT_VOTERS)
  const alarmS = intOption(str('alarm-s'), 'alarm-s', 60, Number.MAX_SAFE_INTEGER, DEFAULT_ALARM_S)
  const poolQuietMs = str('pool-quiet-ms') === undefined ? undefined : intOption(str('pool-quiet-ms'), 'pool-quiet-ms', 1000, 60000, 0)
  let ping: { intervalMs: number, timeoutMs: number } | undefined
  if (str('ping-interval-ms') !== undefined || str('ping-timeout-ms') !== undefined) {
    if (str('ping-interval-ms') === undefined || str('ping-timeout-ms') === undefined) throw new RunUsageError('ping-ms')
    const intervalMs = intOption(str('ping-interval-ms'), 'ping-ms', 1000, 120000, 0)
    const timeoutMs = intOption(str('ping-timeout-ms'), 'ping-ms', 500, 120000, 0)
    if (intervalMs <= timeoutMs) throw new RunUsageError('ping-ms')
    ping = { intervalMs, timeoutMs }
  }
  const sendStaggerMs = str('send-stagger-ms') === undefined ? undefined : intOption(str('send-stagger-ms'), 'send-stagger-ms', 0, 60000, 0)

  // files
  const marksFile = str('marks-file')
  if (marksFile !== undefined && !isAbsolute(marksFile)) throw new RunUsageError('marks-relative')
  const importFile = str('import')
  if (importFile !== undefined && !isAbsolute(importFile)) throw new RunUsageError('import-relative')

  // colocate
  let colocate: string[] | undefined
  const colocateRaw = str('colocate')
  if (colocateRaw !== undefined) {
    const labels = colocateRaw.split(',')
    const allowed = new Set(authorityLabels(keyholders))
    if (labels.length < 2 || new Set(labels).size !== labels.length || labels.some((l) => !allowed.has(l))) throw new RunUsageError('colocate')
    colocate = labels
  }

  // relay peers (T4): the first K authority peers relay, each on its own port, never colocated
  let relayPeers: RunOptions['relayPeers']
  if (str('relay-peers') !== undefined || str('relay-port-base') !== undefined) {
    const authorities = authorityLabels(keyholders)
    if (str('relay-peers') === undefined) throw new RunUsageError('relay-peers')
    const count = intOption(str('relay-peers'), 'relay-peers', 1, authorities.length, 0)
    if (str('relay-port-base') === undefined) throw new RunUsageError('relay-port-base')
    const portBase = intOption(str('relay-port-base'), 'relay-port-base', 1024, 65535 - count + 1, 0)
    if (colocate !== undefined && authorities.slice(0, count).some((l) => colocate.includes(l))) throw new RunUsageError('relay-peers-colocate')
    relayPeers = { count, portBase }
  }

  // the workflows scenario needs the full topology: two keyholders and at least three voters
  if (scenario === 'workflows' && (keyholders < 2 || voters < FULL_VOTERS || voters > 8)) throw new RunUsageError('workflows-topology')
  // two-devices: two blocks of at least three, so six voters or more
  if (scenario === 'two-devices' && (keyholders < 2 || voters < 6 || voters > 8)) throw new RunUsageError('workflows-topology')

  const debug = str('debug')
  const opts: RunOptions = {
    relayEnvPath,
    relayMultiaddr,
    stateDir,
    party,
    leadMs,
    windowMs,
    keyholders,
    voters,
    reduced: voters < FULL_VOTERS,
    cpuProf: values['cpu-prof'] === true,
    instruments: values.instruments === true,
    profile: values.profile === true,
    alarmS
  }
  if (scenario !== 'election') opts.scenario = scenario
  if (marksFile !== undefined) opts.marksFile = marksFile
  if (maxPeers !== undefined) opts.maxPeers = maxPeers
  if (colocate !== undefined) opts.colocate = colocate
  if (debug !== undefined && debug.length > 0) opts.debug = debug
  if (importFile !== undefined) opts.importFile = importFile
  if (poolQuietMs !== undefined) opts.poolQuietMs = poolQuietMs
  if (sendStaggerMs !== undefined && sendStaggerMs > 0) opts.sendStaggerMs = sendStaggerMs
  if (ping !== undefined) opts.ping = ping
  if (relayPeers !== undefined) opts.relayPeers = relayPeers
  if (values.tsa === true) opts.tsa = true
  return opts
}
