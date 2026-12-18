/**
 * pick-bridge-files.test.ts — the multi-select bridge-file picker seam.
 *
 * Every case injects a fake `PickerModuleSubset` via `deps.picker` (never a real
 * `@react-native-documents/picker` require), plus fake readText / sizeOfLocalCopy /
 * deleteLocalCopy, in the style of pick-founding-bundle-file.test.ts.
 */

// A module, not a global script: keeps this file's helpers out of the other picker test's scope.
export {};

type PickedEntry = { uri: string; name: string | null; size: number | null; error: null };

function entry(i: number, size: number | null = 100, name: string | null = `00${i}-request.json`): PickedEntry {
	return { uri: `content://picked/${i}`, name, size, error: null };
}

function makeFakePicker(overrides?: { pick?: jest.Mock; keepLocalCopy?: jest.Mock }) {
	return {
		pick: overrides?.pick ?? jest.fn(async () => [entry(1)]),
		keepLocalCopy:
			overrides?.keepLocalCopy ??
			jest.fn(async ({ files }: { files: { uri: string; fileName: string }[] }) =>
				files.map((f) => ({
					status: 'success',
					sourceUri: f.uri,
					localUri: f.uri.replace('content://picked/', 'file://local/'),
				})),
			),
		types: { allFiles: '*/*' },
		errorCodes: {
			OPERATION_CANCELED: 'OPERATION_CANCELED',
			IN_PROGRESS: 'ASYNC_OP_IN_PROGRESS',
			UNABLE_TO_OPEN_FILE_TYPE: 'UNABLE_TO_OPEN_FILE_TYPE',
		},
		isErrorWithCode: (err: unknown): err is { code: string } =>
			typeof err === 'object' && err !== null && 'code' in err,
	};
}

describe('pickBridgeFiles — multi-select, never-throwing bridge picker seam', () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const {
		pickBridgeFiles,
		MAX_BRIDGE_FILE_BYTES,
		MAX_BRIDGE_FILES_PER_PICK,
	} = require('../pick-bridge-files');

	it('asks the picker for a multi-select import of any file type', async () => {
		const picker = makeFakePicker();
		await pickBridgeFiles({ picker, readText: async () => '{}', deleteLocalCopy: async () => true });
		expect(picker.pick).toHaveBeenCalledWith({ mode: 'import', type: ['*/*'], allowMultiSelection: true });
	});

	it('a cancel (OPERATION_CANCELED) resolves cancelled and reads nothing', async () => {
		const err = Object.assign(new Error('canceled'), { code: 'OPERATION_CANCELED' });
		const picker = makeFakePicker({ pick: jest.fn(async () => { throw err; }) });
		const readText = jest.fn(async () => 'x');

		const result = await pickBridgeFiles({ picker, readText });

		expect(result).toEqual({ kind: 'cancelled' });
		expect(readText).not.toHaveBeenCalled();
		expect(picker.keepLocalCopy).not.toHaveBeenCalled();
	});

	it('an empty pick result resolves cancelled', async () => {
		const picker = makeFakePicker({ pick: jest.fn(async () => []) });
		const result = await pickBridgeFiles({ picker, readText: jest.fn() });
		expect(result).toEqual({ kind: 'cancelled' });
		expect(picker.keepLocalCopy).not.toHaveBeenCalled();
	});

	it('any other pick rejection resolves unreadable/picker-error', async () => {
		const err = Object.assign(new Error('boom'), { code: 'UNABLE_TO_OPEN_FILE_TYPE' });
		const picker = makeFakePicker({ pick: jest.fn(async () => { throw err; }) });

		const result = await pickBridgeFiles({ picker });

		expect(result).toEqual({ kind: 'unreadable', reason: 'picker-error' });
	});

	it('a rejection that is not an error-with-code is also a picker-error', async () => {
		const picker = makeFakePicker({ pick: jest.fn(async () => { throw 'plain string'; }) });
		const result = await pickBridgeFiles({ picker });
		expect(result).toEqual({ kind: 'unreadable', reason: 'picker-error' });
	});

	it('more than MAX_BRIDGE_FILES_PER_PICK files resolves too-many without copying or reading any', async () => {
		const many = Array.from({ length: MAX_BRIDGE_FILES_PER_PICK + 1 }, (_, i) => entry(i));
		const picker = makeFakePicker({ pick: jest.fn(async () => many) });
		const readText = jest.fn(async () => '{}');
		const sizeOfLocalCopy = jest.fn(async () => 1);
		const deleteLocalCopy = jest.fn(async () => true);

		const result = await pickBridgeFiles({ picker, readText, sizeOfLocalCopy, deleteLocalCopy });

		expect(result).toEqual({ kind: 'too-many' });
		expect(picker.keepLocalCopy).not.toHaveBeenCalled();
		expect(readText).not.toHaveBeenCalled();
		expect(sizeOfLocalCopy).not.toHaveBeenCalled();
		expect(deleteLocalCopy).not.toHaveBeenCalled();
	});

	it('exactly MAX_BRIDGE_FILES_PER_PICK files is accepted', async () => {
		const many = Array.from({ length: MAX_BRIDGE_FILES_PER_PICK }, (_, i) => entry(i, 2));
		const picker = makeFakePicker({ pick: jest.fn(async () => many) });
		const result = await pickBridgeFiles({ picker, readText: async () => '{}', deleteLocalCopy: async () => true });
		expect(result.kind).toBe('picked');
		expect(result.files).toHaveLength(MAX_BRIDGE_FILES_PER_PICK);
	});

	it('a file whose picker-reported size exceeds the cap is counted tooLarge and never copied or read; the others are read', async () => {
		const picker = makeFakePicker({
			pick: jest.fn(async () => [entry(1, 100), entry(2, MAX_BRIDGE_FILE_BYTES + 1, 'big.json'), entry(3, 100)]),
		});
		const readText = jest.fn(async (uri: string) => `text-of-${uri}`);
		const deleteLocalCopy = jest.fn(async () => true);

		const result = await pickBridgeFiles({ picker, readText, deleteLocalCopy });

		expect(result).toEqual({
			kind: 'picked',
			files: [
				{ name: '001-request.json', text: 'text-of-file://local/1' },
				{ name: '003-request.json', text: 'text-of-file://local/3' },
			],
			tooLarge: 1,
			unreadable: 0,
		});
		expect(readText).not.toHaveBeenCalledWith('file://local/2');
		expect(picker.keepLocalCopy).not.toHaveBeenCalledWith(
			expect.objectContaining({ files: [expect.objectContaining({ uri: 'content://picked/2' })] }),
		);
		expect(picker.keepLocalCopy).toHaveBeenCalledTimes(2);
	});

	it('a null size falls back to sizeOfLocalCopy on the LOCAL uri, then reads', async () => {
		const picker = makeFakePicker({ pick: jest.fn(async () => [entry(1, null)]) });
		const sizeOfLocalCopy = jest.fn(async () => 2);
		const readText = jest.fn(async () => '{}');

		const result = await pickBridgeFiles({ picker, readText, sizeOfLocalCopy, deleteLocalCopy: async () => true });

		expect(sizeOfLocalCopy).toHaveBeenCalledWith('file://local/1');
		expect(result).toEqual({ kind: 'picked', files: [{ name: '001-request.json', text: '{}' }], tooLarge: 0, unreadable: 0 });
	});

	it('a null size whose local copy is over the cap is tooLarge, never read, and the copy is still deleted', async () => {
		const picker = makeFakePicker({ pick: jest.fn(async () => [entry(1, null)]) });
		const readText = jest.fn(async () => 'should-not-be-read');
		const deleteLocalCopy = jest.fn(async () => true);

		const result = await pickBridgeFiles({
			picker,
			readText,
			sizeOfLocalCopy: async () => MAX_BRIDGE_FILE_BYTES + 1,
			deleteLocalCopy,
		});

		expect(result).toEqual({ kind: 'picked', files: [], tooLarge: 1, unreadable: 0 });
		expect(readText).not.toHaveBeenCalled();
		expect(deleteLocalCopy).toHaveBeenCalledWith('file://local/1');
	});

	it('a reported size skips the local-copy measurement', async () => {
		const sizeOfLocalCopy = jest.fn(async () => 0);
		await pickBridgeFiles({
			picker: makeFakePicker(),
			readText: async () => '{}',
			sizeOfLocalCopy,
			deleteLocalCopy: async () => true,
		});
		expect(sizeOfLocalCopy).not.toHaveBeenCalled();
	});

	it('a failed copy (status error, empty result, or a throw) counts unreadable and is never read', async () => {
		const keepLocalCopy = jest
			.fn()
			.mockResolvedValueOnce([{ status: 'error', sourceUri: 'content://picked/1', copyError: 'nope' }])
			.mockResolvedValueOnce([])
			.mockRejectedValueOnce(new Error('copy threw'))
			.mockResolvedValueOnce([{ status: 'success', sourceUri: 'content://picked/4', localUri: 'file://local/4' }]);
		const picker = makeFakePicker({
			pick: jest.fn(async () => [entry(1), entry(2), entry(3), entry(4)]),
			keepLocalCopy,
		});
		const readText = jest.fn(async () => '{"ok":1}');
		const deleteLocalCopy = jest.fn(async () => true);

		const result = await pickBridgeFiles({ picker, readText, deleteLocalCopy });

		expect(result).toEqual({
			kind: 'picked',
			files: [{ name: '004-request.json', text: '{"ok":1}' }],
			tooLarge: 0,
			unreadable: 3,
		});
		expect(readText).toHaveBeenCalledTimes(1);
		expect(readText).toHaveBeenCalledWith('file://local/4');
	});

	it('a read failure or a size-measure failure counts unreadable, and the copy is deleted', async () => {
		const picker = makeFakePicker({ pick: jest.fn(async () => [entry(1), entry(2, null)]) });
		const readText = jest.fn(async () => {
			throw new Error('read failed');
		});
		const sizeOfLocalCopy = jest.fn(async () => {
			throw new Error('no blob');
		});
		const deleteLocalCopy = jest.fn(async () => true);

		const result = await pickBridgeFiles({ picker, readText, sizeOfLocalCopy, deleteLocalCopy });

		expect(result).toEqual({ kind: 'picked', files: [], tooLarge: 0, unreadable: 2 });
		expect(readText).toHaveBeenCalledTimes(1);
		expect(deleteLocalCopy).toHaveBeenCalledWith('file://local/1');
		expect(deleteLocalCopy).toHaveBeenCalledWith('file://local/2');
	});

	it('a decoded text over the cap is tooLarge even when the reported size was small', async () => {
		const picker = makeFakePicker({ pick: jest.fn(async () => [entry(1, 10)]) });
		const result = await pickBridgeFiles({
			picker,
			readText: async () => 'x'.repeat(MAX_BRIDGE_FILE_BYTES + 1),
			deleteLocalCopy: async () => true,
		});
		expect(result).toEqual({ kind: 'picked', files: [], tooLarge: 1, unreadable: 0 });
	});

	it('multi-file happy path: texts and names come back in pick order and every local copy is deleted', async () => {
		const picker = makeFakePicker({
			pick: jest.fn(async () => [entry(3, 50, '003-c.json'), entry(1, 50, '001-a.json'), entry(2, 50, null)]),
		});
		const readText = jest.fn(async (uri: string) => `{"from":"${uri}"}`);
		const deleteLocalCopy = jest.fn(async () => true);

		const result = await pickBridgeFiles({ picker, readText, deleteLocalCopy });

		expect(result).toEqual({
			kind: 'picked',
			files: [
				{ name: '003-c.json', text: '{"from":"file://local/3"}' },
				{ name: '001-a.json', text: '{"from":"file://local/1"}' },
				{ text: '{"from":"file://local/2"}' },
			],
			tooLarge: 0,
			unreadable: 0,
		});
		// a null name still gets a fallback file name for the copy, but no name in the result
		expect(picker.keepLocalCopy).toHaveBeenCalledWith({
			files: [{ uri: 'content://picked/2', fileName: 'bridge-file.json' }],
			destination: 'cachesDirectory',
		});
		expect(deleteLocalCopy.mock.calls.map((c) => (c as unknown[])[0])).toEqual(['file://local/3', 'file://local/1', 'file://local/2']);
	});

	it('a deleteLocalCopy failure is swallowed and does not change the result', async () => {
		const result = await pickBridgeFiles({
			picker: makeFakePicker(),
			readText: async () => '{}',
			deleteLocalCopy: async () => {
				throw new Error('delete failed');
			},
		});
		expect(result).toEqual({ kind: 'picked', files: [{ name: '001-request.json', text: '{}' }], tooLarge: 0, unreadable: 0 });
	});

	it('never logs a uri, a file name or any content', async () => {
		const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
			jest.spyOn(console, level).mockImplementation(() => undefined),
		);
		try {
			const SECRET_TEXT = '{"secret":"registrant-payload-xyz"}';
			const keepLocalCopy = jest
				.fn()
				.mockResolvedValueOnce([{ status: 'success', sourceUri: 'content://picked/1', localUri: 'file://local/secret-1' }])
				.mockResolvedValueOnce([{ status: 'error', sourceUri: 'content://picked/2', copyError: 'secret-copy-error' }])
				.mockResolvedValueOnce([{ status: 'success', sourceUri: 'content://picked/3', localUri: 'file://local/secret-3' }]);
			const picker = makeFakePicker({
				pick: jest.fn(async () => [
					entry(1, 10, 'secret-name-1.json'),
					entry(2, 10, 'secret-name-2.json'),
					entry(3, 10, 'secret-name-3.json'),
					entry(4, MAX_BRIDGE_FILE_BYTES + 1, 'secret-name-4.json'),
				]),
				keepLocalCopy,
			});
			const readText = jest
				.fn()
				.mockResolvedValueOnce(SECRET_TEXT)
				.mockRejectedValueOnce(new Error(`read failed for ${SECRET_TEXT}`));

			const result = await pickBridgeFiles({ picker, readText, deleteLocalCopy: async () => true });
			expect(result).toMatchObject({ kind: 'picked', tooLarge: 1, unreadable: 2 });

			const picker2 = makeFakePicker({
				pick: jest.fn(async () => {
					throw Object.assign(new Error('secret-name-err content://picked/9'), { code: 'X' });
				}),
			});
			await pickBridgeFiles({ picker: picker2 });

			const logged = spies
				.flatMap((s) => s.mock.calls)
				.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' '))
				.join('\n');
			// something WAS logged (fixed reason words), so the negative checks below are not vacuous
			expect(logged).toContain('[bridge-files]');
			expect(logged).not.toMatch(/content:\/\//);
			expect(logged).not.toMatch(/file:\/\//);
			expect(logged).not.toMatch(/secret/);
			expect(logged).not.toMatch(/registrant-payload/);
		} finally {
			spies.forEach((s) => s.mockRestore());
		}
	});
});
