/**
 * network-image-pick.ts — pick a network image from the phone's photos and turn it into an inline
 * `data:` URI, as an alternative to typing an image address (tester request, 2026-11-28).
 *
 * The URI is stored where an address would be: `Network.ImageRef`'s `url` (the `{url, cid}` JSON,
 * `storedImageRefJson`). Every member replicates that row and the founding bundle carries it; the
 * join code does not. So the picker downscales hard (NETWORK_IMAGE_MAX_SIDE_PX) and a result over
 * NETWORK_IMAGE_MAX_DATA_URI_CHARS is refused rather than stored. The bytes are inside the signed row
 * themselves, so no content id ("Make Permanent") is needed to make them tamper-evident.
 *
 * `react-native-image-picker` is required lazily (as `qr-image-decode.ts` does) so jest suites that
 * reach this module never touch the native module; tests inject `pick`.
 */

/** Longest side of the stored image, in pixels. A network avatar never renders larger. */
export const NETWORK_IMAGE_MAX_SIDE_PX = 256;
/** Upper bound on the stored `data:` URI. A 256 px JPEG at quality 0.7 is typically 10–30 KB. */
export const NETWORK_IMAGE_MAX_DATA_URI_CHARS = 64 * 1024;

const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export interface PickerAsset {
	base64?: string;
	type?: string;
}
export interface PickerResponse {
	didCancel?: boolean;
	errorCode?: string;
	assets?: PickerAsset[];
}

export type NetworkImagePick =
	| { kind: 'picked'; dataUri: string }
	| { kind: 'cancelled' }
	| { kind: 'too-large' }
	| { kind: 'failed' };

/** True for a value this module produced (or any inline image), as opposed to an address. */
export function isInlineImage(value: string | undefined): boolean {
	return typeof value === 'string' && value.startsWith('data:image/');
}

function defaultPick(): Promise<PickerResponse> {
	// eslint-disable-next-line @typescript-eslint/no-var-requires -- lazy, see the module comment.
	const { launchImageLibrary } = require('react-native-image-picker') as {
		launchImageLibrary: (options: Record<string, unknown>) => Promise<PickerResponse>;
	};
	return launchImageLibrary({
		mediaType: 'photo',
		selectionLimit: 1,
		includeBase64: true,
		includeExtra: false,
		maxWidth: NETWORK_IMAGE_MAX_SIDE_PX,
		maxHeight: NETWORK_IMAGE_MAX_SIDE_PX,
		quality: 0.7,
	});
}

/** Never throws. Logs one closed token on failure (never image bytes). */
export async function pickNetworkImage(pick: () => Promise<PickerResponse> = defaultPick): Promise<NetworkImagePick> {
	let response: PickerResponse;
	try {
		response = await pick();
	} catch (error) {
		console.warn('[network-image] pick failed:', error instanceof Error ? error.name : typeof error);
		return { kind: 'failed' };
	}
	if (response?.didCancel) return { kind: 'cancelled' };
	if (response?.errorCode) {
		console.warn('[network-image] pick failed:', response.errorCode);
		return { kind: 'failed' };
	}
	const asset = response?.assets?.[0];
	const type = asset?.type?.toLowerCase();
	const base64 = asset?.base64;
	if (!type || !ALLOWED_TYPES.has(type) || typeof base64 !== 'string' || base64.length === 0) {
		console.warn('[network-image] pick failed: unsupported');
		return { kind: 'failed' };
	}
	const dataUri = `data:${type};base64,${base64}`;
	if (dataUri.length > NETWORK_IMAGE_MAX_DATA_URI_CHARS) return { kind: 'too-large' };
	return { kind: 'picked', dataUri };
}
