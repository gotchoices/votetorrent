/**
 * registration-status-reads.test.ts — the shared status read (registration-status-reads.ts): at most one
 * read per election, and requests made meanwhile share ONE follow-up read that starts after the running
 * one ends (Redmi 8, 1,000 voters, 2026-12-22: about 45 overlapping reads queued on the database lock).
 */
import type {RegistrationStatusDeps, RegistrationStatusResult} from '../registration-status';

type Pending = {deps: RegistrationStatusDeps; resolve: (r: RegistrationStatusResult) => void; reject: (e: unknown) => void};
const started: Pending[] = [];
const mockResolve = jest.fn(
	(deps: RegistrationStatusDeps) =>
		new Promise<RegistrationStatusResult>((resolve, reject) => {
			started.push({deps, resolve, reject});
		}),
);
jest.mock('../registration-status', () => ({
	resolveRegistrationStatus: (deps: RegistrationStatusDeps) => mockResolve(deps),
}));

import {readRegistrationStatusShared, __resetRegistrationStatusReadsForTests} from '../registration-status-reads';

const flush = async () => {
	for (let i = 0; i < 10; i++) await Promise.resolve();
};

function deps(electionId: string | undefined, tag = ''): RegistrationStatusDeps {
	const getEngine = (async () => tag) as unknown as RegistrationStatusDeps['getEngine'];
	return {getEngine, getCurrentDeviceKey: async () => ({publicKey: 'k'}), electionId};
}

beforeEach(() => {
	started.length = 0;
	mockResolve.mockClear();
	__resetRegistrationStatusReadsForTests();
});

describe('readRegistrationStatusShared', () => {
	it('a lone request runs one read and gets its result', async () => {
		const p = readRegistrationStatusShared(deps('e1'));
		await flush();
		expect(started).toHaveLength(1);
		started[0].resolve({kind: 'registered'});
		await expect(p).resolves.toEqual({kind: 'registered'});
	});

	it('requests made while a read runs share ONE follow-up read that starts after it ends', async () => {
		const first = readRegistrationStatusShared(deps('e1'));
		await flush();
		const during = [1, 2, 3, 4, 5].map(() => readRegistrationStatusShared(deps('e1')));
		await flush();
		expect(started).toHaveLength(1);

		started[0].resolve({kind: 'pending'});
		await expect(first).resolves.toEqual({kind: 'pending'});
		await flush();
		expect(started).toHaveLength(2);

		started[1].resolve({kind: 'registered'});
		for (const p of during) await expect(p).resolves.toEqual({kind: 'registered'});
		expect(mockResolve).toHaveBeenCalledTimes(2);
	});

	it('the follow-up read uses the newest caller deps', async () => {
		void readRegistrationStatusShared(deps('e1', 'a'));
		await flush();
		void readRegistrationStatusShared(deps('e1', 'b'));
		void readRegistrationStatusShared(deps('e1', 'c'));
		started[0].resolve({kind: 'pending'});
		await flush();
		expect(started).toHaveLength(2);
		await expect(started[1].deps.getEngine('x')).resolves.toBe('c');
	});

	it('a failed read rejects its callers only; the follow-up still runs', async () => {
		const first = readRegistrationStatusShared(deps('e1'));
		await flush();
		const later = readRegistrationStatusShared(deps('e1'));
		started[0].reject(new Error('lock timeout'));
		await expect(first).rejects.toThrow('lock timeout');
		await flush();
		expect(started).toHaveLength(2);
		started[1].resolve({kind: 'registered'});
		await expect(later).resolves.toEqual({kind: 'registered'});
	});

	it('different elections never share a read', async () => {
		void readRegistrationStatusShared(deps('e1'));
		void readRegistrationStatusShared(deps('e2'));
		void readRegistrationStatusShared(deps(undefined));
		await flush();
		expect(started.map(s => s.deps.electionId)).toEqual(['e1', 'e2', undefined]);
	});

	it('after everything settles, the next request starts a fresh read at once', async () => {
		const a = readRegistrationStatusShared(deps('e1'));
		await flush();
		started[0].resolve({kind: 'pending'});
		await a;
		await flush();
		void readRegistrationStatusShared(deps('e1'));
		await flush();
		expect(started).toHaveLength(2);
	});

	it('never more than two reads exist for one election, however many requests arrive', async () => {
		void readRegistrationStatusShared(deps('e1'));
		await flush();
		for (let i = 0; i < 45; i++) void readRegistrationStatusShared(deps('e1'));
		await flush();
		expect(started).toHaveLength(1);
		started[0].resolve({kind: 'pending'});
		await flush();
		for (let i = 0; i < 45; i++) void readRegistrationStatusShared(deps('e1'));
		await flush();
		expect(started).toHaveLength(2);
		started[1].resolve({kind: 'pending'});
		await flush();
		expect(started).toHaveLength(3);
	});
});
