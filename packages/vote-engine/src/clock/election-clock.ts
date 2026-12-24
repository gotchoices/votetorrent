/**
 * The election clock: the time every election-window decision reads (voting open and close, key
 * release, certification, record expiry, the `now` a signed write carries into its CHECKs).
 *
 * It is wall time plus an offset. The offset is zero unless a TEST daemon was started with its
 * virtual election clock enabled (`vt <role> start --virtual-election-clock`, refused on the
 * production party), and then it only moves FORWARD, through {@link advanceElectionClockTo}. Jumping
 * it is the same as having waited that long, so a test election need not sit through its windows in
 * real time; the CoSys runner does the same with one `now` shared by every party.
 *
 * NETWORK TIME STAYS REAL. Transaction expiry, relay renewals, pool-envelope freshness and the Tid
 * allocator read `Date.now()` and must keep doing so: the database layer expires and validates its
 * own transactions against the receiver's wall clock, and a skewed one fails as "Transaction expired".
 * Never replace `Date.now` globally to fake election time.
 *
 * The state lives on `globalThis` under a registry symbol, so every copy of this module in one process
 * (the package's several entry points) reads one clock.
 */

interface ElectionClockState {
  enabled: boolean
  offsetMs: number
}

const KEY = Symbol.for('votetorrent/election-clock')

function state (): ElectionClockState {
  const g = globalThis as unknown as Record<symbol, ElectionClockState | undefined>
  let s = g[KEY]
  if (s === undefined) {
    s = { enabled: false, offsetMs: 0 }
    g[KEY] = s
  }
  return s
}

/** Election time, in epoch milliseconds: `Date.now()` unless a test daemon advanced its clock. */
export function electionNow (): number {
  return Date.now() + state().offsetMs
}

/** An `{ now() }` view of the election clock, for code that takes a clock object. */
export const electionClock: { readonly now: () => number } = Object.freeze({ now: electionNow })

/** Whether this process may advance its election clock (a test daemon's start flag turned it on). */
export function isVirtualElectionClockEnabled (): boolean {
  return state().enabled
}

/**
 * Allows {@link advanceElectionClockTo} in this process. Only a test daemon calls this, at start,
 * after its posture checks refused the production party. There is no way to turn it off again: a
 * process that may jump its clock stays one for its whole life.
 */
export function enableVirtualElectionClock (): void {
  state().enabled = true
}

export class ElectionClockError extends Error {
  constructor (readonly code: 'clock-disabled' | 'clock-backwards' | 'clock-shape') {
    super(code)
    this.name = 'ElectionClockError'
  }
}

/**
 * Moves election time forward to `targetMs` (epoch ms) and returns the reading after the move. A
 * target at or before the current election time leaves the clock where it is (forward only, so two
 * callers racing to the same instant both succeed); refused unless the virtual clock is enabled.
 */
export function advanceElectionClockTo (targetMs: number): { nowMs: number, offsetMs: number, movedMs: number } {
  const s = state()
  if (!s.enabled) throw new ElectionClockError('clock-disabled')
  if (!Number.isSafeInteger(targetMs) || targetMs <= 0) throw new ElectionClockError('clock-shape')
  const before = electionNow()
  const movedMs = Math.max(0, targetMs - before)
  s.offsetMs += movedMs
  return { nowMs: electionNow(), offsetMs: s.offsetMs, movedMs }
}

/** The current offset from wall time, in ms (zero unless advanced). */
export function electionClockOffsetMs (): number {
  return state().offsetMs
}

/** Test-only: put the process back on wall time with the clock disabled. */
export function resetElectionClockForTests (): void {
  const s = state()
  s.enabled = false
  s.offsetMs = 0
}
