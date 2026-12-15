// `vt tsa serve --state <dir> [--port 7318] [--host 127.0.0.1] [--advertise <host>] [--upstream <url>]`:
// run the development timestamp authority and its voter proxy until SIGINT or SIGTERM (see
// dev-tsa-server.ts). It prints one ready line and the path of the entry file to pass to
// `vt officer propose-network-revision --tsa-file`. Use --host 0.0.0.0 with --advertise <LAN ip> (or
// 10.0.2.2 for an Android emulator) so phones can reach it.
// argv is never echoed; a refusal prints its code alone.

import { isAbsolute } from 'node:path'
import { EXIT, type ExitCode } from '../cli/exit-codes.js'
import type { CliIo } from '../cli/run-cli.js'

export const TSA_USAGE = 'usage: vt tsa serve --state <abs dir> [--port 7318] [--host 127.0.0.1] [--advertise HOST] [--upstream URL]\n'

const HOST_RE = /^[A-Za-z0-9.:\-]{1,253}$/
const URL_RE = /^https?:\/\/[^\s]{1,2000}$/

function flags(args: readonly string[], valued: readonly string[]): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string
    if (!valued.includes(a) || i + 1 >= args.length || out[a] !== undefined) return undefined
    out[a] = args[++i] as string
  }
  return out
}

export interface TsaCommandHooks {
  /** resolves when the server should stop; SIGINT or SIGTERM by default */
  stopped?: () => Promise<void>
}

export async function runTsaCommand(argv: readonly string[], io: CliIo, hooks: TsaCommandHooks = {}): Promise<ExitCode> {
  const [verb, ...rest] = argv
  const f = verb === 'serve' ? flags(rest, ['--state', '--port', '--host', '--advertise', '--upstream']) : undefined
  const port = f?.['--port'] === undefined ? undefined : Number(f['--port'])
  if (
    f === undefined || f['--state'] === undefined ||
    (port !== undefined && !(Number.isInteger(port) && port >= 0 && port < 65536)) ||
    (f['--host'] !== undefined && !HOST_RE.test(f['--host'])) ||
    (f['--advertise'] !== undefined && !HOST_RE.test(f['--advertise'])) ||
    (f['--upstream'] !== undefined && !URL_RE.test(f['--upstream']))
  ) {
    io.err(TSA_USAGE)
    return EXIT.USAGE
  }
  const state = f['--state']
  if (!isAbsolute(state)) {
    io.err('vt tsa: state-relative\n')
    return EXIT.USAGE
  }
  const { loadOrCreateDevTsa, startDevTsaServer, writeDevTsaEntryFile } = await import('./dev-tsa-server.js')
  const { tsa, created } = loadOrCreateDevTsa(state)
  let server
  try {
    server = await startDevTsaServer({
      tsa,
      ...(f['--host'] !== undefined ? { host: f['--host'] } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(f['--advertise'] !== undefined ? { advertiseHost: f['--advertise'] } : {}),
      ...(f['--upstream'] !== undefined ? { upstream: f['--upstream'] } : {}),
      log: (line) => io.out(line + '\n')
    })
  } catch (err) {
    io.err(`vt tsa: listen-failed ${(err as { code?: unknown }).code ?? ''}\n`)
    return EXIT.FAIL
  }
  const entryFile = writeDevTsaEntryFile(state, server.entry)
  io.out(`VT-TSA ready port=${server.port} keys=${created ? 'new' : 'reused'} url=${server.entry.url} proxy=${server.entry.proxy}${f['--upstream'] !== undefined ? ' upstream=set' : ''}\n`)
  io.out(`VT-TSA entry ${entryFile}\n`)
  await (hooks.stopped ?? (() => new Promise<void>((resolve) => {
    process.once('SIGINT', () => resolve())
    process.once('SIGTERM', () => resolve())
  })))()
  await server.close()
  io.out(`VT-TSA stopped tsa=${server.counts.tsa} proxy=${server.counts.proxy} refused=${server.counts.refused}\n`)
  return EXIT.PASS
}
