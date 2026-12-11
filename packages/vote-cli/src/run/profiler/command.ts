// `vt profile report <state>`: the state dir must be absolute and hold ev/profile/*.trace.jsonl. argv
// is never echoed; a refusal prints its code alone.

import { existsSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { EXIT, type ExitCode } from '../../cli/exit-codes.js'
import type { CliIo } from '../../cli/run-cli.js'
import { buildReport } from './report.js'

export async function runProfileCommand (argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const [sub, state, ...rest] = argv
  if (sub !== 'report' || state === undefined || rest.length > 0) {
    io.err('usage: vt profile report <state>\n')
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
  io.out(`PROFILE-REPORT steps=${r.steps.length} files=${r.files.length}\n`)
  for (const f of r.files) io.out(`PROFILE-FILE ${f.slice(state.length + 1)}\n`)
  return EXIT.PASS
}
