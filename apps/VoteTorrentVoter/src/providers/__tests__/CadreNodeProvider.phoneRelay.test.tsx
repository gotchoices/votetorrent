/**
 * T4-phone in the Voter's provider: with PHONE_RELAY_ENABLED off the node is built exactly as before; on, it
 * gets the listen-only transport, the wildcard relay server and the gate as its connection gater, the gate is
 * attached before the boot and detached on unmount, and the member count is read once the node is ready.
 * The glue module is mocked here; its own behaviour is engines/__tests__/phone-relay-node.test.ts.
 */
import React from 'react';
import renderer from 'react-test-renderer';

const RELAY_ADDR = '/ip4/203.0.113.9/tcp/4801/ws/p2p/12D3KooWExample';
const BOOT_FLUSH_TURNS = 20;

let mockRelayFirstAttemptMisses = false;
let mockStartGate: Promise<void> | null = null;
let mockStartError: Error | null = null;
const mockConstructedNodes: Array<{ receivedOptions: unknown; stop: jest.Mock; listeners: Map<string, Set<(e: unknown) => void>>; emit: (event: string, e: unknown) => void }> = [];

jest.mock(
	'@serfab/cadre-core',
	() => {
		class FakeCadreNode {
			public receivedOptions: unknown;
			public stop = jest.fn(async () => {});
			public start = jest.fn(async () => {
				if (mockStartGate) await mockStartGate;
				if (mockStartError) throw mockStartError;
				const network = (this.receivedOptions as {network?: {relayAddrs?: string[]; requireRelay?: boolean}}).network;
				if (mockRelayFirstAttemptMisses && (network?.relayAddrs?.length ?? 0) > 0 && network?.requireRelay !== false) {
					const e = new Error(
						'network.relayAddrs reservation failed (status: retrying): relay reservation request did not complete before the deadline',
					);
					e.name = 'RelayReservationFailedError';
					throw e;
				}
			});
			public getStrand = jest.fn(() => undefined);
			public getMultiaddrs = jest.fn(() => []);
			constructor(opts: unknown) {
				this.receivedOptions = opts;
				mockConstructedNodes.push(this);
			}
			// Listeners are recorded (not invoked by anything but a test's emit) so the commit-share
			// test below can drive strand:commit-durability through the provider's real tracker.
			public listeners = new Map<string, Set<(e: unknown) => void>>();
			on(event: string, l: (e: unknown) => void) {
				if (!this.listeners.has(event)) this.listeners.set(event, new Set());
				this.listeners.get(event)!.add(l);
			}
			off(event: string, l: (e: unknown) => void) {
				this.listeners.get(event)?.delete(l);
			}
			emit(event: string, e: unknown) {
				for (const l of [...(this.listeners.get(event) ?? [])]) l(e);
			}
		}
		const controlStorageScope = (partyId: string) => 'control-' + Buffer.from(partyId).toString('hex');
		return {CadreNode: FakeCadreNode, controlStorageScope};
	},
	{virtual: true},
);

jest.mock(
	'@optimystic/db-p2p-storage-rn',
	() => ({
		openOptimysticRNDb: jest.fn(() => ({})),
		LevelDBRawStorage: class {},
		loadOrCreateRNPeerKey: jest.fn(async () => ({type: 'Ed25519'})),
	}),
	{virtual: true},
);
jest.mock('@libp2p/websockets', () => ({webSockets: () => ({})}), {virtual: true});
jest.mock('@libp2p/circuit-relay-v2', () => ({circuitRelayTransport: () => ({})}), {virtual: true});
jest.mock('../../engines/storage-guard', () => ({
	createScopedRnStorageProvider: () => ({open: async () => ({}), destroyScope: jest.fn(async () => undefined)}),
}));
jest.mock('../../engines/rn-durable-slot', () => ({
	openTrustedOwnerStore: jest.fn(async () => undefined),
	openBootstrapPeerStore: jest.fn(async () => undefined),
	openStrandNetworkState: jest.fn(async () => undefined),
}));
// A phone that has joined a network (the default): it declares itself an edge reader. `mockJoinedHashes`
// set to [] is a development boot with no joined network, which runs the dev seed and hosts it.
let mockJoinedHashes: string[] = ['joined-network'];
jest.mock('../../engines/join-bootstrap', () => ({
	readJoinBootstrap: jest.fn(async () => []),
	readJoinedNetworkHashes: jest.fn(async () => mockJoinedHashes),
}));
jest.mock('../../../bootstrap.config.json', () => ({bootstrapNodes: [RELAY_ADDR]}));

let mockEnabled = false;
const mockGater = {denyDialMultiaddr: async () => false};
const mockRelay = {
	attach: jest.fn(),
	detach: jest.fn(),
	wsListener: jest.fn(() => ({tag: 'ws-listener'})),
	options: {relayServer: {listen: ['/ip4/0.0.0.0/tcp/0/ws'], slots: 8, unauthorizedSlots: 2}, connectionGater: mockGater},
	gate: {refreshMembers: jest.fn(async () => undefined)},
};
const mockCreate = jest.fn((..._args: unknown[]) => mockRelay);
jest.mock('../../engines/phone-relay-node', () => ({
	get PHONE_RELAY_ENABLED() {
		return mockEnabled;
	},
	createPhoneRelayNode: (...args: unknown[]) => mockCreate(...args),
}));

const {CadreNodeProvider, useCadreNode} = require('../CadreNodeProvider');

async function bootProvider() {
	const captured: {value: ReturnType<typeof useCadreNode> | null} = {value: null};
	function Probe() {
		captured.value = useCadreNode();
		return null;
	}
	let tree: renderer.ReactTestRenderer | null = null;
	await renderer.act(async () => {
		tree = renderer.create(
			<CadreNodeProvider>
				<Probe />
			</CadreNodeProvider>,
		);
		for (let i = 0; i < BOOT_FLUSH_TURNS; i++) {
			await Promise.resolve();
		}
	});
	return {captured, unmount: () => renderer.act(() => tree!.unmount())};
}

beforeEach(() => {
	mockConstructedNodes.length = 0;
	mockEnabled = false;
	mockCreate.mockClear();
	mockRelay.attach.mockClear();
	mockRelay.detach.mockClear();
	mockRelay.wsListener.mockClear();
	mockRelay.gate.refreshMembers.mockClear();
});

type Net = {transports: unknown[]; listenAddrs?: string[]; enableRelay?: boolean; connectionGater?: unknown; unauthorizedRelayReservationCap?: number};
const netOf = (i: number) => (mockConstructedNodes[i]!.receivedOptions as {network: Net}).network;

describe('CadreNodeProvider (Voter): phone relay', () => {
	it('PRV-1 off: no relay object, two transports, no listen address, no relay server, the default gater', async () => {
		const {captured} = await bootProvider();
		expect(captured.value?.nodeStatus ?? 'ready').not.toBe('failed');
		expect(mockCreate).not.toHaveBeenCalled();
		const net = netOf(0);
		expect(net.transports).toHaveLength(2);
		expect(net.listenAddrs).toBeUndefined();
		expect(net.enableRelay).toBeUndefined();
		expect(net.connectionGater).not.toBe(mockGater);
	});

	it('PRV-2 on: the listener, the wildcard relay server and the gate reach the node; attach before boot, members read after, detach on unmount', async () => {
		mockEnabled = true;
		const {unmount} = await bootProvider();
		expect(mockCreate).toHaveBeenCalledTimes(1);
		expect(mockRelay.attach).toHaveBeenCalledTimes(1);
		const net = netOf(0);
		expect(net.transports).toHaveLength(3);
		expect(mockRelay.wsListener).toHaveBeenCalledTimes(1);
		expect(net.transports[1]).toEqual({tag: 'ws-listener'});
		expect(net.listenAddrs).toEqual(['/ip4/0.0.0.0/tcp/0/ws']);
		expect(net.enableRelay).toBe(true);
		expect(net.unauthorizedRelayReservationCap).toBe(2);
		expect(net.connectionGater).toBe(mockGater);
		expect(mockRelay.gate.refreshMembers).toHaveBeenCalledTimes(1);
		expect(mockRelay.detach).not.toHaveBeenCalled();
		await unmount();
		expect(mockRelay.detach).toHaveBeenCalledTimes(1);
	});

	it('PRV-3 on: the member count is read from the node that was built', async () => {
		mockEnabled = true;
		await bootProvider();
		const readMembers = mockCreate.mock.calls[0]![0] as () => Promise<number>;
		(mockConstructedNodes[0] as unknown as {listAuthorizedMembers: () => Promise<unknown[]>}).listAuthorizedMembers = async () => [{}, {}, {}, {}, {}];
		await expect(readMembers()).resolves.toBe(5);
	});
});
