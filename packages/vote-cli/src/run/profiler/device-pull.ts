// `vt profile device pull|threads`: brings phone traces into a state dir's ev/profile/, where
// `vt profile report` reads them, and samples the app's per-thread CPU while a run is going.
//
// pull     Android: adb pulls /sdcard/Android/data/<app id>/files/vt-profile/*.trace.jsonl (no run-as, so
//          release builds work). iOS: devicectl copies the app container's Documents/vt-profile. Only file
//          names the profiler writes are taken (<role>-<label>-<ms>.trace.jsonl). --label rewrites the
//          trace's device label (the meta record and the file name), e.g. to tell two Redmis apart.
// threads  Android only: every second, one `top -H` of the app's process, stamped with the phone's own
//          wall clock ($EPOCHREALTIME), so the report lines the samples up with the trace without host
//          clock skew. Writes ev/profile/<label>.threads.jsonl: {t: epoch ms, threads: {name: %cpu}}.
//
//          Each sample also carries the process's resident memory (VmRSS from /proc/<pid>/status), and
//          every 5th one the battery level, temperature, charging source and the thermal status (P7):
//          {t, threads, rssKb?, battery?: {level, tempC, plugged}, thermal?}. The two dumpsys calls cost
//          the phone some CPU of their own (one each per 5 s); it shows under the phone's system threads,
//          not the app's.
// launch   Android only (P6): `am start -W` of the app's launcher activity (with --cold, after a force
//          stop), so the cold start (process start to first frame) is the phone's own measurement.
//          Appends {t, launchState, totalMs, waitMs, status} to ev/profile/<label>.startup.jsonl.
//
// Thread names are kept (mqt_v_js, mqt_v_native, hermes GC, binder…); of the rest of the phone only the
// numbers above are.

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type ProfileApp = 'voter' | 'authority'
export const APP_IDS: Readonly<Record<ProfileApp, string>> = { voter: 'org.votetorrent.voter', authority: 'org.votetorrent.authority' }

/** The file names the on-device profiler writes; anything else on the phone is ignored. */
export const TRACE_FILE_RE = /^(voter|authority)-([a-z0-9-]{1,32})-(\d{10,16})\.trace\.jsonl$/
/** One part of a trace written in parts (p001, p002, …, see the apps' profiler-boot.ts). */
export const PART_FILE_RE = /^(voter|authority)-([a-z0-9-]{1,32})-(\d{10,16})\.p(\d{3})\.trace\.jsonl$/
const isTraceName = (name: string): boolean => TRACE_FILE_RE.test(name) || PART_FILE_RE.test(name)
export const LABEL_RE = /^[a-z0-9-]{1,32}$/
const SERIAL_RE = /^[A-Za-z0-9._:-]{1,64}$/

export interface ExecResult { code: number, stdout: string, stderr: string }
export type Exec = (cmd: string, args: readonly string[]) => Promise<ExecResult>

export const execCommand: Exec = async (cmd, args) => await new Promise((resolve) => {
  const child = spawn(cmd, args as string[], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (b: Buffer) => { stdout += b.toString('utf8') })
  child.stderr.on('data', (b: Buffer) => { stderr += b.toString('utf8') })
  child.on('error', () => resolve({ code: 127, stdout, stderr }))
  child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }))
})

export class PullError extends Error {
  constructor (readonly code: string) { super(code) }
}

/** The trace text with its device label replaced in the meta record(s). Other lines pass through. */
export function relabelTrace (text: string, label: string): string {
  if (!LABEL_RE.test(label)) throw new PullError('label-invalid')
  return text.split('\n').map((line) => {
    if (!line.startsWith('["m",')) return line
    try {
      const rec = JSON.parse(line) as [string, Record<string, unknown>]
      if (typeof rec[1]?.label !== 'string') return line
      return JSON.stringify(['m', { ...rec[1], label }])
    } catch {
      return line
    }
  }).join('\n')
}

export interface PullOptions {
  state: string
  app: ProfileApp
  platform: 'android' | 'ios'
  /** adb serial (Android) or devicectl device id (iOS). */
  device?: string
  label?: string
}

/**
 * files: whole traces written to ev/profile/ (parts joined). parts: raw part files kept, unchanged, in
 * ev/profile/parts/. incomplete: what could not be brought over whole, said plainly: a copy that came
 * back shorter than the phone's file (kept as parts/<name>.short, never read as a trace) or a trace with
 * a part missing (its parts are kept, no joined file is written).
 */
export interface PullResult { files: string[], skipped: number, parts: number, incomplete: string[] }

/** What a platform's pull brought into the scratch folder: trace file names, and those copied short. */
interface Pulled { names: string[], short: Map<string, { got: number, size: number }> }

/** Copies the phone's traces into <state>/ev/profile/ (an existing file of the same name is replaced). */
export async function pullDeviceTraces (opts: PullOptions, exec: Exec = execCommand): Promise<PullResult> {
  if (opts.device !== undefined && !SERIAL_RE.test(opts.device)) throw new PullError('device-invalid')
  if (opts.label !== undefined && !LABEL_RE.test(opts.label)) throw new PullError('label-invalid')
  const outDir = join(opts.state, 'ev', 'profile')
  const partsDir = join(outDir, 'parts')
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const tmp = mkdtempSync(join(outDir, '.pull-'))
  try {
    const pulled = opts.platform === 'android' ? await pullAndroid(opts, tmp, exec) : await pullIos(opts, tmp, exec)
    const files: string[] = []
    const incomplete: string[] = []
    let skipped = 0
    let parts = 0
    const groups = new Map<string, { role: string, ms: string, parts: Map<number, string> }>()
    const outNameOf = (role: string, label: string, ms: string): string => `${role}-${opts.label ?? label}-${ms}.trace.jsonl`
    for (const name of pulled.names) {
      const whole = TRACE_FILE_RE.exec(name)
      const part = PART_FILE_RE.exec(name)
      if (whole === null && part === null) { skipped++; continue }
      let raw: Buffer
      try {
        raw = readFileSync(join(tmp, name))
      } catch {
        skipped++
        continue
      }
      const short = pulled.short.get(name)
      if (short !== undefined) {
        mkdirSync(partsDir, { recursive: true, mode: 0o700 })
        writeFileSync(join(partsDir, `${name}.short`), raw, { mode: 0o600 })
        incomplete.push(`${name} copied ${short.got} of ${short.size} bytes`)
        continue
      }
      if (part !== null) {
        mkdirSync(partsDir, { recursive: true, mode: 0o700 })
        writeFileSync(join(partsDir, name), raw, { mode: 0o600 })
        parts++
        const key = outNameOf(part[1] as string, part[2] as string, part[3] as string)
        const g = groups.get(key) ?? { role: part[1] as string, ms: part[3] as string, parts: new Map<number, string>() }
        g.parts.set(Number(part[4]), name)
        groups.set(key, g)
        continue
      }
      const m = whole as RegExpExecArray
      const outName = outNameOf(m[1] as string, m[2] as string, m[3] as string)
      const text = raw.toString('utf8')
      writeFileSync(join(outDir, outName), opts.label === undefined ? text : relabelTrace(text, opts.label), { mode: 0o600 })
      files.push(outName)
    }
    // a parted trace is joined only when p001..pN are all here: a gap would silently lose its spans
    for (const [outName, g] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const n = Math.max(...g.parts.keys())
      const missing: string[] = []
      for (let i = 1; i <= n; i++) if (!g.parts.has(i)) missing.push(`p${String(i).padStart(3, '0')}`)
      for (const name of pulled.short.keys()) {
        const p = PART_FILE_RE.exec(name)
        if (p !== null && outNameOf(p[1] as string, p[2] as string, p[3] as string) === outName && Number(p[4]) > n) missing.push(`p${p[4] as string}`)
      }
      if (missing.length > 0) {
        incomplete.push(`${outName} not joined: missing ${missing.join(' ')}`)
        continue
      }
      const text = [...g.parts.keys()].sort((a, b) => a - b).map((i) => readFileSync(join(partsDir, g.parts.get(i) as string), 'utf8')).join('')
      writeFileSync(join(outDir, outName), opts.label === undefined ? text : relabelTrace(text, opts.label), { mode: 0o600 })
      files.push(outName)
    }
    return { files, skipped, parts, incomplete }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function adbArgs (device: string | undefined, rest: string[]): string[] {
  return device === undefined ? rest : ['-s', device, ...rest]
}

async function pullAndroid (opts: PullOptions, tmp: string, exec: Exec): Promise<Pulled> {
  const dir = `/sdcard/Android/data/${APP_IDS[opts.app]}/files/vt-profile`
  const ls = await exec('adb', adbArgs(opts.device, ['shell', 'ls', '-1', dir]))
  if (ls.code !== 0) throw new PullError(/no such file|not found/i.test(ls.stdout + ls.stderr) ? 'no-traces' : 'adb-failed')
  const names = ls.stdout.split(/\r?\n/).map((s) => s.trim()).filter(isTraceName)
  for (const name of names) {
    const r = await exec('adb', adbArgs(opts.device, ['pull', `${dir}/${name}`, join(tmp, name)]))
    if (r.code !== 0) throw new PullError('adb-pull-failed')
  }
  return { names, short: new Map() }
}

/**
 * iOS: lists Documents/vt-profile (devicectl's JSON gives each file's size), then copies the trace files
 * ONE AT A TIME and checks each copy's size against the listing. A copy of a file the app is still
 * writing stops at a 10 MB boundary with an error (run 2026-12-14: 80,000,000 then 90,000,000 bytes of a
 * growing ~90 MB trace), so a failed or short copy is kept and reported as short, never passed as whole.
 */
async function pullIos (opts: PullOptions, tmp: string, exec: Exec): Promise<Pulled> {
  if (opts.device === undefined) throw new PullError('ios-needs-device')
  const container = ['--device', opts.device, '--domain-type', 'appDataContainer', '--domain-identifier', APP_IDS[opts.app]]
  const listing = join(tmp, '.listing.json')
  const ls = await exec('xcrun', ['devicectl', 'device', 'info', 'files', ...container, '--subdirectory', 'Documents/vt-profile', '--json-output', listing])
  if (ls.code !== 0) throw new PullError('devicectl-failed')
  let entries: Array<{ name?: unknown, metadata?: { size?: unknown }, resources?: { isDirectory?: unknown } }>
  try {
    entries = (JSON.parse(readFileSync(listing, 'utf8')) as { result?: { files?: typeof entries } }).result?.files ?? []
  } catch {
    throw new PullError('devicectl-bad-listing')
  }
  const names: string[] = []
  const short = new Map<string, { got: number, size: number }>()
  for (const e of entries) {
    const name = typeof e.name === 'string' ? e.name : ''
    if (!isTraceName(name) || e.resources?.isDirectory === true) continue
    const size = typeof e.metadata?.size === 'number' ? e.metadata.size : -1
    const dest = join(tmp, name)
    const r = await exec('xcrun', ['devicectl', 'device', 'copy', 'from', ...container, '--source', `Documents/vt-profile/${name}`, '--destination', dest])
    let got = 0
    try { got = statSync(dest).size } catch { got = 0 }
    if (got === 0 && r.code !== 0) throw new PullError('devicectl-failed')
    names.push(name)
    if (r.code !== 0 || got !== size) short.set(name, { got, size })
  }
  return { names, short }
}

/**
 * One `top -H` frame -> thread name -> %CPU (threads of the same name summed). Reads the header row for
 * the %CPU column; the thread name is the last column. Run 1 (2026-12-14) wrote 3,070 empty samples
 * because the header was matched as whitespace tokens only and `%CPU[CMD]` is one token.
 */
export function parseTopThreads (frame: string): Record<string, number> {
  const out: Record<string, number> = {}
  const lines = frame.split(/\r?\n/)
  let cpuCol = -1
  let nameCol = -1
  for (const raw of lines) {
    const line = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim()
    if (line.length === 0) continue
    const cols = line.split(/\s+/)
    if (cpuCol < 0) {
      // toybox marks the sort column with brackets that may touch a neighbour: the SM-A085F and the
      // Redmi 8 both print `TID %CPU[CMD]`. Brackets are separators here, never part of a name.
      const head = line.replace(/[[\]]/g, ' ').trim().split(/\s+/)
      const i = head.findIndex((c) => c === '%CPU')
      if (i >= 0 && head.includes('TID')) {
        cpuCol = i
        nameCol = head.length - 1
      }
      continue
    }
    if (cols.length < nameCol + 1) continue
    const pct = Number(cols[cpuCol])
    if (!Number.isFinite(pct)) continue
    const name = cols.slice(nameCol).join(' ').replace(/[^A-Za-z0-9_.:#@ -]/g, '_').slice(0, 40)
    if (name.length === 0) continue
    out[name] = Math.round(((out[name] ?? 0) + pct) * 10) / 10
  }
  return out
}

/** VmRSS in kB from a /proc/<pid>/status line (`VmRSS:   123456 kB`), or undefined. */
export function parseVmRss (text: string): number | undefined {
  const m = /VmRSS:\s*(\d+)\s*kB/.exec(text)
  return m === null ? undefined : Number(m[1])
}

/** `dumpsys battery` lines -> level %, temperature °C (the dump gives tenths) and the charging source. */
export function parseBattery (text: string): { level?: number, tempC?: number, plugged?: string } | undefined {
  const num = (key: string): number | undefined => {
    const m = new RegExp(`(?:^|[;\\n])\\s*${key}:\\s*(-?\\d+)`).exec(text)
    return m === null ? undefined : Number(m[1])
  }
  const on = (key: string): boolean => new RegExp(`(?:^|[;\\n])\\s*${key} powered:\\s*true`).test(text)
  const level = num('level')
  const temp = num('temperature')
  if (level === undefined && temp === undefined) return undefined
  const plugged = on('AC') ? 'ac' : on('USB') ? 'usb' : on('Wireless') ? 'wireless' : 'none'
  return { ...(level === undefined ? {} : { level }), ...(temp === undefined ? {} : { tempC: temp / 10 }), plugged }
}

/** `dumpsys thermalservice` -> the current thermal status (0 none … 6 shutdown), or undefined. */
export function parseThermal (text: string): number | undefined {
  const m = /Thermal Status:\s*(\d)/.exec(text)
  return m === null ? undefined : Number(m[1])
}

/** The shell loop sampleThreads runs on the phone (exported for the test). */
export function samplerLoop (pid: string): string {
  if (!/^\d{1,8}$/.test(pid)) throw new PullError('app-not-running')
  // [ -d /proc/PID ] rather than kill -0: the shell user may not signal another app's process
  return `i=0; while [ -d /proc/${pid} ]; do echo "@@T \${EPOCHREALTIME:-\$(date +%s)}"; ` +
    `top -H -b -n 1 -d 1 -p ${pid} -o TID,%CPU,CMD 2>/dev/null; ` +
    `echo "@@R $(grep VmRSS /proc/${pid}/status 2>/dev/null)"; ` +
    `if [ $((i % 5)) -eq 0 ]; then ` +
    `echo "@@B $(dumpsys battery 2>/dev/null | grep -E '^ *(level|temperature|AC powered|USB powered|Wireless powered):' | tr '\\n' ';')"; ` +
    `echo "@@H $(dumpsys thermalservice 2>/dev/null | grep -m1 'Thermal Status')"; fi; ` +
    `i=$((i+1)); sleep 1; done; echo "@@END"`
}

export interface ThreadOptions {
  state: string
  app: ProfileApp
  label: string
  device?: string
  /** Stop after this many seconds (default: until interrupted). */
  seconds?: number
  onSample?: (n: number) => void
}

/** Streams per-thread CPU samples of the app's process into <state>/ev/profile/<label>.threads.jsonl. */
export async function sampleThreads (opts: ThreadOptions, exec: Exec = execCommand): Promise<{ samples: number, file: string }> {
  if (!LABEL_RE.test(opts.label)) throw new PullError('label-invalid')
  if (opts.device !== undefined && !SERIAL_RE.test(opts.device)) throw new PullError('device-invalid')
  const pid = (await exec('adb', adbArgs(opts.device, ['shell', 'pidof', APP_IDS[opts.app]]))).stdout.trim().split(/\s+/)[0] ?? ''
  if (!/^\d{1,8}$/.test(pid)) throw new PullError('app-not-running')
  const outDir = join(opts.state, 'ev', 'profile')
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const file = join(outDir, `${opts.label}.threads.jsonl`)
  const loop = samplerLoop(pid)
  const child = spawn('adb', adbArgs(opts.device, ['shell', loop]), { stdio: ['ignore', 'pipe', 'ignore'] })
  let samples = 0
  let buf = ''
  let t: number | undefined
  let frame: string[] = []
  let extra: Record<string, unknown> = {}
  const emit = (): void => {
    if (t !== undefined && (frame.length > 0 || Object.keys(extra).length > 0)) {
      const threads = parseTopThreads(frame.join('\n'))
      if (Object.keys(threads).length > 0 || Object.keys(extra).length > 0) {
        appendFileSync(file, JSON.stringify({ t, threads, ...extra }) + '\n', { mode: 0o600 })
        samples++
        opts.onSample?.(samples)
      }
    }
    frame = []
    extra = {}
  }
  child.stdout.on('data', (b: Buffer) => {
    buf += b.toString('utf8')
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      const m = /^@@T (\d+(?:\.\d+)?)/.exec(line.trim())
      if (m !== null) {
        emit()
        t = Math.round(Number(m[1]) * 1000)
      } else if (line.startsWith('@@R ')) {
        const rss = parseVmRss(line)
        if (rss !== undefined) extra.rssKb = rss
      } else if (line.startsWith('@@B ')) {
        const battery = parseBattery(line.slice(4))
        if (battery !== undefined) extra.battery = battery
      } else if (line.startsWith('@@H ')) {
        const thermal = parseThermal(line)
        if (thermal !== undefined) extra.thermal = thermal
      } else if (line.trim() === '@@END') {
        emit()
      } else {
        frame.push(line)
      }
    }
  })
  const stop = (): void => { child.kill('SIGINT') }
  process.once('SIGINT', stop)
  const timer = opts.seconds === undefined ? undefined : setTimeout(stop, opts.seconds * 1000)
  await new Promise<void>((resolve) => child.on('close', () => resolve()))
  emit()
  if (timer !== undefined) clearTimeout(timer)
  process.removeListener('SIGINT', stop)
  return { samples, file }
}

/** `am start -W` output -> launch state and the phone's own times (ms). */
export function parseAmStart (text: string): { launchState?: string, totalMs?: number, waitMs?: number, status?: string } {
  const pick = (key: string): string | undefined => new RegExp(`^\\s*${key}:\\s*(\\S+)`, 'm').exec(text)?.[1]
  const total = pick('TotalTime')
  const wait = pick('WaitTime')
  const out: { launchState?: string, totalMs?: number, waitMs?: number, status?: string } = {}
  const state = pick('LaunchState')
  if (state !== undefined && /^[A-Z_]{1,16}$/.test(state)) out.launchState = state
  if (total !== undefined && /^\d+$/.test(total)) out.totalMs = Number(total)
  if (wait !== undefined && /^\d+$/.test(wait)) out.waitMs = Number(wait)
  const status = pick('Status')
  if (status !== undefined && /^[a-z_]{1,16}$/.test(status)) out.status = status
  return out
}

export interface LaunchOptions {
  state: string
  app: ProfileApp
  label: string
  device?: string
  /** Force-stop the app first, so the launch is a cold start. */
  cold?: boolean
}

/** Launches the app with `am start -W` and appends the phone's launch times to <label>.startup.jsonl. */
export async function launchApp (opts: LaunchOptions, exec: Exec = execCommand): Promise<{ file: string, launchState?: string, totalMs?: number, waitMs?: number, status?: string }> {
  if (!LABEL_RE.test(opts.label)) throw new PullError('label-invalid')
  if (opts.device !== undefined && !SERIAL_RE.test(opts.device)) throw new PullError('device-invalid')
  const appId = APP_IDS[opts.app]
  const resolved = (await exec('adb', adbArgs(opts.device, ['shell', 'cmd', 'package', 'resolve-activity', '--brief', appId]))).stdout.trim().split(/\r?\n/).pop() ?? ''
  if (!/^[A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+$/.test(resolved) || !resolved.startsWith(`${appId}/`)) throw new PullError('app-not-installed')
  const r = await exec('adb', adbArgs(opts.device, ['shell', 'am', 'start', '-W', ...(opts.cold === true ? ['-S'] : []), '-n', resolved]))
  const parsed = parseAmStart(r.stdout)
  if (r.code !== 0 || parsed.totalMs === undefined) throw new PullError('launch-failed')
  const outDir = join(opts.state, 'ev', 'profile')
  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const file = join(outDir, `${opts.label}.startup.jsonl`)
  appendFileSync(file, JSON.stringify({ t: Date.now(), cold: opts.cold === true, ...parsed }) + '\n', { mode: 0o600 })
  return { file, ...parsed }
}
