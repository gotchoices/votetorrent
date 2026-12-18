/**
 * registration-update.ts — "Update registration": a voter changes the details of a registrant that
 * already exists, keeping its id and its device association.
 *
 * An update travels as an ordinary RegistrationRequest (a fresh request id, so staging never collides
 * with the original request) whose payload is a `RegisterInit` carrying `update` (vote-core
 * `RegistrationUpdateClaim`). The officer reviews and approves it through the same task and approval
 * screens as a new registration; approval then rewrites the Registrant row's detail commitments under
 * 'vrg' and inserts the new detail rows (RegistrationEngine.prepareUpdateRegistrant). No second
 * registrant is ever created and the Association rows are not touched.
 *
 * The authorization rule lives here, in `checkRegistrationUpdate`, and runs before the officer spends any
 * signature:
 *  1. the target registrant exists, belongs to the request's authority, is active and unexpired;
 *  2. `update.deviceKey` holds a current Association for that registrant;
 *  3. `update.deviceSignature` is that device key's signature over `registrationUpdateProofDigest`, which
 *     binds the request id, the request's requester key and the whole payload except the signature;
 *  4. compare-and-swap: `update.base` equals the registrant's current detail commitments, so of two
 *     updates made from the same details only the first approved applies, and an older update never
 *     overwrites a newer one ('stale-base').
 * The request's own requester-key signature (DG-1, checked by the schema at intake) covers the payload,
 * device signature included. The device key is the hardware-backed, biometric-gated voting key, so only
 * the phone that votes for the registrant can change its details; the requester (identity) key is not
 * required to match the original registration's, so a phone that took over through re-association can
 * still update.
 *
 * Browser- and Hermes-safe: `@noble/hashes` only, no Node globals. Messages carry codes only.
 */
import { sha256 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import type { Database } from '@quereus/quereus'
import { RegistrationUpdateRefusedError } from '@votetorrent/vote-core'
import type { RegisterInit, RegistrationUpdateClaim } from '@votetorrent/vote-core'
import { bytesToBase64url } from '../utils.js'
import { reZuluDatetime } from '../signing/ceremony-helpers.js'
import { getOnce } from '../database/one-shot.js'

/** Domain tag of the update proof digest; a new proof format takes a new version. */
export const REGISTRATION_UPDATE_PROOF_DOMAIN = 'votetorrent/registration-update/v1'

/** True when `payload` is an update request (carries an `update` claim object). */
export function isRegistrationUpdate (payload: Pick<RegisterInit, 'update'> | undefined | null): payload is RegisterInit & { update: RegistrationUpdateClaim } {
  const update = payload?.update
  return update !== undefined && update !== null && typeof update === 'object'
}

/**
 * The payload exactly as the device signed it: `update.deviceSignature` left out, every other key in its
 * original order. JSON round trips keep key order, so the voter (before signing) and the officer (after
 * opening the sealed payload) serialize the same text.
 */
function unsignedPayloadJson (payload: RegisterInit): string {
  if (!isRegistrationUpdate(payload)) {
    throw new TypeError('registrationUpdateProofDigest: the payload carries no update claim')
  }
  const { deviceSignature: _signature, ...claim } = payload.update
  return JSON.stringify({ ...payload, update: claim })
}

/**
 * The digest the phone's device key signs for an update request (and the officer verifies):
 * sha256(domain, request id, requester key, the payload without its device signature).
 */
export function registrationUpdateProofDigest (args: { requestId: string; requesterKey: string; payload: RegisterInit }): Uint8Array {
  const { requestId, requesterKey, payload } = args
  if (typeof requestId !== 'string' || requestId.length === 0 || typeof requesterKey !== 'string' || requesterKey.length === 0) {
    throw new TypeError('registrationUpdateProofDigest: requestId and requesterKey must be non-empty strings')
  }
  return sha256(utf8ToBytes(`${REGISTRATION_UPDATE_PROOF_DOMAIN}\n${requestId}\n${requesterKey}\n${unsignedPayloadJson(payload)}`))
}

/**
 * Verifies `payload.update.deviceSignature` against `payload.update.deviceKey` with the schema's own
 * `SignatureValid` / `SignatureValidP256` UDFs (the verifiers the staging CHECKs use). Never throws.
 */
export async function verifyRegistrationUpdateProof (
  db: Database,
  args: { requestId: string; requesterKey: string; payload: RegisterInit }
): Promise<boolean> {
  try {
    if (!isRegistrationUpdate(args.payload)) return false
    const { deviceKey, deviceSignature } = args.payload.update
    if (typeof deviceKey !== 'string' || deviceKey.length === 0 || typeof deviceSignature !== 'string' || deviceSignature.length === 0) {
      return false
    }
    const proofDigest = bytesToBase64url(registrationUpdateProofDigest(args))
    const row = await getOnce(db, 'select (SignatureValid(:proofDigest, :proofSignature, :proofKey) or SignatureValidP256(:proofDigest, :proofSignature, :proofKey)) as ok', { proofDigest, proofSignature: deviceSignature, proofKey: deviceKey })
    return row !== undefined && (row.ok === true || row.ok === 1)
  } catch {
    return false
  }
}

/** The registrant row an update applies to, as approval re-signs it. */
export interface RegistrationUpdateTarget {
  registrantId: string
  authorityId: string
  privateCid: string
  publicCid: string | null
  selectiveCid: string | null
  status: string
  /** ISO-8601 with `Z`. */
  expiration: string
}

/** The registrant's current row, or undefined. */
export async function readRegistrationUpdateTarget (db: Database, registrantId: string): Promise<RegistrationUpdateTarget | undefined> {
  const row = await getOnce(db, 'select Id, AuthorityId, PrivateCid, PublicCid, SelectiveCid, Status, Expiration from Registrant where Id = :registrantId', { registrantId })
  if (!row) return undefined
  return {
    registrantId: String(row.Id),
    authorityId: String(row.AuthorityId),
    privateCid: String(row.PrivateCid),
    publicCid: row.PublicCid == null ? null : String(row.PublicCid),
    selectiveCid: row.SelectiveCid == null ? null : String(row.SelectiveCid),
    status: String(row.Status),
    expiration: reZuluDatetime(String(row.Expiration))
  }
}

function sameCid (base: string | undefined, current: string | null): boolean {
  return (base ?? null) === current
}

/**
 * The authorization rule (this file's header). Resolves the target row on success; throws
 * `RegistrationUpdateRefusedError` with the first failing code otherwise. `nowMs` is the clock the
 * expirations are measured against.
 */
export async function checkRegistrationUpdate (
  db: Database,
  args: { requestId: string; authorityId: string; requesterKey: string; payload: RegisterInit; nowMs: number }
): Promise<RegistrationUpdateTarget> {
  const { requestId, authorityId, requesterKey, payload, nowMs } = args
  if (!isRegistrationUpdate(payload)) {
    throw new RegistrationUpdateRefusedError('target-mismatch', requestId)
  }
  const claim = payload.update
  if (typeof claim.registrantId !== 'string' || claim.registrantId.length === 0 || claim.registrantId !== payload.registrant?.id) {
    throw new RegistrationUpdateRefusedError('target-mismatch', requestId)
  }
  const target = await readRegistrationUpdateTarget(db, claim.registrantId)
  if (target === undefined) {
    throw new RegistrationUpdateRefusedError('target-not-found', requestId)
  }
  if (target.authorityId !== authorityId) {
    throw new RegistrationUpdateRefusedError('target-wrong-authority', requestId)
  }
  const registrantExpiresMs = Date.parse(target.expiration)
  if (target.status !== 'a' || !Number.isFinite(registrantExpiresMs) || registrantExpiresMs <= nowMs) {
    throw new RegistrationUpdateRefusedError('target-not-active', requestId)
  }

  // 2. The named device key holds a current association for this registrant.
  if (typeof claim.deviceKey !== 'string' || claim.deviceKey.length === 0) {
    throw new RegistrationUpdateRefusedError('device-not-associated', requestId)
  }
  const association = await getOnce(db, 'select Expiration from Association where RegistrantId = :registrantId and DeviceKey = :deviceKey', { registrantId: claim.registrantId, deviceKey: claim.deviceKey })
  const associationExpiresMs = association ? Date.parse(reZuluDatetime(String(association.Expiration))) : Number.NaN
  if (!association || !Number.isFinite(associationExpiresMs) || associationExpiresMs <= nowMs) {
    throw new RegistrationUpdateRefusedError('device-not-associated', requestId)
  }

  // 3. That device key signed this request's update.
  if (!(await verifyRegistrationUpdateProof(db, { requestId, requesterKey, payload }))) {
    throw new RegistrationUpdateRefusedError('device-proof-invalid', requestId)
  }

  // 4. Compare-and-swap on the detail commitments the update was made from.
  const base = claim.base
  if (
    base === null || typeof base !== 'object' ||
    base.privateCid !== target.privateCid ||
    !sameCid(base.publicCid, target.publicCid) ||
    !sameCid(base.selectiveCid, target.selectiveCid)
  ) {
    throw new RegistrationUpdateRefusedError('stale-base', requestId)
  }
  return target
}
