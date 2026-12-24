// phone-relay-node.test.ts: the app half of phone relaying (AppState + NetInfo into the shared gate).
import { AppState } from 'react-native';
import { networkFromNetInfo, createPhoneRelayNode, PHONE_RELAY_ENABLED } from '../phone-relay-node';
import { PHONE_RELAY_LISTEN, PHONE_RELAY_SLOTS, PHONE_RELAY_UNAUTHORIZED_SLOTS } from '@votetorrent/workflows';

const mockNetListeners: Array<(s: unknown) => void> = [];
const mockNetUnsub = jest.fn();
let mockFetched: unknown = { type: 'wifi', isConnected: true, details: { isConnectionExpensive: false, ipAddress: '192.168.1.40' } };

jest.mock('@react-native-community/netinfo', () => ({
  __esModule: true,
  default: {
    addEventListener: (fn: (s: unknown) => void) => {
      mockNetListeners.push(fn);
      return mockNetUnsub;
    },
    fetch: () => Promise.resolve(mockFetched),
  },
}));
const mockTcp = { createServer: jest.fn() };
jest.mock('react-native-tcp-socket', () => ({ __esModule: true, default: mockTcp }), { virtual: true });
const mockListenerFactory = jest.fn((init: unknown) => ({ init }));
jest.mock('@votetorrent/workflows/socket-ws-listener', () => ({ socketWebSocketListener: (init: unknown) => mockListenerFactory(init) }), {
  virtual: true,
});

let appHandler: ((s: string) => void) | null = null;
const appRemove = jest.fn();

beforeEach(() => {
  mockNetListeners.splice(0);
  mockNetUnsub.mockClear();
  appRemove.mockClear();
  mockListenerFactory.mockClear();
  appHandler = null;
  Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_t: string, fn: (s: string) => void) => {
    appHandler = fn;
    return { remove: appRemove };
  }) as unknown as typeof AppState.addEventListener);
  mockFetched = { type: 'wifi', isConnected: true, details: { isConnectionExpensive: false, ipAddress: '192.168.1.40' } };
});

const flush = () => new Promise((r) => setImmediate(r));

describe('phone-relay-node', () => {
  it('PRN-1 is off in committed code', () => {
    expect(PHONE_RELAY_ENABLED).toBe(false);
  });

  it('PRN-2 NetInfo: Wi-Fi or Ethernet, connected and not expensive is unmetered; the IPv4 is taken only there', () => {
    expect(networkFromNetInfo({ type: 'wifi', isConnected: true, details: { isConnectionExpensive: false, ipAddress: '10.0.0.5' } })).toEqual({
      unmetered: true,
      ipv4: '10.0.0.5',
    });
    expect(networkFromNetInfo({ type: 'ethernet', details: { ipAddress: '10.0.0.6' } })).toEqual({ unmetered: true, ipv4: '10.0.0.6' });
    expect(networkFromNetInfo({ type: 'wifi', details: { isConnectionExpensive: true, ipAddress: '10.0.0.5' } }).unmetered).toBe(false);
    expect(networkFromNetInfo({ type: 'wifi', isConnected: false, details: { ipAddress: '10.0.0.5' } }).unmetered).toBe(false);
    expect(networkFromNetInfo({ type: 'cellular', details: { isConnectionExpensive: false, ipAddress: '10.0.0.5' } as never })).toEqual({
      unmetered: false,
      ipv4: null,
    });
    expect(networkFromNetInfo({ type: 'wifi', details: { ipAddress: 'fe80::1' } }).ipv4).toBe(null);
    expect(networkFromNetInfo(null)).toEqual({ unmetered: false, ipv4: null });
  });

  it('PRN-3 the node options: the wildcard relay server with the shared slot counts, and the gate as the connection gater', () => {
    const relay = createPhoneRelayNode(async () => 5);
    expect(relay.options.relayServer).toEqual({ listen: [PHONE_RELAY_LISTEN], slots: PHONE_RELAY_SLOTS, unauthorizedSlots: PHONE_RELAY_UNAUTHORIZED_SLOTS });
    expect(relay.options.connectionGater).toBe(relay.gate.connectionGater);
  });

  it('PRN-4 the listener gets react-native-tcp-socket and the gate hooks; it is loaded only when the factory runs', () => {
    const relay = createPhoneRelayNode(async () => 5);
    expect(mockListenerFactory).not.toHaveBeenCalled();
    relay.wsListener();
    expect(mockListenerFactory).toHaveBeenCalledTimes(1);
    const init = mockListenerFactory.mock.calls[0]![0] as Record<string, unknown>;
    expect(init.net).toBe(mockTcp);
    expect(init.hostAddresses).toBe(relay.gate.hostAddresses);
    expect(init.admit).toBe(relay.gate.admit);
    expect(init.onInboundConnection).toBe(relay.gate.onInboundConnection);
    expect(init.onAddressesChanged).toBe(relay.gate.onAddressesChanged);
  });

  it('PRN-5 NetInfo and AppState drive the gate: advertise on Wi-Fi in the foreground, withdraw in the background or on mobile data', async () => {
    const refusals: Array<string | null> = [];
    const relay = createPhoneRelayNode(async () => 5, (r) => refusals.push(r));
    relay.attach();
    await flush();
    await relay.gate.refreshMembers();
    expect(relay.gate.hostAddresses()).toEqual(['192.168.1.40']);
    expect(relay.gate.refusal()).toBe('no-direct-addr');

    appHandler!('background');
    expect(relay.gate.hostAddresses()).toEqual([]);
    expect(relay.gate.refusal()).toBe('background');
    appHandler!('active');
    expect(relay.gate.hostAddresses()).toEqual(['192.168.1.40']);

    mockNetListeners[0]!({ type: 'cellular', isConnected: true, details: { isConnectionExpensive: true } });
    expect(relay.gate.hostAddresses()).toEqual([]);
    mockNetListeners[0]!({ type: 'wifi', isConnected: true, details: { isConnectionExpensive: false, ipAddress: '192.168.1.40' } });
    relay.gate.onInboundConnection({ address: '192.168.1.41' });
    expect(relay.gate.refusal()).toBe(null);
    expect(refusals[refusals.length - 1]).toBe(null);
  });

  it('PRN-6 a failing member read keeps the phone from advertising; detach unsubscribes both and ignores later events', async () => {
    const relay = createPhoneRelayNode(async () => {
      throw new Error('control database not ready');
    });
    relay.attach();
    await flush();
    await relay.gate.refreshMembers();
    expect(relay.gate.hostAddresses()).toEqual([]);
    expect(relay.gate.refusal()).toBe('no-direct-addr');
    relay.detach();
    expect(appRemove).toHaveBeenCalledTimes(1);
    expect(mockNetUnsub).toHaveBeenCalledTimes(1);
    relay.attach();
    expect(mockNetListeners).toHaveLength(1);
  });
});
