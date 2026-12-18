/**
 * ServingPhoneApprovals: runs the serving-phone pass only for authorities this phone serves with its
 * own key recorded, with that phone's signer, and does nothing without a key or a node.
 */
import React from 'react';
import renderer from 'react-test-renderer';

const mockRunPass = jest.fn(async () => ({ imported: 0, errorItemIds: [] }));
jest.mock('@votetorrent/workflows/authority', () => ({ runServingPhonePass: (...a: unknown[]) => (mockRunPass as (...x: unknown[]) => unknown)(...a) }));
jest.mock('../../providers/AppProvider', () => ({ useApp: () => ({ getEngine: jest.fn(), createPeerStagingTransports: jest.fn() }) }));
let mockNode: unknown = { peerId: 'self-peer' };
jest.mock('../../providers/cadre-node-context', () => ({ useCadreNodeIfAny: () => mockNode }));
let mockServed: Array<{ id: string; name: string; serving: boolean; approvesDeviceChanges: boolean }> = [];
jest.mock('../../engines/authority-presence', () => ({
	loadServedAuthorities: jest.fn(async () => mockServed),
	ownPeerId: (n: { peerId?: string } | null) => n?.peerId,
}));
jest.mock('../../engines/key-vault', () => ({ resolveAuthorityKeyVault: () => ({}) }));
let mockPeerKey: string | undefined = '02aa';
const mockCreateSigner = jest.fn(async (_v: unknown, authorityId: string, peerId: string) => Object.assign(async () => ({}), { authorityId, peerId }));
jest.mock('../../engines/peer-signing-key', () => ({
	readPeerSigningPublicKey: async () => mockPeerKey,
	createPhonePeerSigner: (...a: unknown[]) => (mockCreateSigner as (...x: unknown[]) => unknown)(...a),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { ServingPhoneApprovals } = require('../ServingPhoneApprovals');

async function mountOnce() {
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<ServingPhoneApprovals intervalMs={3_600_000} />);
	});
	await renderer.act(async () => {
		await new Promise((r) => setTimeout(r, 0));
	});
	renderer.act(() => tr.unmount());
}

beforeEach(() => {
	mockRunPass.mockClear();
	mockCreateSigner.mockClear();
	mockNode = { peerId: 'self-peer' };
	mockPeerKey = '02aa';
	mockServed = [
		{ id: 'a-approves', name: 'County', serving: true, approvesDeviceChanges: true },
		{ id: 'a-no-key', name: 'State', serving: true, approvesDeviceChanges: false },
		{ id: 'a-not-served', name: 'City', serving: false, approvesDeviceChanges: false },
	];
});

describe('ServingPhoneApprovals', () => {
	it('runs the pass only where this phone serves with its key recorded, signing as this phone for that authority', async () => {
		await mountOnce();
		expect(mockRunPass).toHaveBeenCalledTimes(1);
		expect((mockRunPass.mock.calls[0] as unknown[])[0]).toBe('a-approves');
		expect(mockCreateSigner).toHaveBeenCalledWith({}, 'a-approves', 'self-peer');
	});

	it('does nothing without a phone key, or before the node has a peer id', async () => {
		mockPeerKey = undefined;
		await mountOnce();
		mockPeerKey = '02aa';
		mockNode = null;
		await mountOnce();
		expect(mockRunPass).not.toHaveBeenCalled();
	});
});
