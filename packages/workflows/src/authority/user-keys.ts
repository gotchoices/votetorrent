/**
 * user-keys.ts: an officer's own user record: add a key, revoke keys, revise the user, and replace the
 * signing key under the recovery key. Moved from `apps/VoteTorrentAuthority/src/screens/users/
 * AddKeyScreen.tsx`, `RevokeKeyScreen.tsx`, `ReviseUserScreen.tsx` and the engine-call order of
 * `ProvisionSigningKeyScreen.tsx`'s recovery (its native key calls stay in the app), so the screens and
 * the vt CLI sign the same digests in the same order.
 *
 * D-03: every signed byte string comes from the ENGINE (`getRevokeKeyDigest`, `getReviseDigest`,
 * addKey's own digest); nothing here builds a pre-image. A private key never crosses in: signers arrive
 * as callbacks.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { UserHistoryEvent, UserKeyType, type IUserEngine, type ImageRef, type ReviseUserHistory, type Signature, type UserKey } from '@votetorrent/vote-core'
import type { SignCallback } from '../platform/signer.js'

/** A device key's lifetime: ten years from now (AddKeyScreen, ProvisionSigningKeyScreen). */
export const USER_KEY_LIFETIME_MS = 10 * 365 * 24 * 60 * 60 * 1000

/** The UserKey record for `publicKeyHex` (compressed hex) of `type`, expiring ten years after `nowMs`. */
export function userKeyRecord(publicKeyHex: string, type: UserKeyType, nowMs: number): UserKey {
  return { key: publicKeyHex, type, expiration: nowMs + USER_KEY_LIFETIME_MS }
}

/**
 * AddKeyScreen's key: a fresh secp256k1 keypair from the CSPRNG whose private half is discarded here
 * (never logged, never passed on); only the compressed public key leaves (T-20-08, T-20-09).
 */
export function generateDiscardedMobileKey(nowMs: number): UserKey {
  const priv = secp256k1.utils.randomSecretKey()
  const pub = bytesToHex(secp256k1.getPublicKey(priv, true))
  priv.fill(0)
  return userKeyRecord(pub, UserKeyType.mobile, nowMs)
}

/** First key: no signer (the schema's `UserKey = null` short-circuit). Later keys: signed by a current key (UKEY-03). */
export async function addUserKey(params: { userEngine: Pick<IUserEngine, 'addKey'>, key: UserKey, sign?: SignCallback }): Promise<void> {
  await params.userEngine.addKey(params.key, params.sign)
}

/**
 * Revoke each key over its OWN engine digest (CR-05/UKEY-02, D-20: `Digest(UserId, PubKey)`), never one
 * combined signature reused across keys. Runs the revocations together, as the screen does.
 */
export async function revokeUserKeys(params: { userEngine: Pick<IUserEngine, 'getRevokeKeyDigest' | 'revokeKey'>, keys: readonly string[], sign: SignCallback }): Promise<void> {
  await Promise.all(
    params.keys.map(async (key) => {
      const digest = await params.userEngine.getRevokeKeyDigest(key)
      await params.userEngine.revokeKey(key, await params.sign(digest))
    })
  )
}

export interface ReviseUserParams {
  userEngine: Pick<IUserEngine, 'getReviseDigest' | 'revise'>
  name: string
  /** Carried forward: a missing imageRef would write a null ImageRef over the stored one. */
  imageRef: ImageRef | undefined
  /** Signs the engine's revise digest; or pass `signature`, already made over that digest (one prompt). */
  sign?: SignCallback
  signature?: Signature
  nowMs: number
}

/** The engine's revise digest for exactly the info that will be written. */
export async function reviseUserDigest(userEngine: Pick<IUserEngine, 'getReviseDigest'>, name: string, imageRef: ImageRef | undefined): Promise<Uint8Array> {
  return userEngine.getReviseDigest({ name, imageRef: imageRef as ImageRef })
}

/** Sign (or reuse a signature over) the engine's revise digest for the info, then append the revise event. */
export async function reviseUser(params: ReviseUserParams): Promise<void> {
  const info = { name: params.name, imageRef: params.imageRef as ImageRef }
  let signature = params.signature
  if (signature === undefined) {
    if (params.sign === undefined) throw new TypeError('reviseUser: a signer or a signature is required')
    signature = await params.sign(await params.userEngine.getReviseDigest(info))
  }
  const history: ReviseUserHistory = { event: UserHistoryEvent.revise, info, timestamp: params.nowMs, signature }
  await params.userEngine.revise(history)
}

export interface ReplaceSigningKeyParams {
  /** The user engine read BEFORE the replacement (its snapshot binds the old key). */
  before: Pick<IUserEngine, 'getRevokeKeyDigest' | 'revokeKey'>
  /** A FRESH user engine after the revoke (addKey binds `context.UserKey` from its own snapshot). */
  after: () => Promise<Pick<IUserEngine, 'addKey'>>
  /** The key being replaced, or undefined when none is left to revoke. */
  oldKey: string | undefined
  /** The replacement key's record (its private half is already held by the device). */
  newKey: UserKey
  /** Signs with the RECOVERY key, which stays registered throughout. */
  recoverySign: SignCallback
}

/**
 * ProvisionSigningKeyScreen's recovery order, after the device has regenerated its signing key: revoke
 * the old key FIRST under the recovery key's signature (never the user's last key while the recovery key
 * remains), then add the replacement through the signed subsequent-key path, authorized by the SAME
 * recovery key. The caller then re-binds its local identity and renews the officer intake key
 * (`renewOfficerIntakeKeyAfterKeyReplacement`).
 */
export async function replaceSigningKey(params: ReplaceSigningKeyParams): Promise<void> {
  if (params.oldKey !== undefined) {
    const digest = await params.before.getRevokeKeyDigest(params.oldKey)
    await params.before.revokeKey(params.oldKey, await params.recoverySign(digest))
  }
  const after = await params.after()
  await after.addKey(params.newKey, params.recoverySign)
}
