// Top-level dispatch for the vt binary: help, usage and the unknown-command path.
//
// argv is untrusted: a word may be a join code, a registration code or the path to a secret, so
// nothing from argv is ever echoed back. This module never calls assertFreshBuild: a usage or help
// request must work on an unbuilt tree, and the daemon start and `vt run` commands guard themselves.

import { EXIT, type ExitCode } from './exit-codes.js'
import { runRoleCommand, type LocalCommand } from '../ctl/commands.js'
import { isRole } from '../ctl/protocol.js'

// A role call only forwards a verb to its daemon over the control port, so this module keeps the
// engine stack (Quereus, Optimystic, libp2p) off that path: the daemon start and `vt run` load it
// on demand. Loading it eagerly cost every call ~1.7 s and ~5,800 modules before any work.
const LAZY_LOCAL_COMMANDS: ReadonlyMap<string, LocalCommand> = new Map<string, LocalCommand>([
  ['start', async (role, args, io) => {
    const { LOCAL_COMMANDS } = await import('../daemon/start-command.js')
    const start = LOCAL_COMMANDS.get('start')
    if (start === undefined) throw new Error('daemon start handler missing')
    return start(role, args, io)
  }]
])

export interface CliIo {
  out(text: string): void
  err(text: string): void
}

export const USAGE = [
  'usage: vt <role> <verb> [--flag value ...]',
  '',
  'roles:',
  '  officer     the authority officer daemon (founds the network, runs the election)',
  '  keyholder   a keyholder daemon (accepts its invitation, runs the DKG, releases its share)',
  '  voter       a voter daemon (joins, registers, casts and sends a vote)',
  '',
  'forms:',
  '  vt <role> start --state <dir> --relay <relay.env>',
  '  vt run election --relay <relay.env> --state <dir> --party <id>',
  '  vt run workflows --relay <relay.env> --state <dir> --party <id>   every app workflow',
  '  vt profile report <state>   the code-level profile of a `vt run ... --profile` state dir',
  '  vt tsa serve --state <dir> [--port 7318] [--host H] [--advertise H] [--upstream URL]   development timestamp authority + voter proxy',
  '  vt help | vt --help | vt -h',
  '',
  'exit codes:',
  '  0  PASS',
  '  1  FAIL',
  '  2  usage',
  '  3  daemon unreachable',
  ''
].join('\n')

const HELP_WORDS: ReadonlySet<string> = new Set(['help', '--help', '-h'])

export async function runCli(argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const first = argv[0]
  if (first === undefined) {
    io.err(USAGE)
    return EXIT.USAGE
  }
  if (HELP_WORDS.has(first)) {
    io.out(USAGE)
    return EXIT.PASS
  }
  if (first === 'run' || first === 'selfcheck') {
    const { runVtCommand } = await import('../run/main.js')
    return runVtCommand(argv, io)
  }
  if (first === 'profile') {
    const { runProfileCommand } = await import('../run/profiler/command.js')
    return runProfileCommand(argv.slice(1), io)
  }
  if (first === 'tsa') {
    const { runTsaCommand } = await import('../tsa/command.js')
    return runTsaCommand(argv.slice(1), io)
  }
  if (isRole(first)) return runRoleCommand(argv, io, { env: process.env, local: LAZY_LOCAL_COMMANDS })
  io.err('vt: unknown command (see vt --help)\n')
  return EXIT.USAGE
}
