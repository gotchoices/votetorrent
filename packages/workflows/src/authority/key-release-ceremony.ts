/**
 * key-release-ceremony.ts: keyholder share release ceremony (D-17, D-20). Never throws once its required
 * dependencies are supplied; a call without vault or storage is refused with a TypeError before any
 * engine or vault call.
 *
 * Moved from the Authority app's `src/screens/keyholder/key-release-ceremony.ts` (phase 67 plan
 * 14); the app path is now a thin binding that supplies the app's key-value store. `vault` and
 * `storage` are REQUIRED parameters here (no default store).
 *
 * Four points:
 *  1. D-20 entry path: the ceremony is only reachable from a release-key task in the Tasks inbox,
 *     and those tasks exist only once the election timeline has entered `releasingKeys` (the
 *     release engine's pull-and-seed, run by `getKeysToRelease(true)`). Nothing here seeds,
 *     schedules or polls.
 *  2. D-17 effect: a successful run leaves one public, signed `KeyholderShareRelease` row under the
 *     KEYHOLDER's own identity key. The signer ALWAYS accompanies the completion call: a call with
 *     no signer is refused by the engine (`signer-required`), and this ceremony never uses the
 *     officer's device key.
 *  3. Prompt budget: a first release performs two auth-required vault reads (the share, then the
 *     signing key) inside ONE keyholder session (`withKeyholderSession`): one prompt on the seat
 *     vault (the app's `keyholder-seat-vault.ts`), two on a plain per-alias vault. A repeat on an
 *     already-released task performs zero; a device that does not hold the task's keyholder identity
 *     performs zero and writes nothing, because the identity lookup runs before the engine or the
 *     vault is touched.
 *  4. This module never reconstructs a key (D-16): it only publishes one share.
 *
 * The outcome carries a machine code, never an error message, so nothing here can leak an identifier
 * into a screen.
 *
 * False failures (run 2026-12-08, also 2026-11-30): both keyholders' first release reported "couldn't
 * release the share" after about 60 s, yet the Samsung's share had been written (its retry took 7 s and
 * no fingerprint: the engine's already-released path). `completeKeyRelease` is two cohort writes, the
 * share row and then the Task completion, and either can fail on a silent member. So:
 *  - a silent-member shortfall is retried ONCE inside the same keyholder session, and only on a vault that
 *    batches a session (the app's seat vault): the seat key is still unlocked, so the retry never asks for
 *    another fingerprint. A plain per-alias vault (a legacy seat) would prompt again, so it gets no retry.
 *    Both writes are idempotent: a recorded share comes back 'already-released', and the Task update only
 *    sets IsCompleted;
 *  - before reporting a failure the ceremony re-reads the key release status: if this keyholder's share
 *    is recorded, the release DID happen and the outcome is 'released';
 *  - every failure is reported to `deps.onFailure` with the failing step and the error object, so the
 *    caller can log its class and a scrubbed message (the app binding does). The ceremony itself logs
 *    nothing, and never puts share material in a report: errors from the vault and engine carry ids and
 *    codes only (the D7 secrecy test).
 */

import type { IKeyReleaseEngine, IKeysTasksEngine, ReleaseKeyTask } from '@votetorrent/vote-core'
import type { IKeyVault } from '@votetorrent/vote-engine/rn'
import type { KeyVaultStorage } from '../platform/storage.js'
import { createKeyholderSigner, getKeyholderIdentity } from './keyholder-identity.js'
import { withKeyholderSession } from './keyholder-session.js'
import type { KeyholderSessionVault } from './keyholder-session.js'
import { requireKeyholderDeps } from './keyholder-deps.js'
import { withBackgroundWork } from '../common/background-work.js'
import { isSilentMemberShortfall, retryOnceAfterSilentMember } from '../common/silent-member-retry.js'

/** Where a release attempt failed: the identity lookup, resolving the engine, or the release itself. */
export type KeyReleaseStep = 'identity' | 'engine' | 'release'

/**
 * One failure inside a release attempt.
 *  - 'retrying': a silent-member shortfall; the release runs once more in the same session.
 *  - 'recorded': the attempt failed, but the re-read found this keyholder's share recorded: reported as released.
 *  - 'failed': reported as failed.
 */
export interface KeyReleaseFailureReport {
  step: KeyReleaseStep
  /** The error as thrown (or a `{ code }` object for a refusal that threw nothing). Log it scrubbed, never render it. */
  error: unknown
  disposition: 'retrying' | 'recorded' | 'failed'
}

export interface KeyReleaseCeremonyDeps {
  getEngine: <T>(engineName: string) => Promise<T>
  vault: IKeyVault
  /** REQUIRED: the public identity store. The shared code has no default (the app binding supplies its own). */
  storage: KeyVaultStorage
  /** Told about every failure (see KeyReleaseFailureReport). Optional; a throwing callback is ignored. */
  onFailure?: (report: KeyReleaseFailureReport) => void
}

export type KeyReleaseCeremonyOutcome = { kind: 'released' } | { kind: 'failed'; code: string; authDenied: boolean }

function codeOf(err: unknown): string {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : 'unknown'
}

function failed(code: string): KeyReleaseCeremonyOutcome {
  return { kind: 'failed', code, authDenied: code === 'auth-denied' }
}

export async function releaseKeyholderShare(deps: KeyReleaseCeremonyDeps, task: ReleaseKeyTask): Promise<KeyReleaseCeremonyOutcome> {
  requireKeyholderDeps(deps, 'key-release-ceremony')
  // The release keeps running if the keyholder leaves the app. The app's commit-share hold
  // (holdWhileUnshared) then keeps the phone up until another member holds the released share.
  return withBackgroundWork('key-release', () => releaseKeyholderShareOnce(deps, task))
}

function report(deps: KeyReleaseCeremonyDeps, failure: KeyReleaseFailureReport): void {
  try {
    deps.onFailure?.(failure)
  } catch {
    // a reporter must never change the outcome
  }
}

/**
 * True when the key release status shows this keyholder's share recorded (an accepted release). Read-only;
 * any failure to read counts as "not recorded", so the outcome stays the failure it was.
 */
async function shareRecorded(deps: KeyReleaseCeremonyDeps, task: ReleaseKeyTask): Promise<boolean> {
  try {
    const engine = await deps.getEngine<IKeyReleaseEngine>('keyRelease')
    const revision = typeof task.election.current?.revision === 'number' ? task.election.current.revision : undefined
    const status = await engine.getKeyReleaseStatus(task.election.election.id, task.userId, revision)
    return status.self?.hasReleased === true || status.releasedUserIds.includes(task.userId)
  } catch {
    return false
  }
}

async function releaseKeyholderShareOnce(deps: KeyReleaseCeremonyDeps, task: ReleaseKeyTask): Promise<KeyReleaseCeremonyOutcome> {
  let step: KeyReleaseStep = 'identity'
  try {
    const identity = await getKeyholderIdentity(task.userId, deps.storage)
    if (identity === undefined) {
      report(deps, { step, error: { code: 'identity-not-found' }, disposition: 'failed' })
      return failed('identity-not-found')
    }
    step = 'engine'
    const engine = await deps.getEngine<IKeysTasksEngine>('keysTasksEngine')
    const signer = createKeyholderSigner({ vault: deps.vault }, identity)
    step = 'release'
    // Only a session vault keeps the seat unlocked across the retry (no second prompt).
    const batchesSession = typeof (deps.vault as Partial<KeyholderSessionVault>).withKeyholderSession === 'function'
    await withKeyholderSession(deps.vault, identity.userId, () =>
      retryOnceAfterSilentMember(() => engine.completeKeyRelease(task, signer), {
        isRetriable: (err) => {
          // Same classifier as every other silent-member retry; reported so the log shows the first failure too.
          const retriable = batchesSession && isSilentMemberShortfall(err)
          if (retriable) report(deps, { step: 'release', error: err, disposition: 'retrying' })
          return retriable
        },
      })
    )
    return { kind: 'released' }
  } catch (err) {
    const code = codeOf(err)
    // A declined prompt wrote nothing; any other release failure may have come after the share was written.
    if (step === 'release' && code !== 'auth-denied' && (await shareRecorded(deps, task))) {
      report(deps, { step, error: err, disposition: 'recorded' })
      return { kind: 'released' }
    }
    report(deps, { step, error: err, disposition: 'failed' })
    return failed(code)
  }
}

/** Catalog key for a failed outcome: biometric denial gets the generic verify copy, everything else the release copy. */
export function keyReleaseErrorCopyKey(outcome: Extract<KeyReleaseCeremonyOutcome, { kind: 'failed' }>): 'deviceSigningErrorGeneric' | 'keyholderReleaseError' {
  return outcome.authDenied ? 'deviceSigningErrorGeneric' : 'keyholderReleaseError'
}
