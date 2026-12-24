/**
 * join-timeout-setting.ts: the network's join timeout as this officer phone set it in Network
 * details. Join codes this phone mints carry it (`createVoterJoinCode`'s `joinTimeoutMs`), so every
 * device joining from such a code keeps trying that long before it gives up.
 *
 * Stored per network hash on this phone. `undefined` means the default (DEFAULT_JOIN_TIMEOUT_MS),
 * which leaves the field off the code so older apps can still read it. A stored value outside the
 * choices (an older build, a hand edit) reads as the default.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import { DEFAULT_JOIN_TIMEOUT_MS, JOIN_TIMEOUT_CHOICES_MS } from '@votetorrent/workflows/authority';

export { DEFAULT_JOIN_TIMEOUT_MS, JOIN_TIMEOUT_CHOICES_MS };

const KEY_PREFIX = '@votetorrent/joinTimeoutMs/';

function keyFor(networkHash: string): string {
	return KEY_PREFIX + networkHash;
}

/** The officer's pick for `networkHash`, or undefined for the default. Never throws. */
export async function readJoinTimeoutMs(networkHash: string): Promise<number | undefined> {
	try {
		const raw = await AsyncStorage.getItem(keyFor(networkHash));
		if (raw === null) return undefined;
		const ms = Number(raw);
		if (!JOIN_TIMEOUT_CHOICES_MS.includes(ms) || ms === DEFAULT_JOIN_TIMEOUT_MS) return undefined;
		return ms;
	} catch {
		return undefined;
	}
}

/** Saves the pick; the default (or undefined) clears it. Only the listed choices are stored. */
export async function saveJoinTimeoutMs(networkHash: string, ms: number | undefined): Promise<void> {
	if (ms === undefined || ms === DEFAULT_JOIN_TIMEOUT_MS) {
		await AsyncStorage.removeItem(keyFor(networkHash));
		return;
	}
	if (!JOIN_TIMEOUT_CHOICES_MS.includes(ms)) throw new RangeError('join timeout: not one of the choices');
	await AsyncStorage.setItem(keyFor(networkHash), String(ms));
}

/** The timeout a code minted now would carry, as shown to the officer (default filled in). */
export function effectiveJoinTimeoutMs(stored: number | undefined): number {
	return stored ?? DEFAULT_JOIN_TIMEOUT_MS;
}
