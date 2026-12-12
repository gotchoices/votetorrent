/**
 * peer-signing-key.ts — schema version 5: this phone's own signing key for serving an authority. The
 * implementation is shared with the vt CLI (@votetorrent/workflows/authority peer-signing-key.ts);
 * the app's vault (key-vault.ts) wraps the key with a hardware key at rest, under a no-prompt policy.
 */
export {
	PEER_SIGNING_KEY_ALIAS,
	createPhonePeerSigner,
	ensurePeerSigningKey,
	readPeerSigningPublicKey,
} from '@votetorrent/workflows/authority';
