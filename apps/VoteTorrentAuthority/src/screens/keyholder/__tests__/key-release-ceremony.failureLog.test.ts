/**
 * key-release-ceremony.failureLog.test.ts — the app binding logs every release failure the shared ceremony
 * reports (run 2026-12-08: a release that had written the share said "couldn't release", and nothing was
 * logged). The re-check, the retry and their outcomes are the shared ceremony's (workflows
 * keyholder-drivers.spec.ts D6b); this file covers the app's half: the binding passes the screen's reporter
 * through, and the line key-release-failure-log.ts writes names the step and the error without any share material.
 */
import type { ReleaseKeyTask } from '@votetorrent/vote-core';

const mockShared = jest.fn();
jest.mock('@votetorrent/workflows/authority', () => ({
	releaseKeyholderShare: (...args: unknown[]) => mockShared(...args),
	keyReleaseErrorCopyKey: () => 'keyholderReleaseError',
}));
const mockTrace = jest.fn();
jest.mock('../../../utils/diagnosticTrace', () => ({ diagnosticTrace: (line: string) => mockTrace(line) }));
jest.mock('@react-native-async-storage/async-storage', () => ({}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { releaseKeyholderShare } = require('../key-release-ceremony');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { formatKeyReleaseFailure, logKeyReleaseFailure } = require('../key-release-failure-log');

const SHARE_HEX = 'ab'.repeat(32);
const task = { type: 'release-key', userId: 'kh-1', network: { name: 'Net' }, election: { election: { title: 'T' } } } as unknown as ReleaseKeyTask;

beforeEach(() => {
	mockShared.mockReset();
	mockTrace.mockReset();
});

describe('key release failure log', () => {
	it('the screen\'s reporter, handed to the ceremony, logs the failing step, the disposition and the error class', async () => {
		mockShared.mockImplementation(async (deps: { onFailure?: (r: unknown) => void }) => {
			deps.onFailure?.({
				step: 'release',
				error: Object.assign(new Error('Failed to get super-majority: 1/2 approvals (needed 2, 0 rejections)'), { name: 'PromiseShortfallError' }),
				disposition: 'retrying',
			});
			deps.onFailure?.({ step: 'release', error: Object.assign(new Error('timed out'), { code: 'timeout' }), disposition: 'recorded' });
			return { kind: 'released' };
		});
		const outcome = await releaseKeyholderShare({ getEngine: jest.fn(), vault: {} as never, storage: {} as never, onFailure: logKeyReleaseFailure }, task);
		expect(outcome).toEqual({ kind: 'released' });
		expect(mockTrace).toHaveBeenCalledTimes(2);
		expect(mockTrace.mock.calls[0]![0]).toBe(
			'[key-release] step=release outcome=retrying class=PromiseShortfallError msg=Failed to get super-majority: 1/2 approvals (needed 2, 0 rejections)',
		);
		expect(mockTrace.mock.calls[1]![0]).toBe('[key-release] step=release outcome=recorded class=Error code=timeout msg=timed out');
	});

	it('the binding passes the caller\'s reporter through, and the store still defaults to the app store', async () => {
		mockShared.mockResolvedValue({ kind: 'failed', code: 'unknown', authDenied: false });
		const own = jest.fn();
		await releaseKeyholderShare({ getEngine: jest.fn(), vault: {} as never, onFailure: own } as never, task);
		const deps = mockShared.mock.calls[0]![0] as { onFailure: unknown; storage: unknown };
		expect(deps.onFailure).toBe(own);
		expect(deps.storage).toBeDefined();
	});

	it('never writes share material, ids or raw tokens into the line', () => {
		const line = formatKeyReleaseFailure({
			step: 'release',
			error: Object.assign(new Error(`share ${SHARE_HEX} for "Alice" {"share":"${SHARE_HEX}"} failed`), { name: 'KeyReleaseError', code: 'write-failed' }),
			disposition: 'failed',
		});
		expect(line).toContain('step=release outcome=failed class=KeyReleaseError code=write-failed');
		expect(line).not.toContain(SHARE_HEX);
		expect(line).not.toContain('Alice');
		expect(formatKeyReleaseFailure({ step: 'Step With Spaces', error: undefined, disposition: '<x>' })).toBe(
			'[key-release] step=unknown outcome=unknown type=undefined',
		);
	});
});
