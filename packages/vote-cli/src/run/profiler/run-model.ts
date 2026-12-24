// One profiled run, loaded whole for the cross-device analysis (P9 matching and critical path, P11
// OpenTelemetry export, P14 classes, P10 bench): every process trace in the run's trace folder (host CLI
// peers and phones alike), indexed and swept once, plus the host-side phone samples (threads, startup).
//
// Clocks: every host process uses the host's monotonic clock (process.hrtime), so all host traces are
// one clock DOMAIN ('host') and line up exactly. Each phone is its own domain: its monotonic clock is
// mapped to wall time by its own meta record (epochMs at startUs), and the phone's wall clock is not
// assumed to agree with the host's: cross-device.ts estimates a per-domain correction from matched
// request/handler pairs. Durations are always local and never corrected.
//
// A phone whose app restarted during the run leaves one trace per app process, all with its label: the
// processes share the phone's clock domain, and procsByLabel groups them into one device. Its thread
// samples are every <label>.threads.jsonl and <label>-<n>.threads.jsonl (the sampler re-run after it
// stopped), merged by time.
//
// Reads only: nothing here writes, and nothing changes what a device records.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  indexTrace,
  readTrace,
  rootWindow,
  sweepRoot,
  type ProcessTrace,
  type RootWindow,
  type TraceIndex
} from './analyze.js'
import { threadFilesOf } from './device-report.js'

export const HOST_DOMAIN = 'host'

export interface ProcModel {
  /** Index in RunModel.procs. */
  i: number
  trace: ProcessTrace
  idx: TraceIndex
  windows: Map<number, RootWindow>
  /** root id -> span id (and root id) -> exclusive µs. */
  excl: Map<number, Map<number, number>>
  /** 'host' for a CLI peer, the device label for a phone. */
  domain: string
  isDevice: boolean
  /** Timeline ms of local µs `us`, before any estimated clock correction: baseMs + us / 1000. */
  baseMs: number
  /** Trace file name and size (bytes). */
  fileName: string
  fileBytes: number
  badLines: number
}

export interface ThreadSampleRec { t: number, threads: Record<string, number>, rssKb?: number, battery?: Record<string, unknown>, thermal?: number }

export interface RunModel {
  /** The trace folder. */
  dir: string
  procs: ProcModel[]
  badLines: number
  /** Host-side phone samples by label (vt profile device threads): may be empty. */
  threads: Record<string, ThreadSampleRec[]>
  /** The files behind threads[label]: <label>.threads.jsonl and the sampler's numbered re-runs, by name. */
  threadFiles: Record<string, string[]>
  /** Cold-launch records by label (vt profile device launch). */
  startup: Record<string, Array<Record<string, unknown>>>
}

/**
 * The trace folder of a run directory: `<dir>/ev/profile`, `<dir>/vt/ev/profile`, or `<dir>` itself
 * when it holds trace files. Undefined when none of them does.
 */
export function resolveTraceDir (dir: string): string | undefined {
  for (const c of [join(dir, 'ev', 'profile'), join(dir, 'vt', 'ev', 'profile'), dir]) {
    try {
      if (existsSync(c) && statSync(c).isDirectory() && readdirSync(c).some((f) => f.endsWith('.trace.jsonl'))) return c
    } catch {
      // not readable: try the next
    }
  }
  return undefined
}

function readJsonl (file: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  try {
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (line.length === 0) continue
      try {
        const v = JSON.parse(line) as unknown
        if (v !== null && typeof v === 'object' && !Array.isArray(v)) out.push(v as Record<string, unknown>)
      } catch {
        // a torn last line
      }
    }
  } catch {
    // unreadable
  }
  return out
}

/** Builds the model of one trace (exported for tests that build traces in memory). */
export function modelOf (trace: ProcessTrace, i: number, fileBytes = 0, badLines = 0): ProcModel {
  const idx = indexTrace(trace)
  const windows = new Map<number, RootWindow>()
  const excl = new Map<number, Map<number, number>>()
  for (const root of trace.roots.values()) {
    const spans = idx.byRoot.get(root.id) ?? []
    const win = rootWindow(root, spans)
    windows.set(root.id, win)
    excl.set(root.id, sweepRoot(trace, idx, root, spans, win))
  }
  const isDevice = trace.device !== undefined
  return {
    i,
    trace,
    idx,
    windows,
    excl,
    domain: isDevice ? trace.label : HOST_DOMAIN,
    isDevice,
    baseMs: trace.epochMs - trace.startUs / 1000,
    fileName: basename(trace.file),
    fileBytes,
    badLines
  }
}

/**
 * Host processes share one clock: every host process is mapped through the first one's anchor, so two
 * host spans keep their exact order and distance (each process's own epochMs is rounded to 1 ms).
 */
export function alignHostBases (procs: ProcModel[]): void {
  const host = procs.filter((p) => !p.isDevice).sort((a, b) => a.trace.label.localeCompare(b.trace.label))
  const first = host[0]
  if (first === undefined) return
  for (const p of host) p.baseMs = first.baseMs
}

/** Host-side phone sample files (vt profile device threads / launch): <label>.threads.jsonl, <label>.startup.jsonl. */
export const SAMPLE_FILE = /^([a-z0-9-]{1,32})\.(threads|startup)\.jsonl$/

/**
 * The run's processes grouped by label, groups in the order of their first process, each oldest first:
 * a phone whose app restarted has 2+ processes (traces) under one label and is still one device.
 */
export function procsByLabel (procs: readonly ProcModel[]): ProcModel[][] {
  const by = new Map<string, ProcModel[]>()
  for (const p of procs) by.set(p.trace.label, [...(by.get(p.trace.label) ?? []), p])
  for (const ps of by.values()) ps.sort((a, b) => a.trace.epochMs - b.trace.epochMs || a.i - b.i)
  return [...by.values()]
}

export async function loadRun (traceDir: string): Promise<RunModel> {
  const files = readdirSync(traceDir).filter((f) => f.endsWith('.trace.jsonl')).sort()
  const procs: ProcModel[] = []
  let badLines = 0
  for (const f of files) {
    const path = join(traceDir, f)
    const { trace, bad } = await readTrace(path)
    if (trace.label.length === 0) {
      badLines += bad
      continue
    }
    badLines += bad
    procs.push(modelOf(trace, procs.length, statSync(path).size, bad))
  }
  alignHostBases(procs)
  const threads: Record<string, ThreadSampleRec[]> = {}
  const threadFiles: Record<string, string[]> = {}
  const startup: Record<string, Array<Record<string, unknown>>> = {}
  const names = readdirSync(traceDir).filter((f) => SAMPLE_FILE.test(f))
  // a traced label takes its own thread file and the sampler's numbered re-runs; any other file keeps its label
  const labels = new Set(procs.map((p) => p.trace.label))
  for (const label of labels) {
    const own = threadFilesOf(label, names, labels)
    if (own.length > 0) threadFiles[label] = own
  }
  const claimed = new Set(Object.values(threadFiles).flat())
  for (const f of names) {
    const m = SAMPLE_FILE.exec(f) as RegExpExecArray
    const label = m[1] as string
    if (m[2] === 'startup') startup[label] = readJsonl(join(traceDir, f))
    else if (!claimed.has(f)) threadFiles[label] = [f]
  }
  for (const [label, files] of Object.entries(threadFiles)) {
    threads[label] = files.flatMap((f) => readJsonl(join(traceDir, f))).filter((r) => typeof r.t === 'number').map((r) => r as unknown as ThreadSampleRec).sort((a, b) => a.t - b.t)
  }
  return { dir: traceDir, procs, badLines, threads, threadFiles, startup }
}

/** The run's step roots (verb roots), with their process. */
export function stepRoots (model: RunModel): Array<{ p: ProcModel, rootId: number }> {
  const out: Array<{ p: ProcModel, rootId: number }> = []
  for (const p of model.procs) for (const r of p.trace.roots.values()) if (r.kind === 'verb') out.push({ p, rootId: r.id })
  return out
}

/** A step's display name: the root name without its role prefix (`voter.join network` -> `join network`). */
export function stepNameOf (name: string): string {
  return name.replace(/^[a-z]+\./, '')
}
