/**
 * timestamp-sweeper.test.ts: the Authority's wiring of vote-engine's block-timestamp sweeper: the
 * networks it sweeps are the joined ones that are open here, the default fetch is the global fetch bound
 * to globalThis, a tick logs a counts-only line only when it stamped or failed, and a repeating failure
 * is logged once until a tick passes without it; a failed TSA request logs as its closed code. The
 * sweeper loop itself, and its own once-until-clear record rule, are pinned in vote-engine
 * (test/timestamp-sweeper.spec.ts).
 */
import type { TimestampSweeperDeps, TimestampSweepReport } from '@votetorrent/vote-engine/rn';

const mockStop = jest.fn(async () => undefined);
let mockDeps: TimestampSweeperDeps | undefined;
let mockOpts: { intervalMs?: number; onTick?: (r: TimestampSweepReport) => void } | undefined;
jest.mock('@votetorrent/vote-engine/rn', () => ({
	startTimestampSweeper: (deps: TimestampSweeperDeps, opts: typeof mockOpts) => {
		mockDeps = deps;
		mockOpts = opts;
		return { stop: mockStop };
	},
}));
// diagnosticErrorToken reaches the device-signing and peer-read classifiers; keep them out of this unit.
jest.mock('../../utils/diagnosticErrorToken', () => ({
	diagnosticErrorToken: (e: unknown) => (e instanceof Error ? e.name : 'unknown'),
}));

import { isSweepNetworkSource, startAuthorityTimestampSweeper, sweepReportLine, type SweepNetworkSource } from '../timestamp-sweeper';

const HASH_A = 'a'.repeat(16);
const HASH_B = 'b'.repeat(16);
const DB_A = { name: 'db-a' };

function source(): SweepNetworkSource {
	return {
		getRecentNetworks: async () => [{ hash: HASH_A }, { hash: HASH_B }, { hash: 7 }, {}],
		getEstablishedContext: (hash: string) => (hash === HASH_A ? { db: DB_A } : undefined),
	};
}

const report = (over: Partial<TimestampSweepReport> = {}): TimestampSweepReport => ({
	networks: 1, elections: 1, blocks: 0, tokens: 0, failures: 0, ...over,
});

beforeEach(() => {
	jest.clearAllMocks();
	mockDeps = undefined;
	mockOpts = undefined;
});

describe('startAuthorityTimestampSweeper', () => {
	it('T1 sweeps the joined networks, and only the open one has a database', async () => {
		startAuthorityTimestampSweeper(source(), { fetch: jest.fn(), log: jest.fn() });
		expect(await mockDeps!.networkHashes()).toEqual([HASH_A, HASH_B]);
		expect(mockDeps!.dbOf(HASH_A)).toBe(DB_A);
		expect(mockDeps!.dbOf(HASH_B)).toBeNull();
		expect(typeof mockDeps!.now()).toBe('number');
		expect(mockOpts!.intervalMs).toBeUndefined();
	});

	it('T2 the default fetch is the global fetch, called with globalThis as this', async () => {
		const realFetch = globalThis.fetch;
		const fake = jest.fn(async function (this: unknown, _url: string, _init: unknown) {
			return { ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
		});
		(globalThis as { fetch: unknown }).fetch = fake;
		try {
			startAuthorityTimestampSweeper(source(), { log: jest.fn() });
			await mockDeps!.fetch('https://tsa.example/a', { method: 'POST', headers: {}, body: new Uint8Array(1) });
		} finally {
			(globalThis as { fetch: unknown }).fetch = realFetch;
		}
		expect(fake).toHaveBeenCalledTimes(1);
		expect(fake.mock.contexts[0]).toBe(globalThis);
		expect(fake.mock.calls[0]![0]).toBe('https://tsa.example/a');
	});

	it('T3 without a global fetch it does not start', async () => {
		const realFetch = globalThis.fetch;
		(globalThis as { fetch: unknown }).fetch = undefined;
		const log = jest.fn();
		let sweeper: { stop: () => Promise<void> };
		try {
			sweeper = startAuthorityTimestampSweeper(source(), { log });
		} finally {
			(globalThis as { fetch: unknown }).fetch = realFetch;
		}
		expect(mockDeps).toBeUndefined();
		expect(log).toHaveBeenCalledWith('[timestamp-sweeper] not started: no fetch');
		await expect(sweeper.stop()).resolves.toBeUndefined();
	});

	it('T4 a tick logs one counts-only line only when it stamped or failed', () => {
		const log = jest.fn();
		startAuthorityTimestampSweeper(source(), { fetch: jest.fn(), log, intervalMs: 50 });
		expect(mockOpts!.intervalMs).toBe(50);
		mockOpts!.onTick!(report());
		expect(log).not.toHaveBeenCalled();
		mockOpts!.onTick!(report({ blocks: 2, tokens: 2 }));
		mockOpts!.onTick!(report({ blocks: 1, failures: 1 }));
		expect(log.mock.calls).toEqual([
			['[timestamp-sweeper] networks=1 elections=1 blocks=2 tokens=2 failures=0'],
			['[timestamp-sweeper] networks=1 elections=1 blocks=1 tokens=0 failures=1'],
		]);
		expect(sweepReportLine(report())).toBeNull();
	});

	it('T5 a repeating failure is logged once, by closed token, until a tick passes without it', () => {
		const log = jest.fn();
		startAuthorityTimestampSweeper(source(), { fetch: jest.fn(), log });
		const fail = () => mockDeps!.record('timestamp-sweep.network', new TypeError(`no such block ${HASH_A}`));
		fail();
		fail();
		mockOpts!.onTick!(report());
		fail();
		mockOpts!.onTick!(report());
		expect(log.mock.calls).toEqual([['[timestamp-sweeper] failed at=timestamp-sweep.network TypeError']]);
		// a tick without it clears the memory, so it is logged again when it comes back
		mockOpts!.onTick!(report());
		fail();
		expect(log).toHaveBeenCalledTimes(2);
		expect(log.mock.calls.flat().join(' ')).not.toContain(HASH_A);
	});

	it('T7 a failed TSA request logs as its closed code, with no url', () => {
		const { diagnosticErrorToken } = jest.requireActual('../../utils/diagnosticErrorToken') as typeof import('../../utils/diagnosticErrorToken');
		const { TimestampRequestError } = jest.requireActual('@votetorrent/vote-engine/rn') as typeof import('@votetorrent/vote-engine/rn');
		const log = jest.fn();
		startAuthorityTimestampSweeper(source(), { fetch: jest.fn(), log });
		const token = diagnosticErrorToken(new TimestampRequestError(0, 'http-503'));
		expect(token).toBe('TimestampRequestError:http-503');
		mockDeps!.record('timestamp-sweep.tsa.0', { name: 'TimestampRequestError', code: 'http-503' });
		expect(log).toHaveBeenCalledTimes(1);
	});

	it('T6 stop is the sweeper\'s own stop', async () => {
		const sweeper = startAuthorityTimestampSweeper(source(), { fetch: jest.fn(), log: jest.fn() });
		await sweeper.stop();
		expect(mockStop).toHaveBeenCalledTimes(1);
	});
});

describe('isSweepNetworkSource', () => {
	it('S1 needs both reads', () => {
		expect(isSweepNetworkSource(source())).toBe(true);
		expect(isSweepNetworkSource({ getRecentNetworks: async () => [] })).toBe(false);
		expect(isSweepNetworkSource(undefined)).toBe(false);
		expect(isSweepNetworkSource(null)).toBe(false);
	});
});
