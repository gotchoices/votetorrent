/**
 * secure-signing-offer.ts — whether to offer secure signing up front, on the first launch of a
 * fresh install (screens/users/SecureSigningOfferScreen.tsx).
 *
 * Without the offer, a fresh install met secure signing only mid-flow: tapping Create on Add
 * Network, joining a network or accepting a keyholder seat bounced the officer to Secure Signing
 * Setup and back. The offer asks once, before any of that.
 *
 * Shown only when BOTH hold:
 *   - this device has no signing key set up. "Set up" means the stored device user, the same
 *     record `device-signer.ts` checks before every signature (`NO_KEY_PROVISIONED`). A device
 *     that finished setup, or whose app data came back from a backup, has it and is never asked;
 *   - the officer has not already answered the offer (Not now, or leaving it with Back).
 *
 * Choosing Set up stores nothing here: finishing setup writes the device user, and that alone
 * keeps the offer away. An abandoned setup leaves the device unprovisioned, so the offer comes
 * back on the next launch, where Not now still dismisses it for good.
 *
 * Pure persistence and reads: no native call, no prompt, no signer. Never throws.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getDeviceUser } from './device-user';

/** AsyncStorage key holding the officer's answer to the offer. Local, non-secret. */
export const SECURE_SIGNING_OFFER_KEY = 'secureSigningOffer.v1';

/** How the offer was dismissed: the Not now button, or leaving it with Back or a gesture. */
export type SecureSigningOfferDismissal = 'not-now' | 'closed';

/**
 * True when the offer should be shown now. Any read failure answers false: a storage fault must
 * never put a screen in front of the app.
 */
export async function shouldOfferSecureSigning(): Promise<boolean> {
	try {
		if ((await AsyncStorage.getItem(SECURE_SIGNING_OFFER_KEY)) !== null) return false;
		return (await getDeviceUser()) === undefined;
	} catch {
		return false;
	}
}

/**
 * Record that the officer dismissed the offer, so it never shows again. A failed write is
 * swallowed: the worst case is the offer showing once more on the next launch.
 */
export async function recordSecureSigningOfferDismissed(how: SecureSigningOfferDismissal): Promise<void> {
	try {
		await AsyncStorage.setItem(SECURE_SIGNING_OFFER_KEY, JSON.stringify({ dismissed: how, at: Date.now() }));
	} catch {
		// See the doc comment: not worth surfacing.
	}
}
