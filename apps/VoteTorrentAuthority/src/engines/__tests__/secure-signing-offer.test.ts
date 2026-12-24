/**
 * secure-signing-offer.test.ts — when the first-launch secure signing offer is shown.
 *
 * Runs against the jest AsyncStorage mock (jest.config.js maps the package to it) and the REAL
 * device-user module, so "a key is already set up" is the same stored record device-signer.ts
 * checks before every signature.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
	SECURE_SIGNING_OFFER_KEY,
	recordSecureSigningOfferDismissed,
	shouldOfferSecureSigning,
} from '../secure-signing-offer';
import { DEVICE_USER_KEY, getDeviceUser } from '../device-user';

beforeEach(async () => {
	jest.clearAllMocks();
	await AsyncStorage.clear();
});

// The jest AsyncStorage mock's methods are already jest.fn()s, so failures are one-shot overrides:
// a spyOn would hand back (and permanently change) the same mock.

describe('shouldOfferSecureSigning', () => {
	it('offers on a fresh install: no device user, never answered', async () => {
		expect(await shouldOfferSecureSigning()).toBe(true);
	});

	it('never offers once a signing key is set up on this device', async () => {
		// The shape persistProvisionedDeviceUser writes (device-user.ts).
		await AsyncStorage.setItem(
			DEVICE_USER_KEY,
			JSON.stringify({ user: { id: 'user-1', name: 'Officer', activeKeys: [{ key: '02' + 'ab'.repeat(32), type: 'p256', expiration: 1 }] } }),
		);
		expect(await getDeviceUser()).toBeDefined();
		expect(await shouldOfferSecureSigning()).toBe(false);
	});

	it('never offers again after Not now', async () => {
		await recordSecureSigningOfferDismissed('not-now');
		expect(await shouldOfferSecureSigning()).toBe(false);
		expect(JSON.parse((await AsyncStorage.getItem(SECURE_SIGNING_OFFER_KEY))!)).toMatchObject({ dismissed: 'not-now' });
	});

	it('never offers again after leaving it with Back', async () => {
		await recordSecureSigningOfferDismissed('closed');
		expect(await shouldOfferSecureSigning()).toBe(false);
	});

	it('a storage read failure never shows the offer', async () => {
		(AsyncStorage.getItem as jest.Mock).mockRejectedValueOnce(new Error('storage down'));
		expect(await shouldOfferSecureSigning()).toBe(false);
	});

	it('a failed dismissal write is swallowed', async () => {
		(AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(new Error('storage full'));
		await expect(recordSecureSigningOfferDismissed('not-now')).resolves.toBeUndefined();
	});
});
