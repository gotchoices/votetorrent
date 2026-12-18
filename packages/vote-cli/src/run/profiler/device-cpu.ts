// `vt profile device cpu`: a Hermes CPU profile of a phone running a DEBUG build served by Metro, saved
// where `vt profile report` reads it (<state>/profile-cpu/<label>/<ms>.cpuprofile).
//
// Over Metro's CDP proxy: GET /json/list, then a WebSocket to the app's runtime (RN 0.87 refuses one with
// no Origin header), Profiler.start (never Profiler.enable: Hermes answers it "Unsupported method"), the
// on-device profiler's anchor (a named 30 ms spin the report finds in both the trace and the samples, to
// put them on one clock), then Profiler.stop after --seconds or Ctrl-C. Each frame's bundle position is
// mapped to its source file through the bundle's source map, so frames classify by package (noble,
// quereus, optimystic, libp2p…) exactly as host profiles do. A release build has no CDP: use a debug one.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { PullError, LABEL_RE } from './device-pull.js'

interface CdpTarget { id?: string, title?: string, description?: string, vm?: string, webSocketDebuggerUrl?: string }
interface CallFrame { functionName: string, url: string, lineNumber?: number, columnNumber?: number, scriptId?: string }
interface ProfileNode { id: number, callFrame: CallFrame, children?: number[] }
interface Profile { nodes: ProfileNode[], startTime: number, endTime: number, samples: number[], timeDeltas: number[] }

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_IDX = new Int8Array(128).fill(-1)
for (let i = 0; i < B64.length; i++) B64_IDX[B64.charCodeAt(i)] = i

/** Per generated line: [genCol, srcIdx] pairs sorted by genCol (srcIdx -1 = unmapped segment). */
export function decodeMappings (mappings: string): Int32Array[] {
  const lines: Int32Array[] = []
  let src = 0
  let seg: number[] = []
  let line: number[] = []
  let col = 0
  let value = 0
  let shift = 0
  const flushSeg = (): void => {
    if (seg.length === 0) return
    col += seg[0] as number
    if (seg.length >= 4) src += seg[1] as number
    line.push(col, seg.length >= 4 ? src : -1)
    seg = []
  }
  for (let i = 0; i <= mappings.length; i++) {
    const ch = i === mappings.length ? ';' : mappings[i] as string
    if (ch === ',' || ch === ';') {
      flushSeg()
      if (ch === ';') {
        lines.push(Int32Array.from(line))
        line = []
        col = 0
      }
      continue
    }
    const d = B64_IDX[ch.charCodeAt(0)] ?? -1
    if (d < 0) throw new PullError('sourcemap-invalid')
    value += (d & 31) << shift
    if ((d & 32) !== 0) {
      shift += 5
    } else {
      const neg = (value & 1) === 1
      const v = value >>> 1
      seg.push(neg ? -v : v)
      value = 0
      shift = 0
    }
  }
  return lines
}

/** The source index at a 0-based generated line and column, or -1. */
export function sourceAt (lines: readonly Int32Array[], line: number, col: number): number {
  const l = lines[line]
  if (l === undefined || l.length === 0) return -1
  let a = 0
  let b = l.length / 2
  while (a < b) {
    const m = (a + b) >> 1
    if ((l[2 * m] as number) <= col) a = m + 1
    else b = m
  }
  return a === 0 ? -1 : l[2 * (a - 1) + 1] as number
}

/** Rewrites each frame's bundle URL to its source path (frames the map does not cover keep theirs). */
export function symbolicate (profile: Profile, map: { sources: string[], mappings: string, sourceRoot?: string }): { mapped: number, frames: number } {
  const lines = decodeMappings(map.mappings)
  const root = map.sourceRoot ?? ''
  let mapped = 0
  let frames = 0
  for (const n of profile.nodes) {
    const f = n.callFrame
    if (typeof f.lineNumber !== 'number' || f.lineNumber < 0 || !/^https?:/.test(f.url)) continue
    frames++
    const s = sourceAt(lines, f.lineNumber, f.columnNumber ?? 0)
    const path = s >= 0 ? map.sources[s] : undefined
    if (path !== undefined) {
      f.url = root + path
      mapped++
    }
  }
  return { mapped, frames }
}

/** The bundle's source map URL: the same request with .bundle -> .map. */
export function mapUrlOf (bundleUrl: string): string | undefined {
  const u = new URL(bundleUrl)
  if (!u.pathname.endsWith('.bundle')) return undefined
  u.pathname = u.pathname.replace(/\.bundle$/, '.map')
  return u.toString()
}

export function pickTarget (targets: readonly CdpTarget[], appId: string, match?: string): CdpTarget {
  const usable = targets.filter((t) => typeof t.webSocketDebuggerUrl === 'string')
  const text = (t: CdpTarget): string => `${t.title ?? ''} ${t.description ?? ''} ${t.vm ?? ''}`
  const pool = match !== undefined ? usable.filter((t) => text(t).includes(match)) : usable.filter((t) => text(t).includes(appId))
  if (pool.length === 0) throw new PullError('no-target')
  // RN lists one page per React instance; the newest is last
  return pool[pool.length - 1] as CdpTarget
}

export interface CpuOptions {
  state: string
  label: string
  appId: string
  port?: number
  match?: string
  seconds?: number
}

export async function captureDeviceCpu (opts: CpuOptions): Promise<{ file: string, samples: number, mapped: number, frames: number, anchored: boolean }> {
  if (!LABEL_RE.test(opts.label)) throw new PullError('label-invalid')
  const port = opts.port ?? 8081
  const base = `http://localhost:${port}`
  const list = await fetch(`${base}/json/list`).then(async (r) => await (r.json() as Promise<CdpTarget[]>)).catch(() => { throw new PullError('metro-unreachable') })
  const target = pickTarget(list, opts.appId, opts.match)
  const WS = WebSocket as unknown as new (url: string, init: { headers: Record<string, string> }) => WebSocket
  const ws = new WS(target.webSocketDebuggerUrl as string, { headers: { Origin: base } })
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new PullError('cdp-refused')))
  })
  let nextId = 1
  const pending = new Map<number, { resolve: (v: any) => void, reject: (e: Error) => void }>()
  ws.addEventListener('message', (ev: MessageEvent) => {
    let msg: { id?: number, result?: unknown, error?: unknown }
    try { msg = JSON.parse(String(ev.data)) } catch { return }
    const p = msg.id === undefined ? undefined : pending.get(msg.id)
    if (p === undefined) return
    pending.delete(msg.id as number)
    if (msg.error !== undefined) p.reject(new PullError('cdp-error'))
    else p.resolve(msg.result)
  })
  const send = async (method: string, params: Record<string, unknown> = {}): Promise<any> => await new Promise((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  let profile: Profile | undefined
  let anchored = false
  try {
    await send('Profiler.start')
    const r = await send('Runtime.evaluate', { expression: "(function(){var p=globalThis.__VT_PROFILER__;if(!p)return 'none';p.anchor();p.flush();return 'anchored'})()", returnByValue: true })
    anchored = (r as { result?: { value?: unknown } })?.result?.value === 'anchored'
    await new Promise<void>((resolve) => {
      const done = (): void => { process.removeListener('SIGINT', done); clearTimeout(timer); resolve() }
      const timer = opts.seconds === undefined ? undefined : setTimeout(done, opts.seconds * 1000)
      process.once('SIGINT', done)
    })
    profile = (await send('Profiler.stop') as { profile?: Profile }).profile
    await send('Runtime.evaluate', { expression: "(function(){var p=globalThis.__VT_PROFILER__;if(p)p.flush();return 1})()" }).catch(() => undefined)
  } finally {
    try { ws.close() } catch { /* gone */ }
  }
  if (profile === undefined || !Array.isArray(profile.samples)) throw new PullError('no-profile')
  let mapped = 0
  let frames = 0
  const bundleUrl = profile.nodes.map((n) => n.callFrame.url).find((u) => /^https?:.*\.bundle/.test(u))
  const mapUrl = bundleUrl === undefined ? undefined : mapUrlOf(bundleUrl)
  if (mapUrl !== undefined) {
    try {
      const map = await fetch(mapUrl).then(async (r) => await (r.json() as Promise<{ sources: string[], mappings: string, sourceRoot?: string }>))
      ;({ mapped, frames } = symbolicate(profile, map))
    } catch {
      // unsymbolicated: frames classify by function name only
    }
  }
  const dir = join(opts.state, 'profile-cpu', opts.label)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, `${Date.now()}.cpuprofile`)
  writeFileSync(file, JSON.stringify(profile), { mode: 0o600 })
  return { file, samples: profile.samples.length, mapped, frames, anchored }
}
