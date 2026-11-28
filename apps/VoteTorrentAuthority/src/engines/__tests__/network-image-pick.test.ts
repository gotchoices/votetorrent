import {
	NETWORK_IMAGE_MAX_DATA_URI_CHARS,
	isInlineImage,
	pickNetworkImage,
} from '../network-image-pick';

describe('pickNetworkImage', () => {
	let warn: jest.SpyInstance;
	beforeEach(() => {
		warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
	});
	afterEach(() => warn.mockRestore());

	it('turns a picked photo into a data: URI', async () => {
		const result = await pickNetworkImage(async () => ({ assets: [{ type: 'image/jpeg', base64: 'AAAA' }] }));
		expect(result).toEqual({ kind: 'picked', dataUri: 'data:image/jpeg;base64,AAAA' });
		expect(isInlineImage((result as { dataUri: string }).dataUri)).toBe(true);
	});

	it('reports a cancel, a picker error, an unsupported type and a missing payload without throwing', async () => {
		expect(await pickNetworkImage(async () => ({ didCancel: true }))).toEqual({ kind: 'cancelled' });
		expect(await pickNetworkImage(async () => ({ errorCode: 'permission' }))).toEqual({ kind: 'failed' });
		expect(await pickNetworkImage(async () => ({ assets: [{ type: 'image/gif', base64: 'AAAA' }] }))).toEqual({ kind: 'failed' });
		expect(await pickNetworkImage(async () => ({ assets: [{ type: 'image/png' }] }))).toEqual({ kind: 'failed' });
		expect(
			await pickNetworkImage(async () => {
				throw new Error('native gone');
			}),
		).toEqual({ kind: 'failed' });
	});

	it('refuses an image whose data: URI would exceed the cap', async () => {
		const base64 = 'A'.repeat(NETWORK_IMAGE_MAX_DATA_URI_CHARS);
		expect(await pickNetworkImage(async () => ({ assets: [{ type: 'image/png', base64 }] }))).toEqual({ kind: 'too-large' });
	});

	it('never logs image bytes', async () => {
		await pickNetworkImage(async () => ({ assets: [{ type: 'image/gif', base64: 'SECRETBYTES' }] }));
		expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRETBYTES');
	});

	it('an address is not an inline image', () => {
		expect(isInlineImage('https://example.org/a.png')).toBe(false);
		expect(isInlineImage(undefined)).toBe(false);
	});
});
