/**
 * peer-signing-key: the phone's own key is created once, kept in the vault with no prompt, signs in
 * the format the schema's SignatureValid checks, and its signer is marked as this phone's.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { hexToBytes } from '@noble/curves/utils.js';
import { peerSignerOf } from '@votetorrent/vote-engine/rn';
import type { IKeyVault } from '@votetorrent/vote-engine/rn';
import { createPhonePeerSigner, ensurePeerSigningKey, readPeerSigningPublicKey, PEER_SIGNING_KEY_ALIAS } from '../peer-signing-key';

/** A Map-backed vault (the four-method contract); counts reads that would ask for a fingerprint. */
class MapVault {
	readonly store = new Map<string, { secret: Uint8Array; requireUserAuth: boolean }>();
	userAuthPrompts = 0;
	async putSecret(alias: string, secret: Uint8Array, policy: { requireUserAuth: boolean }): Promise<void> {
		if (this.store.has(alias)) throw new Error('alias-exists');
		this.store.set(alias, { secret: Uint8Array.from(secret), requireUserAuth: policy.requireUserAuth });
	}
	async getSecret(alias: string): Promise<Uint8Array | null> {
		const found = this.store.get(alias);
		if (found?.requireUserAuth) this.userAuthPrompts++;
		return found ? Uint8Array.from(found.secret) : null;
	}
	async hasSecret(alias: string): Promise<boolean> {
		return this.store.has(alias);
	}
	async deleteSecret(alias: string): Promise<boolean> {
		return this.store.delete(alias);
	}
}
const newVault = () => new MapVault() as unknown as IKeyVault & MapVault;

describe('peer-signing-key', () => {
	it('creates the key once, then returns the same public key, without asking for a fingerprint', async () => {
		const vault = newVault();
		expect(await readPeerSigningPublicKey(vault)).toBeUndefined();
		const first = await ensurePeerSigningKey(vault);
		expect(first).toMatch(/^0[23][0-9a-f]{64}$/);
		expect(await ensurePeerSigningKey(vault)).toBe(first);
		expect(await readPeerSigningPublicKey(vault)).toBe(first);
		expect(vault.userAuthPrompts).toBe(0);
		expect(vault.store.get(PEER_SIGNING_KEY_ALIAS)?.requireUserAuth).toBe(false);
		expect(PEER_SIGNING_KEY_ALIAS).toMatch(/^[A-Za-z0-9_.:-]{1,128}$/);
	});

	it('signs a digest that verifies against the recorded key, and marks the signer as this phone serving the authority', async () => {
		const vault = newVault();
		const sign = await createPhonePeerSigner(vault, 'auth-1', 'peer-1');
		const digest = new Uint8Array(32).fill(9);
		const sig = await sign(digest);
		expect(secp256k1.verify(hexToBytes(sig.signature), digest, hexToBytes(sig.signerKey))).toBe(true);
		expect(peerSignerOf(sign)).toEqual({ authorityId: 'auth-1', peerId: 'peer-1', signerKey: sig.signerKey });
	});
});
