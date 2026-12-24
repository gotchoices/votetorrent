// `vt profile report <state>`: the state dir must be absolute and hold ev/profile/*.trace.jsonl.
// `vt profile device pull <state> [--app voter|authority] [--ios] [--device ID] [--label L]` and
// `vt profile device threads <state> --label L [--app …] [--device SERIAL] [--seconds N]`: see device-pull.ts.
// `vt profile device cpu <state> --label L [--app …] [--port P] [--target TEXT] [--seconds N]`: see device-cpu.ts.
// `vt profile device launch <state> --label L [--app …] [--device SERIAL] [--cold]`: see device-pull.ts.
// `vt profile bench <run dir>… --out <dir> [--no-raw] [--logs] [--otel] [--otel-min-us N]`: see bench.ts.
// `vt profile otel <run dir> --out <file.json> [--min-us N]`: see otel.ts.
// argv is never echoed; a refusal prints its code alone.

import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { EXIT, type ExitCode } from '../../cli/exit-codes.js'
import type { CliIo } from '../../cli/run-cli.js'
import { buildDeviceReport } from './device-report.js'
import { buildReport } from './report.js'

const DEVICE_USAGE = 'usage: vt profile device pull <state> [--app voter|authority] [--ios] [--device ID] [--label L]\n' +
  '       vt profile device threads <state> --label L [--app voter|authority] [--device SERIAL] [--seconds N]\n' +
  '       vt profile device cpu <state> --label L [--app voter|authority] [--port 8081] [--target TEXT] [--seconds N]\n' +
  '       vt profile device launch <state> --label L [--app voter|authority] [--device SERIAL] [--cold]\n'

/** --flag value pairs and bare switches; undefined on an unknown flag or a missing value. */
function flags (args: readonly string[], valued: readonly string[], bare: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (bare.includes(a)) { out[a] = '1'; continue }
    if (!valued.includes(a) || i + 1 >= args.length) return undefined
    out[a] = args[++i] as string
  }
  return out
}

async function runDeviceCommand (argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const [verb, state, ...rest] = argv
  if ((verb !== 'pull' && verb !== 'threads' && verb !== 'cpu' && verb !== 'launch') || state === undefined) {
    io.err(DEVICE_USAGE)
    return EXIT.USAGE
  }
  if (!isAbsolute(state)) {
    io.err('vt profile: state-relative\n')
    return EXIT.USAGE
  }
  const f = flags(rest, verb === 'cpu' ? ['--app', '--label', '--seconds', '--port', '--target'] : ['--app', '--device', '--label', '--seconds'], verb === 'pull' ? ['--ios'] : verb === 'launch' ? ['--cold'] : [])
  const app = f?.['--app'] ?? 'voter'
  const seconds = f?.['--seconds'] === undefined ? undefined : Number(f['--seconds'])
  if (f === undefined || (app !== 'voter' && app !== 'authority') || (seconds !== undefined && !(Number.isInteger(seconds) && seconds > 0))) {
    io.err(DEVICE_USAGE)
    return EXIT.USAGE
  }
  const { APP_IDS, PullError, launchApp, pullDeviceTraces, sampleThreads } = await import('./device-pull.js')
  try {
    if (verb === 'pull') {
      const r = await pullDeviceTraces({ state, app, platform: f['--ios'] === '1' ? 'ios' : 'android', device: f['--device'], label: f['--label'] })
      io.out(`PROFILE-PULL files=${r.files.length} parts=${r.parts} skipped=${r.skipped} incomplete=${r.incomplete.length}\n`)
      for (const name of r.files) io.out(`PROFILE-FILE ev/profile/${name}\n`)
      for (const what of r.incomplete) io.out(`PROFILE-INCOMPLETE ${what}\n`)
      return r.files.length > 0 && r.incomplete.length === 0 ? EXIT.PASS : EXIT.FAIL
    }
    const label = f['--label']
    if (label === undefined) {
      io.err(DEVICE_USAGE)
      return EXIT.USAGE
    }
    if (verb === 'launch') {
      const r = await launchApp({ state, app, label, device: f['--device'], cold: f['--cold'] === '1' })
      io.out(`PROFILE-LAUNCH state=${r.launchState ?? 'unknown'} total-ms=${r.totalMs ?? 'unknown'} wait-ms=${r.waitMs ?? 'unknown'} status=${r.status ?? 'unknown'} file=${r.file.slice(state.length + 1)}\n`)
      return EXIT.PASS
    }
    if (verb === 'cpu') {
      const port = f['--port'] === undefined ? 8081 : Number(f['--port'])
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        io.err(DEVICE_USAGE)
        return EXIT.USAGE
      }
      const { captureDeviceCpu } = await import('./device-cpu.js')
      io.out(`PROFILE-CPU recording${seconds === undefined ? ' (Ctrl-C to stop)' : ''}\n`)
      const r = await captureDeviceCpu({ state, label, appId: APP_IDS[app], port, match: f['--target'], seconds })
      io.out(`PROFILE-CPU samples=${r.samples} frames-mapped=${r.mapped}/${r.frames} anchored=${r.anchored} file=${r.file.slice(state.length + 1)}\n`)
      return r.samples > 0 ? EXIT.PASS : EXIT.FAIL
    }
    io.out('PROFILE-THREADS sampling (Ctrl-C to stop)\n')
    const r = await sampleThreads({ state, app, label, device: f['--device'], seconds })
    io.out(`PROFILE-THREADS samples=${r.samples} file=${r.file.slice(state.length + 1)}\n`)
    return r.samples > 0 ? EXIT.PASS : EXIT.FAIL
  } catch (err) {
    io.err(`vt profile device: ${err instanceof PullError ? err.code : 'failed'}\n`)
    return EXIT.FAIL
  }
}

const ANALYSIS_USAGE = 'usage: vt profile bench <run dir>... --out <dir> [--baseline <unprofiled run dir>]... [--no-raw] [--logs] [--otel] [--otel-min-us N]\n' +
  '       vt profile otel <run dir> --out <file.json> [--min-us N]\n'

/** `bench`: every non-flag argument is a run dir; flags may come anywhere. */
async function runBenchCommand (argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const runs: string[] = []
  const baseline: string[] = []
  let out: string | undefined
  let raw = true
  let logs = false
  let otel = false
  let minUs: number | undefined
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string
    if (a === '--out' && i + 1 < argv.length) out = argv[++i]
    else if (a === '--baseline' && i + 1 < argv.length) baseline.push(argv[++i] as string)
    else if (a === '--otel-min-us' && i + 1 < argv.length) minUs = Number(argv[++i])
    else if (a === '--no-raw') raw = false
    else if (a === '--logs') logs = true
    else if (a === '--otel') otel = true
    else if (a.startsWith('--')) {
      io.err(ANALYSIS_USAGE)
      return EXIT.USAGE
    } else runs.push(a)
  }
  if (out === undefined || runs.length === 0 || (minUs !== undefined && !(Number.isInteger(minUs) && minUs >= 0))) {
    io.err(ANALYSIS_USAGE)
    return EXIT.USAGE
  }
  if (!isAbsolute(out) || runs.some((r) => !isAbsolute(r)) || baseline.some((r) => !isAbsolute(r))) {
    io.err('vt profile: state-relative\n')
    return EXIT.USAGE
  }
  const { runBench } = await import('./bench.js')
  const r = await runBench({ runs, out, raw, logs, otel, otelMinUs: minUs, baseline })
  io.out(`PROFILE-BENCH runs=${r.data.runs.length} skipped=${r.data.skipped.length} steps=${r.data.steps.length} files=${r.files.length}\n`)
  for (const s of r.data.skipped) io.out(`PROFILE-SKIPPED ${s.reason}\n`)
  for (const f of r.files) io.out(`PROFILE-FILE ${f.slice(r.out.length + 1)}\n`)
  return r.data.runs.length > 0 ? EXIT.PASS : EXIT.FAIL
}

async function runOtelCommand (argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const [dir, ...rest] = argv
  const f = flags(rest, ['--out', '--min-us'], [])
  const minUs = f?.['--min-us'] === undefined ? undefined : Number(f['--min-us'])
  if (dir === undefined || f === undefined || f['--out'] === undefined || (minUs !== undefined && !(Number.isInteger(minUs) && minUs >= 0))) {
    io.err(ANALYSIS_USAGE)
    return EXIT.USAGE
  }
  if (!isAbsolute(dir) || !isAbsolute(f['--out'])) {
    io.err('vt profile: state-relative\n')
    return EXIT.USAGE
  }
  const { loadRun, resolveTraceDir } = await import('./run-model.js')
  const { matchRun } = await import('./cross-device.js')
  const { writeOtlp } = await import('./otel.js')
  const traceDir = resolveTraceDir(dir)
  if (traceDir === undefined) {
    io.err('vt profile: no-profile\n')
    return EXIT.USAGE
  }
  const model = await loadRun(traceDir)
  const r = writeOtlp(model, matchRun(model), f['--out'], { minUs })
  io.out(`PROFILE-OTEL trace-id=${r.traceId} spans=${r.spans} links=${r.links} skipped=${r.skipped} bytes=${r.bytes}\n`)
  return r.spans > 1 ? EXIT.PASS : EXIT.FAIL
}

export async function runProfileCommand (argv: readonly string[], io: CliIo): Promise<ExitCode> {
  if (argv[0] === 'device') return await runDeviceCommand(argv.slice(1), io)
  if (argv[0] === 'bench') return await runBenchCommand(argv.slice(1), io)
  if (argv[0] === 'otel') return await runOtelCommand(argv.slice(1), io)
  const [sub, state, ...rest] = argv
  if (sub !== 'report' || state === undefined || rest.length > 0) {
    io.err('usage: vt profile report <state>\n' + ANALYSIS_USAGE + DEVICE_USAGE)
    return EXIT.USAGE
  }
  if (!isAbsolute(state)) {
    io.err('vt profile: state-relative\n')
    return EXIT.USAGE
  }
  if (!existsSync(join(state, 'ev', 'profile'))) {
    io.err('vt profile: no-profile\n')
    return EXIT.USAGE
  }
  const r = await buildReport(state)
  const d = await buildDeviceReport(state)
  io.out(`PROFILE-REPORT steps=${r.steps.length} device-steps=${d.steps.length} devices=${d.devices.length} files=${r.files.length + d.files.length}\n`)
  for (const f of [...r.files, ...d.files]) io.out(`PROFILE-FILE ${f.slice(state.length + 1)}\n`)
  return EXIT.PASS
}
