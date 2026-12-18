// The measured instrumentation overhead: the same `vt run` verbs timed in runs WITHOUT the profiler
// (`vt profile bench … --baseline <dir>`) against the profiled runs. Both sides come from the same
// source, ev/commands.log, which `vt run` writes whether or not it profiles (one line per command: peer,
// verb, ok, wall ms; never an argument). Nothing is subtracted anywhere: the report shows both sides,
// the difference of medians, and the spread, and says when the difference is inside the spread.
//
// Phones have no commands.log: their unprofiled timings are the operator's step records, outside this file.

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseCommandsLog, type CommandLogLine } from '../verb-inventory.js'
import { stats, type Stats } from './stats.js'

/** One run's commands, summed per peer and verb. */
export interface CommandRun {
  /** Relative to the bench out dir. */
  source: string
  commands: number
  failed: number
  /** First command start to last command end (ms). */
  spanMs: number
  /** "peer verb" -> total ms, calls, failed calls */
  byVerb: Record<string, { ms: number, n: number, failed: number }>
  /** Lines that did not parse (counted, never shown). */
  unreadable: number
}

export interface OverheadRow {
  peer: string
  verb: string
  /** Per run: the verb's total ms on that peer. */
  profiled: Stats | undefined
  baseline: Stats | undefined
  profiledRuns: number
  baselineRuns: number
  calls: { profiled: number, baseline: number }
  failed: { profiled: number, baseline: number }
  /** Difference of medians, ms; null when a side is missing. */
  diffMs: number | null
  /** Relative to the baseline median; null when a side is missing or the baseline median is 0. */
  diffShare: number | null
  /** True when |diff| is no larger than the larger of the two standard deviations (or a side has n < 2). */
  withinSpread: boolean
}

export interface MeasuredOverhead {
  profiledRuns: CommandRun[]
  baselineRuns: CommandRun[]
  /** Whole-run span (ms) per side. */
  span: { profiled: Stats | undefined, baseline: Stats | undefined, diffMs: number | null, diffShare: number | null }
  rows: OverheadRow[]
  /** Why there is no comparison, when there is none. */
  unavailable: string | null
}

/** The commands.log of a run dir: <dir>/ev, <dir>/vt/ev, <dir>, or the parent of a trace dir. */
export function findCommandsLog (dir: string): string | undefined {
  const d = resolve(dir)
  for (const c of [join(d, 'ev'), join(d, 'vt', 'ev'), d, resolve(d, '..')]) {
    const f = join(c, 'commands.log')
    try {
      if (existsSync(f) && statSync(f).isFile()) return f
    } catch {
      // try the next
    }
  }
  return undefined
}

/** Reads one commands.log; a torn or foreign line is counted, never thrown or shown. */
export function readCommandRun (file: string, source: string): CommandRun {
  const lines: CommandLogLine[] = []
  let unreadable = 0
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (line.length === 0) continue
    try {
      lines.push(...parseCommandsLog(line))
    } catch {
      unreadable++
    }
  }
  const byVerb: CommandRun['byVerb'] = {}
  let first = Infinity
  let last = -Infinity
  let failed = 0
  for (const l of lines) {
    const t = Date.parse(l.iso)
    if (Number.isFinite(t)) {
      first = Math.min(first, t)
      last = Math.max(last, t + l.ms)
    }
    const k = `${l.label} ${l.verb}`
    const v = byVerb[k] ?? (byVerb[k] = { ms: 0, n: 0, failed: 0 })
    v.ms += l.ms
    v.n++
    if (!l.ok) {
      v.failed++
      failed++
    }
  }
  return { source, commands: lines.length, failed, spanMs: Number.isFinite(first) ? last - first : 0, byVerb, unreadable }
}

function diff (p: Stats | undefined, b: Stats | undefined): { diffMs: number | null, diffShare: number | null } {
  if (p === undefined || b === undefined) return { diffMs: null, diffShare: null }
  const d = p.median - b.median
  return { diffMs: d, diffShare: b.median > 0 ? d / b.median : null }
}

/** Compares the profiled runs' commands with the baseline runs'. */
export function compareRuns (profiledRuns: CommandRun[], baselineRuns: CommandRun[]): MeasuredOverhead {
  const spanP = stats(profiledRuns.map((r) => r.spanMs))
  const spanB = stats(baselineRuns.map((r) => r.spanMs))
  let unavailable: string | null = null
  if (baselineRuns.length === 0) unavailable = 'no unprofiled run was given (vt profile bench … --baseline <run dir>)'
  else if (profiledRuns.length === 0) unavailable = 'no profiled run has an ev/commands.log (phone-only runs have none)'
  const keys = new Set<string>()
  for (const r of [...profiledRuns, ...baselineRuns]) for (const k of Object.keys(r.byVerb)) keys.add(k)
  const rows: OverheadRow[] = []
  for (const k of keys) {
    const [peer = '', verb = ''] = k.split(' ')
    const side = (runs: CommandRun[]) => {
      const per = runs.filter((r) => r.byVerb[k] !== undefined).map((r) => r.byVerb[k] as { ms: number, n: number, failed: number })
      return { s: stats(per.map((v) => v.ms)), runs: per.length, calls: per.reduce((a, v) => a + v.n, 0), failed: per.reduce((a, v) => a + v.failed, 0) }
    }
    const p = side(profiledRuns)
    const b = side(baselineRuns)
    const d = diff(p.s, b.s)
    const spread = Math.max(p.s?.stddev ?? 0, b.s?.stddev ?? 0)
    const thin = (p.s?.n ?? 0) < 2 || (b.s?.n ?? 0) < 2
    rows.push({
      peer,
      verb,
      profiled: p.s,
      baseline: b.s,
      profiledRuns: p.runs,
      baselineRuns: b.runs,
      calls: { profiled: p.calls, baseline: b.calls },
      failed: { profiled: p.failed, baseline: b.failed },
      ...d,
      withinSpread: d.diffMs === null ? false : thin || Math.abs(d.diffMs) <= spread
    })
  }
  rows.sort((a, b) => (b.profiled?.median ?? b.baseline?.median ?? 0) - (a.profiled?.median ?? a.baseline?.median ?? 0) || (a.peer + a.verb).localeCompare(b.peer + b.verb))
  return { profiledRuns, baselineRuns, span: { profiled: spanP, baseline: spanB, ...diff(spanP, spanB) }, rows, unavailable }
}
