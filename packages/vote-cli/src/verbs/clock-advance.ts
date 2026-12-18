// `clock-advance`: moves this TEST daemon's election clock forward (@votetorrent/vote-engine
// clock/election-clock.ts), so a test election need not wait out its windows in real time.
//
// Served by every role. Refused `clock-disabled` unless the daemon was started with
// `--virtual-election-clock` (a test-posture flag, refused on the production party at start), and
// `production-party` on a reserved party as defence in depth. `--to-ms <epoch ms>` jumps forward to
// that instant (a target already passed leaves the clock where it is); with no args it only reads the
// clock. Network time is not touched: only election windows move.
//
// A driver that runs several daemons advances EVERY one of them to the same instant before the next
// step, and only while no pool is forming or ceremony in flight (a timer already armed still waits
// real milliseconds).

import { advanceElectionClockTo, electionClockOffsetMs, electionNow, isVirtualElectionClockEnabled } from '@votetorrent/vote-engine/rn'
import type { VerbHandler } from '../ctl/protocol.js'
import type { VerbContext } from '../daemon/verb-context.js'
import { assertTestParty } from '../network/network-verb-support.js'

export class ClockVerbError extends Error {
  constructor (readonly code: 'clock-disabled' | 'clock-args') {
    super(code)
    this.name = 'ClockVerbError'
  }
}

const clockAdvance: VerbHandler<VerbContext> = async (ctx, args) => {
  const keys = Object.keys(args)
  if (keys.some((k) => k !== 'toMs')) throw new ClockVerbError('clock-args')
  assertTestParty(ctx.partyId)
  if (!isVirtualElectionClockEnabled()) throw new ClockVerbError('clock-disabled')
  if (args.toMs === undefined) return { nowMs: electionNow(), offsetMs: electionClockOffsetMs(), movedMs: 0 }
  const raw = args.toMs
  const toMs = typeof raw === 'number' ? raw : typeof raw === 'string' && /^[0-9]{1,16}$/.test(raw) ? Number(raw) : NaN
  if (!Number.isSafeInteger(toMs) || toMs <= 0) throw new ClockVerbError('clock-args')
  return advanceElectionClockTo(toMs)
}

export default clockAdvance
