#!/usr/bin/env node
// The process entry for `vt run election` and `vt selfcheck` (exit 0/1/2). runVtCommand is the function
// the vt binary's dispatch hands `run ...` and `selfcheck` argv to; this file is also runnable on its own
// as `node dist/run/main.js ...`. argv is untrusted and is never echoed: a usage error prints its code
// alone plus the VOID RESULT line.

import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { EXIT, type ExitCode } from '../cli/exit-codes.js'
import type { CliIo } from '../cli/run-cli.js'
import { runElection } from './election.js'
import { COHORT63_LEGS, CONTINUITY_LEGS, STALLS_LEGS, STALLS_READ_LEGS, STALLS_WRITE_LEGS, TWO_DEVICE_LEGS, WORKFLOW_LEGS } from './workflow-legs.js'
import { RunUsageError, parseRunElectionArgs } from './options.js'
import { RESULTS_TOOL } from './results.js'
import { runSelfcheck } from './selfcheck.js'

export const RUN_USAGE = [
  'usage: vt run election --relay <relay.env> --state <dir> --party <id> [--lead-ms N] [--window-ms N] [--marks-file F] [--max-peers N] [--keyholders 1|2] [--voters N] [--colocate a,b] [--debug NS] [--import F] [--cpu-prof] [--instruments] [--profile] [--alarm-s N] [--pool-quiet-ms N] [--send-stagger-ms N] [--ping-interval-ms N --ping-timeout-ms N] [--relay-peers K --relay-port-base P]',
  '       vt run workflows <the same flags>   every app workflow on one network (2 keyholders, 3-8 voters)',
  '       vt run continuity <the same flags>  the workflows topology, only the legs the continuity flow needs',
  '       vt run stalls <the same flags>      the four phone stalls: join, not shared, restart read, relay bounce',
  '       vt run two-devices <the same flags> one voter votes, moves to a new device and votes again (6+ voters)',
  '       vt run cohort63 <the same flags>    sereus#63: control writes with an edge reader, then a full member, frozen',
  '       vt selfcheck',
  ''
].join('\n')

export async function runVtCommand (argv: readonly string[], io: CliIo): Promise<ExitCode> {
  const [first, second, ...rest] = argv
  if (first === 'selfcheck' && argv.length === 1) return runSelfcheck({ out: (t) => io.out(t + '\n') })
  if (first === 'run' && (second === 'election' || second === 'workflows' || second === 'continuity' || second === 'two-devices' || second === 'cohort63' || second === 'stalls' || second === 'stalls-read' || second === 'stalls-write')) {
    let opts
    try {
      opts = parseRunElectionArgs(rest, second === 'workflows' || second === 'continuity' ? 'workflows' : second === 'two-devices' ? 'two-devices' : 'election')
    } catch (e) {
      if (e instanceof RunUsageError) {
        io.err(`vt run: ${e.code}\n`)
        io.out('RESULT ' + JSON.stringify({ tool: RESULTS_TOOL, verdict: 'VOID', reason: 'usage', code: e.code }) + '\n')
        return EXIT.USAGE
      }
      throw e
    }
    return runElection(opts, { io, handleSignals: true, ...(second === 'workflows' ? { legs: WORKFLOW_LEGS } : second === 'continuity' ? { legs: CONTINUITY_LEGS } : second === 'two-devices' ? { legs: TWO_DEVICE_LEGS } : second === 'cohort63' ? { legs: COHORT63_LEGS } : second === 'stalls' ? { legs: STALLS_LEGS } : second === 'stalls-read' ? { legs: STALLS_READ_LEGS } : second === 'stalls-write' ? { legs: STALLS_WRITE_LEGS } : {}) })
  }
  io.err(RUN_USAGE)
  return EXIT.USAGE
}

function isProcessEntry (): boolean {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isProcessEntry()) {
  const io: CliIo = {
    out: (text) => {
      process.stdout.write(text)
    },
    err: (text) => {
      process.stderr.write(text)
    }
  }
  try {
    process.exitCode = await runVtCommand(process.argv.slice(2), io)
  } catch (err) {
    const name = err instanceof Error && err.name ? err.name : 'Error'
    process.stderr.write(`vt run: ${name}\n`)
    process.exitCode = EXIT.FAIL
  }
}
