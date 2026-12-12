/**
 * peer-signing-key.ts — schema version 5: this node's own signing key for serving an authority,
 * shared by the Authority app and the vt CLI
 * (doc/design/automatic-device-approvals.md, decisions 2, 4 and 5).
 *
 * One secp256k1 key per phone, created when an officer first lets the phone serve. It needs no
 * fingerprint: the private key is kept in the app's key vault under a no-prompt policy, where it is
 * wrapped at rest by a hardware key (Android Keystore; iOS Keychain), exactly like the officer's
 * intake key. An officer records its public key in AuthorityPeerKey; it signs only the automatic
 * device-change route, and only while the phone stays listed. It never leaves this phone and is never
 * logged.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/curves/utils.js'
import type { Signature } from '@votetorrent/vote-core'
import type { IKeyVault } from '@votetorrent/vote-engine/rn'
import { createPeerSigner, type PeerSignCallback } from '@votetorrent/vote-engine/rn'

/** The vault alias of this phone's peer key (one per phone, every served authority). */
export const PEER_SIGNING_KEY_ALIAS = 'votetorrent.peer-signing-key.v1'
const PEER_SIGNING_KEY_POLICY = { requireUserAuth: false } as const

/** This phone's peer public key (compressed hex), creating the key on first use. */
export async function ensurePeerSigningKey(vault: IKeyVault): Promise<string> {
  let secret = await vault.getSecret(PEER_SIGNING_KEY_ALIAS)
  if (secret === null) {
    const fresh = secp256k1.utils.randomSecretKey()
    try {
      await vault.putSecret(PEER_SIGNING_KEY_ALIAS, fresh, PEER_SIGNING_KEY_POLICY)
    } catch {
      // Another call created it first: use the stored one.
    }
    fresh.fill(0)
    secret = await vault.getSecret(PEER_SIGNING_KEY_ALIAS)
    if (secret === null) throw new Error('peer-signing-key: the key could not be stored')
  }
  try {
    return bytesToHex(secp256k1.getPublicKey(secret, true))
  } finally {
    secret.fill(0)
  }
}

/** This phone's peer public key, or undefined when it has none yet. Never creates one. */
export async function readPeerSigningPublicKey(vault: IKeyVault): Promise<string | undefined> {
  const secret = await vault.getSecret(PEER_SIGNING_KEY_ALIAS)
  if (secret === null) return undefined
  try {
    return bytesToHex(secp256k1.getPublicKey(secret, true))
  } finally {
    secret.fill(0)
  }
}

/**
 * A peer signer for serving `authorityId` as `peerId`: signs each digest with this phone's key,
 * marked so the engine records a PeerSigning row (never an officer session).
 */
export async function createPhonePeerSigner(vault: IKeyVault, authorityId: string, peerId: string): Promise<PeerSignCallback> {
  const signerKey = await ensurePeerSigningKey(vault)
  return createPeerSigner({ authorityId, peerId, signerKey }, async (digest: Uint8Array): Promise<Signature> => {
    const secret = await vault.getSecret(PEER_SIGNING_KEY_ALIAS)
    if (secret === null) throw new Error('peer-signing-key: the key is missing')
    try {
      return { signature: bytesToHex(secp256k1.sign(digest, secret)), signerKey, signerUserId: '' }
    } finally {
      secret.fill(0)
    }
  })
}
