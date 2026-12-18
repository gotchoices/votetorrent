/**
 * The app's peer binding and automatic intake: `intakeOnly` waits its turn in the same queue as the
 * officer's syncs (with or without a signing action), and `readSigningWork` does not queue.
 */
const mockShared = {
	id: 'peer' as const,
	syncNow: jest.fn(),
	readCounts: jest.fn(),
	intakeOnly: jest.fn(),
	readSigningWork: jest.fn(),
};
jest.mock('@votetorrent/workflows/authority', () => ({
	createPeerSyncBinding: () => mockShared,
	createRegistrationDecisionPublisher: jest.fn(),
}));
jest.mock('../../../engines/key-vault', () => ({ resolveAuthorityKeyVault: jest.fn() }));

import { createPeerSyncBinding, type PeerSyncBindingDeps } from '../attach-peer-sync-binding';

const report = { syncedAt: 't', imported: 0, pending: 0, errorItemIds: [] as string[] };

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<typeof report>((r) => (resolve = () => r(report)));
	return { promise, resolve };
}

function baseDeps(withAction: boolean): PeerSyncBindingDeps {
	return {
		getEngine: jest.fn(),
		createTransports: jest.fn(),
		createSigner: jest.fn(),
		...(withAction ? { createActionSigner: jest.fn() } : {}),
	} as unknown as PeerSyncBindingDeps;
}

async function settle(): Promise<void> {
	for (let n = 0; n < 10; n++) await Promise.resolve();
}

describe.each([
	['with a signing action', true],
	['without a signing action', false],
])('app peer binding queue (%s)', (_label, withAction) => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('Q1 an automatic intake started during an officer sync waits for it', async () => {
		const sync = deferred();
		mockShared.syncNow.mockReturnValueOnce(sync.promise);
		mockShared.intakeOnly.mockResolvedValue(report);
		const binding = createPeerSyncBinding(baseDeps(withAction));

		const s = binding.syncNow({ authorityId: 'a1' });
		const i = binding.intakeOnly!({ authorityId: 'a1' });
		await settle();
		expect(mockShared.syncNow).toHaveBeenCalledTimes(1);
		expect(mockShared.intakeOnly).not.toHaveBeenCalled();

		sync.resolve();
		await s;
		await i;
		expect(mockShared.intakeOnly).toHaveBeenCalledTimes(1);
	});

	it('Q2 an officer sync started during an automatic intake waits for it, and a failed intake does not block it', async () => {
		const intake = deferred();
		mockShared.intakeOnly.mockReturnValueOnce(intake.promise.then(() => Promise.reject(new Error('strand'))));
		mockShared.syncNow.mockResolvedValue(report);
		const binding = createPeerSyncBinding(baseDeps(withAction));

		const i = binding.intakeOnly!({ authorityId: 'a1' });
		const s = binding.syncNow({ authorityId: 'a1' });
		await settle();
		expect(mockShared.syncNow).not.toHaveBeenCalled();

		intake.resolve();
		await expect(i).rejects.toThrow('strand');
		await s;
		expect(mockShared.syncNow).toHaveBeenCalledTimes(1);
	});

	it('Q3 reading the signing work does not wait for a running sync', async () => {
		const sync = deferred();
		mockShared.syncNow.mockReturnValueOnce(sync.promise);
		mockShared.readSigningWork.mockResolvedValue({ associationRequestIds: [], unpublishedDecisionIds: [] });
		const binding = createPeerSyncBinding(baseDeps(withAction));

		void binding.syncNow({ authorityId: 'a1' });
		await binding.readSigningWork!({ authorityId: 'a1' });
		expect(mockShared.readSigningWork).toHaveBeenCalledTimes(1);
		sync.resolve();
	});
});
