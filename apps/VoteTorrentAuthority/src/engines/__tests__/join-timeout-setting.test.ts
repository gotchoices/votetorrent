/**
 * The officer's per-network join timeout (Network details): stored per network hash, the default
 * clears the entry, and an unknown stored value reads as the default.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
	DEFAULT_JOIN_TIMEOUT_MS,
	JOIN_TIMEOUT_CHOICES_MS,
	effectiveJoinTimeoutMs,
	readJoinTimeoutMs,
	saveJoinTimeoutMs,
} from '../join-timeout-setting';

beforeEach(async () => {
	await AsyncStorage.clear();
});

describe('join-timeout-setting', () => {
	it('unset reads as undefined and shows the default', async () => {
		expect(await readJoinTimeoutMs('net-a')).toBeUndefined();
		expect(effectiveJoinTimeoutMs(undefined)).toBe(DEFAULT_JOIN_TIMEOUT_MS);
	});

	it('a pick is stored per network', async () => {
		await saveJoinTimeoutMs('net-a', 10 * 60_000);
		expect(await readJoinTimeoutMs('net-a')).toBe(10 * 60_000);
		expect(await readJoinTimeoutMs('net-b')).toBeUndefined();
	});

	it('choosing the default clears the stored pick', async () => {
		await saveJoinTimeoutMs('net-a', 20 * 60_000);
		await saveJoinTimeoutMs('net-a', DEFAULT_JOIN_TIMEOUT_MS);
		expect(await readJoinTimeoutMs('net-a')).toBeUndefined();
		expect(await AsyncStorage.getItem('@votetorrent/joinTimeoutMs/net-a')).toBeNull();
	});

	it('a value that is not one of the choices is refused on save and ignored on read', async () => {
		await expect(saveJoinTimeoutMs('net-a', 123_456)).rejects.toThrow(RangeError);
		await AsyncStorage.setItem('@votetorrent/joinTimeoutMs/net-a', '123456');
		expect(await readJoinTimeoutMs('net-a')).toBeUndefined();
		await AsyncStorage.setItem('@votetorrent/joinTimeoutMs/net-a', 'garbage');
		expect(await readJoinTimeoutMs('net-a')).toBeUndefined();
	});

	it('every choice round-trips', async () => {
		for (const ms of JOIN_TIMEOUT_CHOICES_MS) {
			await saveJoinTimeoutMs('net-a', ms);
			expect(effectiveJoinTimeoutMs(await readJoinTimeoutMs('net-a'))).toBe(ms);
		}
	});
});
