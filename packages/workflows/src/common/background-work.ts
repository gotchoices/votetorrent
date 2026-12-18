/**
 * background-work.ts — the seam a long workflow uses to keep running when the app leaves the screen.
 *
 * A workflow that runs long enough for the user to switch away (a network join, a registration and its
 * decision wait, a vote send, keyholder key generation, a share release until it has replicated, a
 * results publish) brackets itself with `withBackgroundWork(reason, run)`. On a phone each app installs
 * a port at startup that keeps the process and its JS timers alive (Android: a foreground service with
 * an ongoing notification; iOS: a short background task); see @votetorrent/attestation-native's
 * background-hold.ts. The CLI installs nothing, so every hold here is a no-op there.
 *
 * Pure: no platform import. A port that throws never breaks the workflow.
 */

/** Why the app is holding background work; each app maps it to its notification copy. */
export type BackgroundWorkReason =
  | 'network-join'
  | 'registration'
  | 'vote-send'
  | 'stay-connected'
  | 'serve-authority'
  | 'peer-sync'
  | 'registration-intake'
  | 'key-generation'
  | 'key-release'
  | 'results'
  | 'share-changes'

export interface BackgroundWorkPort {
  /** Starts holding for `reason`; the returned function releases that hold. */
  hold (reason: BackgroundWorkReason): () => void
}

let port: BackgroundWorkPort | undefined

/** Installs (or, with `undefined`, removes) the platform's background-work port. */
export function setBackgroundWorkPort (next: BackgroundWorkPort | undefined): void {
  port = next
}

/** Holds background work until the returned release is called (calling it twice releases once). Never throws. */
export function holdBackgroundWork (reason: BackgroundWorkReason): () => void {
  let release: (() => void) | undefined
  try {
    release = port?.hold(reason)
  } catch {
    release = undefined
  }
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      release?.()
    } catch {
      // a port failure never breaks the workflow
    }
  }
}

/** Runs `run` while holding background work for `reason`; the hold is released however `run` ends. */
export async function withBackgroundWork<T> (reason: BackgroundWorkReason, run: () => Promise<T>): Promise<T> {
  const release = holdBackgroundWork(reason)
  try {
    return await run()
  } finally {
    release()
  }
}

/**
 * The commit-durability view `holdWhileUnshared` reads: vote-engine's CommitDurabilityTracker, which
 * counts this phone's commits that no other member holds yet.
 */
export interface UnsharedCommitSource {
  readonly unsharedCount: number
  /** Of those, how many nothing will ever report reaching anyone (they would hold forever). */
  readonly unfollowedCount: number
  /**
   * Of those, how many are followed AND owed to another member. Leaves out commits on a cohort of
   * this phone alone (a founder before anyone joins, the debug Voter's seeded network), which no
   * member is waiting for. When present it is what the hold waits on; a source without it falls
   * back to `unsharedCount - unfollowedCount`.
   */
  readonly awaitedCount?: number
  subscribe (listener: () => void): () => void
}

/** Thirty minutes: past this with nothing changing, the network is unreachable and the hold only drains the battery. */
export const UNSHARED_HOLD_MAX_MS = 30 * 60 * 1000

/**
 * Holds background work while this phone has commits no other member holds yet (a released key share, a
 * registration decision, a vote), so a phone locked right after a write stays up until the write has
 * reached another member. Commits nothing will ever report are not waited for, nor are commits no other
 * member is owed (`awaitedCount`: a cohort of this phone alone). A hold with no change for `maxHoldMs` is
 * let go, and taken again on the next change. Returns a stop function.
 */
export function holdWhileUnshared (
  source: UnsharedCommitSource,
  options: { reason?: BackgroundWorkReason, maxHoldMs?: number } = {}
): () => void {
  const reason = options.reason ?? 'share-changes'
  const maxHoldMs = options.maxHoldMs ?? UNSHARED_HOLD_MAX_MS
  let release: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let lastWaiting = 0
  let stopped = false
  /** True after a hold was let go for lasting `maxHoldMs`; only a change takes it again. */
  let expired = false

  const letGo = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    release?.()
    release = undefined
  }

  const check = (): void => {
    if (stopped) return
    const waiting = typeof source.awaitedCount === 'number' && Number.isFinite(source.awaitedCount)
      ? Math.max(0, source.awaitedCount)
      : Math.max(0, source.unsharedCount - source.unfollowedCount)
    const changed = waiting !== lastWaiting
    lastWaiting = waiting
    if (waiting === 0) {
      expired = false
      letGo()
      return
    }
    if (changed) expired = false
    if (expired) return
    if (release === undefined || changed) {
      if (release === undefined) release = holdBackgroundWork(reason)
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        expired = true
        letGo()
      }, maxHoldMs)
    }
  }

  check()
  const unsubscribe = source.subscribe(check)
  return () => {
    stopped = true
    unsubscribe()
    letGo()
  }
}
