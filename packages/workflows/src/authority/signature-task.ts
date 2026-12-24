/**
 * signature-task.ts: sign or reject an officer signature task, and find a ballot's task.
 *
 * Extracted by phase 67 plan 10 from `apps/VoteTorrentAuthority/src/screens/tasks/SignatureTaskScreen.tsx`
 * `sign()` (lines 105-140, `signTask`) and `reject()` (lines 150-173, `rejectTask`);
 * `findBallotSignatureTask` is the task lookup the lean rig and the CLI do by hand
 * (`the retired lean rig's main driver:806`, `the retired JSON-RPC vote-cli's authority workflow:427`).
 *
 * Secrecy contract: nothing here logs. The signer arrives as a callback factory invoked exactly once per
 * `signTask`; `rejectTask` has NO signer parameter at all, so a rejection can never produce an officer
 * signature (D-12). No key crosses in.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js'
import type { BallotSignatureTask, ISignatureTasksEngine, SignatureTask, SigningStatus } from '@votetorrent/vote-core'
import { createBatchedSigner } from '@votetorrent/vote-engine/rn'
import type { SignCallback } from '../platform/signer.js'

/**
 * Whether the accept path must pass the re-invocable signer along with the one pre-computed signature.
 *
 * 39-03 (DEBT-11, D-06): the signer is a plain in-memory closure over the already-unlocked device
 * private key, re-invocable with no additional user decision, so it doubles as the reusable per-digest
 * `sign` callback finalizeBallot uses to REAL-sign each promoted per-row Question/Option AdminSigning
 * digest. Only `ballot` signature tasks drive finalizeBallot (IN-02, 39-REVIEW).
 * 57-08 (Trigger B): `admin` tasks are the second consumer. A co-signer accepting a pending "Revise
 * Administration" task may complete the 'rad' threshold, and completeSignature's promotion attempt
 * (applyAdminProposal) mints two or three distinct digests, so it likewise needs the re-invocable closure
 * rather than the single pre-computed signature. `sign` stays absent for every OTHER signatureType.
 */
export function taskTakesReinvocableSigner(task: Pick<SignatureTask, 'signatureType'>): boolean {
  return task.signatureType === 'ballot' || task.signatureType === 'admin'
}

export interface SignTaskParams {
  tasksEngine: Pick<ISignatureTasksEngine, 'getSignatureDigest' | 'completeSignature' | 'getBallotConfirmationRowDigests'>
  task: SignatureTask
  /** Called exactly once, after the digest is read. */
  createSigner: () => Promise<SignCallback>
}

/**
 * SIGN-02 accept path (D-01/D-03/D-04): the engine-authoritative digest via getSignatureDigest (the
 * caller never recomputes it), the signer once, the digest signed, then completeSignature with the
 * resulting Signature and, for ballot/admin tasks, the re-invocable signer.
 *
 * Batched signing: for a ballot task whose engine lists the confirmation's per-row digests, the header
 * digest and every row digest are covered by ONE device signature over their Merkle root
 * (`createBatchedSigner`), so the whole confirmation is one prompt. A digest outside the batch falls
 * back to the base signer, so this never produces a wrong signature; an engine without the method
 * (older or mock) signs exactly as before.
 */
export async function signTask(params: SignTaskParams): Promise<void> {
  const { tasksEngine, task, createSigner } = params
  const digest = await tasksEngine.getSignatureDigest(task)
  const rowDigests = task.signatureType === 'ballot' ? ((await tasksEngine.getBallotConfirmationRowDigests?.(task)) ?? []) : []
  const base = await createSigner()
  const signer = rowDigests.length > 0 ? createBatchedSigner([digest, ...rowDigests], base) : base
  const signature = await signer(digest)
  await tasksEngine.completeSignature(task, {
    isAccepted: true,
    signature,
    sign: taskTakesReinvocableSigner(task) ? signer : undefined,
  })
}

export interface RejectTaskParams {
  tasksEngine: Pick<ISignatureTasksEngine, 'completeSignature'>
  task: SignatureTask
}

/**
 * SIGN-02 reject path (D-12, NO signing): the engine's `if (result.isAccepted)` branch skips signing, so
 * no OfficerSignature is inserted and the signing session is not advanced. Above threshold 1 this is a
 * RECORDED VOTE, not a veto (62-12 D-11): no second engine call.
 */
export async function rejectTask(params: RejectTaskParams): Promise<void> {
  await params.tasksEngine.completeSignature(params.task, {
    isAccepted: false,
    signature: { signature: '', signerKey: '', signerUserId: '' },
  })
}

/** The pending ballot task for `ballotId`, or `undefined` when none is requested. */
export function findBallotSignatureTask(
  tasks: readonly SignatureTask[],
  ballotId: string
): BallotSignatureTask | undefined {
  return tasks.find(
    (task): task is BallotSignatureTask =>
      task.signatureType === 'ballot' && (task as BallotSignatureTask).ballot?.proposed?.id === ballotId
  )
}

// ---------------------------------------------------------------------------------------------
// The officer task inbox. Moved from `apps/VoteTorrentAuthority/src/screens/tasks/
// renderable-signature-tasks.ts`, which re-exports these, so TasksScreen, useTaskCount and the vt
// CLI count and list the SAME population.
//
// Every approval waiting on the officer is listed (administration.md: approvals are administrators'
// signatures), registrations included: a 'registrant' task opens the registration approval screen
// (its D-07 checklist gate, payload, bridge provenance and prior rejections), never the generic
// SignatureTaskScreen. One whose request was decided or closed elsewhere (`requestOpen: false`) is
// hidden.
// D-11: a session the engine reports `unreachable` leaves the list and the count together, because
// `getRequestedSignatures(true)` never closes an unreachable session's remaining Task. A registrant
// task's status is its request's session (`getRegistrantSigningStatus`).

export interface RenderableSignatureTask {
  task: SignatureTask
  status: SigningStatus | null
}

/**
 * Never-throw status loader. `null` means "render the task with no progress note": a read failure, a
 * missing method (an older or mock engine) or a rejected read must never hide a task (fail-open, the
 * opposite of `unreachable`, which is an explicit engine signal). Logs nothing about the task.
 */
export async function loadTaskSigningStatus(
  engine: Pick<ISignatureTasksEngine, 'getTaskSigningStatus'> | undefined,
  task: SignatureTask
): Promise<SigningStatus | null> {
  try {
    if (!engine || typeof engine.getTaskSigningStatus !== 'function') return null
    return (await engine.getTaskSigningStatus(task)) ?? null
  } catch {
    return null
  }
}

/**
 * A registrant task's status: its request's vrg session (the officer's own task carries no nonce).
 * Never throws; `null` as for `loadTaskSigningStatus`.
 */
export async function loadRegistrantTaskSigningStatus(
  engine: Partial<Pick<ISignatureTasksEngine, 'getRegistrantSigningStatus'>> | undefined,
  task: SignatureTask
): Promise<SigningStatus | null> {
  try {
    const requestId = (task as { requestId?: unknown }).requestId
    if (!engine || typeof engine.getRegistrantSigningStatus !== 'function' || typeof requestId !== 'string') return null
    return (await engine.getRegistrantSigningStatus(requestId)) ?? null
  } catch {
    return null
  }
}

/** Drops explicitly `unreachable` tasks; a `null` status is kept. Input order kept. */
export function selectRenderableSignatureTasks(
  tasks: SignatureTask[],
  statuses: Array<SigningStatus | null>
): RenderableSignatureTask[] {
  const result: RenderableSignatureTask[] = []
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]!
    const status = statuses[i] ?? null
    if (status?.unreachable === true) continue
    // A registrant task the engine could not materialise (no request id) cannot be opened, and one
    // whose request was already decided or closed has nothing left to approve.
    if (task.signatureType === 'registrant') {
      const reg = task as { requestId?: unknown, requestOpen?: unknown }
      if (typeof reg.requestId !== 'string' || reg.requestOpen === false) continue
    }
    result.push({ task, status })
  }
  return result
}

/** Every task's status (a registrant task's from its request's session), then the renderable list. */
export async function loadRenderableSignatureTasks(
  engine: Pick<ISignatureTasksEngine, 'getTaskSigningStatus'> & Partial<Pick<ISignatureTasksEngine, 'getRegistrantSigningStatus'>>,
  tasks: SignatureTask[]
): Promise<RenderableSignatureTask[]> {
  const statuses = await Promise.all(
    tasks.map((task) => (task.signatureType === 'registrant' ? loadRegistrantTaskSigningStatus(engine, task) : loadTaskSigningStatus(engine, task)))
  )
  return selectRenderableSignatureTasks(tasks, statuses)
}

// ---------------------------------------------------------------------------------------------
// A stable task key. A SignatureTask has no id of its own, so a headless caller that lists tasks and
// later signs one needs a name that survives a re-read: the signature type plus the first 16 hex of
// sha256 over the task's canonical JSON with every `signers` list removed (a co-signature in between
// must not rename the task). Two tasks with identical content are the same decision.

export const SIGNATURE_TASK_KEY_RE = /^[a-z][a-z-]{0,31}-[0-9a-f]{16}$/

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (ArrayBuffer.isView(value)) return bytesToHex(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
  if (typeof value === 'bigint') return value.toString()
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      if (k === 'signers') continue
      const v = (value as Record<string, unknown>)[k]
      if (v === undefined || typeof v === 'function') continue
      out[k] = canonical(v)
    }
    return out
  }
  return value
}

export function signatureTaskKey(task: SignatureTask): string {
  const digest = sha256(utf8ToBytes(JSON.stringify(canonical(task))))
  return `${task.signatureType}-${bytesToHex(digest).slice(0, 16)}`
}

/** The task whose `signatureTaskKey` is `key`, or `undefined`. */
export function findSignatureTaskByKey(tasks: readonly SignatureTask[], key: string): SignatureTask | undefined {
  return tasks.find((task) => signatureTaskKey(task) === key)
}
