// P9, the critical path across devices: which device and which step the election actually waited on.
//
// Every step of every process (verb roots: phone steps and host CLI verbs) is put on one timeline: the
// host clock, with each phone's estimated correction (cross-device.ts). The walk starts at the terminal
// step (certification when the run reached it, else the tally, else the results read, else the last
// step to end) and goes back through blocking dependencies: a step's predecessor is the step that ended
// last before it started, preferring the step kinds the election lifecycle says it waits for (the last
// keyholder release before certification, the last vote or pool round before a release, and so on).
// The gap between a predecessor's end and the next step's start is time no step on the path covered:
// a person tapping, the run script, or a wait outside any profiled step.
//
// Inside each step on the path, the keyed requests it made say which other device it waited on and
// how that wait split into the other device's processing and transit (cross-device.ts peerWaitOf).
//
// The precedence is derived from timing (and the lifecycle rules), not from a recorded causal link: the
// wire carries no trace context. Step durations are measured; positions on the timeline use the
// estimated clock corrections and say so.

import { nameOf } from './analyze.js'
import { peerWaitOf, timelineMs, type CrossDevice, type PeerWait } from './cross-device.js'
import { stepNameOf, type RunModel } from './run-model.js'

export interface StepNode {
  p: number
  label: string
  domain: string
  role: string
  rootId: number
  /** The root's full name (`voter.join network`) and the step (`join network`). */
  name: string
  step: string
  /** Timeline ms (host clock, corrected). */
  startMs: number
  endMs: number
  wallUs: number
  ended: boolean
  threw: boolean
}

export interface PathEntry {
  node: StepNode
  /** How it was chosen: the terminal step, by a lifecycle rule, or as the last step to end before. */
  rule: 'terminal' | 'dependency' | 'last-finisher'
  ruleWhy?: string
  /** Timeline ms between the previous entry's end and this step's start (0 when they overlap). */
  gapBeforeMs: number
  peer?: PeerWait
}

export interface CriticalPath {
  terminal?: StepNode
  terminalReason: string
  /** Chronological. */
  entries: PathEntry[]
  /** First entry's start to terminal end, ms. */
  spanMs: number
  /** Sum of the path's step wall times and gaps, ms. */
  stepMs: number
  gapMs: number
  /** Clock statement for the reader. */
  clock: string
}

/** The election lifecycle's blocking dependencies, by step name: a step waits for the last of these. */
export const DEPENDENCIES: ReadonlyArray<{ step: RegExp, after: RegExp, why: string }> = [
  { step: /certif/, after: /key release|release/, why: 'certification waits for the last keyholder release' },
  { step: /key release|release/, after: /vote pool|send vote|cast|ballot-submit|vote/, why: 'a key release waits for the votes (the last pool round)' },
  { step: /publish tally|tally/, after: /certif|key release|release/, why: 'the tally waits for certification or the last release' },
  { step: /results/, after: /publish tally|tally|certif/, why: 'results wait for the tally' },
  { step: /vote pool|send vote|cast/, after: /register|registration|open election|join/, why: 'a vote waits for the voter\'s registration' },
  { step: /dkg round/, after: /accept keyholder|keyholder|answer invite|dkg round/, why: 'a DKG round waits for the keyholders and the previous round' }
]

const TERMINALS: ReadonlyArray<{ re: RegExp, why: string }> = [
  { re: /certif/, why: 'certification (the run reached it)' },
  { re: /publish tally|tally/, why: 'the tally publish (no certification in the traces)' },
  { re: /results/, why: 'the results read (no certification or tally in the traces)' }
]

/** Every step of the run on the corrected timeline, `stop` verbs left out. */
export function stepNodes (model: RunModel, cross?: CrossDevice): StepNode[] {
  const out: StepNode[] = []
  for (const p of model.procs) {
    for (const r of p.trace.roots.values()) {
      if (r.kind !== 'verb') continue
      const name = nameOf(p.trace, r.name)
      if (/\.stop$/.test(name)) continue
      const win = p.windows.get(r.id)
      if (win === undefined) continue
      out.push({
        p: p.i,
        label: p.trace.label,
        domain: p.domain,
        role: p.trace.role,
        rootId: r.id,
        name,
        step: stepNameOf(name),
        startMs: timelineMs(p, win.t0, cross),
        endMs: timelineMs(p, win.end, cross),
        wallUs: win.end - win.t0,
        ended: r.end !== null,
        threw: r.threw === true
      })
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs)
}

export interface PathOptions {
  /** Slack when deciding "ended before it started" (ms), on top of the clock uncertainty. */
  toleranceMs?: number
}

export function criticalPath (model: RunModel, cross: CrossDevice | undefined, opts: PathOptions = {}): CriticalPath {
  const nodes = stepNodes(model, cross)
  const clock = cross === undefined
    ? 'Positions use each trace\'s own wall-clock anchor (no clock correction).'
    : `Positions are on the ${cross.reference} clock; ${Object.values(cross.offsets).filter((o) => o.status === 'estimated').map((o) => `${o.domain} ${(o.offsetMs as number) >= 0 ? '+' : ''}${(o.offsetMs as number).toFixed(1)} ms (${(o.loMs as number).toFixed(1)}..${(o.hiMs as number).toFixed(1)}, ${o.pairs} pairs)`).join(', ') || 'no correction estimated'} [estimate]${Object.values(cross.offsets).some((o) => o.status === 'unavailable') ? `; uncorrected (estimate unavailable): ${Object.values(cross.offsets).filter((o) => o.status === 'unavailable').map((o) => o.domain).join(', ')}` : ''}. Step durations are measured on each device's own clock.`
  const empty: CriticalPath = { terminalReason: 'no step in the traces', entries: [], spanMs: 0, stepMs: 0, gapMs: 0, clock }
  if (nodes.length === 0) return empty
  let terminal: StepNode | undefined
  let terminalReason = ''
  for (const t of TERMINALS) {
    const hits = nodes.filter((n) => t.re.test(n.step))
    if (hits.length === 0) continue
    terminal = hits.reduce((a, b) => (b.endMs > a.endMs ? b : a))
    terminalReason = t.why
    break
  }
  if (terminal === undefined) {
    terminal = nodes.reduce((a, b) => (b.endMs > a.endMs ? b : a))
    terminalReason = 'the last step to end (the run reached no certification, tally or results step)'
  }
  const half = (d: string): number => {
    const o = cross?.offsets[d]
    return o === undefined || o.loMs === null || o.hiMs === null ? 0 : (o.hiMs - o.loMs) / 2
  }
  const tol = opts.toleranceMs ?? 50
  const chain: PathEntry[] = [{ node: terminal, rule: 'terminal', ruleWhy: terminalReason, gapBeforeMs: 0 }]
  const used = new Set<StepNode>([terminal])
  let cur = terminal
  for (let guard = 0; guard < 10000; guard++) {
    const x = cur
    const before = nodes.filter((n) => !used.has(n) && n.startMs < x.startMs && n.endMs <= x.startMs + tol + half(n.domain) + half(x.domain))
    if (before.length === 0) break
    let pick: StepNode | undefined
    let rule: PathEntry['rule'] = 'last-finisher'
    let why: string | undefined
    for (const d of DEPENDENCIES) {
      if (!d.step.test(x.step)) continue
      const hits = before.filter((n) => d.after.test(n.step))
      if (hits.length === 0) continue
      pick = hits.reduce((a, b) => (b.endMs > a.endMs ? b : a))
      rule = 'dependency'
      why = d.why
      break
    }
    if (pick === undefined) pick = before.reduce((a, b) => (b.endMs > a.endMs || (b.endMs === a.endMs && b.wallUs > a.wallUs) ? b : a))
    const head = chain[0] as PathEntry
    head.gapBeforeMs = Math.max(0, x.startMs - pick.endMs)
    chain.unshift({ node: pick, rule, ruleWhy: why, gapBeforeMs: 0 })
    used.add(pick)
    cur = pick
  }
  if (cross !== undefined) for (const e of chain) e.peer = peerWaitOf(cross, model.procs, e.node.p, e.node.rootId)
  const first = chain[0] as PathEntry
  const stepMs = chain.reduce((a, e) => a + e.node.wallUs / 1000, 0)
  const gapMs = chain.reduce((a, e) => a + e.gapBeforeMs, 0)
  return { terminal, terminalReason, entries: chain, spanMs: terminal.endMs - first.node.startMs, stepMs, gapMs, clock }
}
