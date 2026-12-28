// phone-relay-node.ts: the React Native half of phone relaying (T4-phone). The Authority app has the same file.
//
// The shared gate (@votetorrent/workflows createPhoneRelayGate) decides when the phone advertises its Wi-Fi
// address, accepts sockets, grants reservations and forwards circuits. This file feeds it the two things only the
// app knows (AppState and NetInfo), the member count from the running node, and builds the node options: the
// relay server on the wildcard, the gate as the connection gater, and the listen-only WebSocket transport over
// react-native-tcp-socket.
//
// Everything native or libp2p-heavy is required lazily, inside the functions that need it, so a build with
// PHONE_RELAY_ENABLED off never loads react-native-tcp-socket, NetInfo or the listener (the apps' jest runs
// cannot resolve the listener's libp2p imports, and an unlinked native module would throw at import).
import { AppState, type AppStateStatus, type NativeEventSubscription } from 'react-native';
import {
  createPhoneRelayGate,
  PHONE_RELAY_LISTEN,
  PHONE_RELAY_SLOTS,
  PHONE_RELAY_UNAUTHORIZED_SLOTS,
  type CadreNodeOptionsInput,
  type PhoneRelayGate,
  type PhoneRelayNetwork,
  type TransientRelayRefusal,
} from '@votetorrent/workflows';

/**
 * Off until the three-phone device test passes; a test build turns it on. Off, the node is built exactly as
 * before (no listener, no relay server, the default gater).
 */
export const PHONE_RELAY_ENABLED = false;

/** The NetInfo state fields read here (a subset of NetInfoState). */
export interface PhoneRelayNetInfoState {
  type?: string;
  isConnected?: boolean | null;
  details?: { isConnectionExpensive?: boolean; ipAddress?: string | null } | null;
}

/** Unmetered = Wi-Fi or Ethernet, connected, and not marked expensive (a metered hotspot is). */
export function networkFromNetInfo(state: PhoneRelayNetInfoState | null | undefined): PhoneRelayNetwork {
  const type = state?.type;
  const onLan = type === 'wifi' || type === 'ethernet';
  const unmetered = onLan && state?.isConnected !== false && state?.details?.isConnectionExpensive !== true;
  const ip = onLan ? state?.details?.ipAddress : null;
  return { unmetered, ipv4: typeof ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : null };
}

export interface PhoneRelayNode {
  gate: PhoneRelayGate;
  /** Spread into CadreNodeOptionsInput: the relay server and the gate as the connection gater. */
  options: Pick<CadreNodeOptionsInput, 'relayServer' | 'connectionGater'>;
  /** The `transports.wsListener` factory. */
  wsListener: () => unknown;
  /** Subscribe to AppState and NetInfo. Call before the node starts. */
  attach(): void;
  /** Unsubscribe; later events are ignored. */
  detach(): void;
}

interface NetInfoModule {
  addEventListener(listener: (state: PhoneRelayNetInfoState) => void): () => void;
  fetch(): Promise<PhoneRelayNetInfoState>;
}

function netInfo(): NetInfoModule {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('@react-native-community/netinfo');
  return (mod.default ?? mod) as NetInfoModule;
}

export function createPhoneRelayNode(
  readMembers: () => Promise<number>,
  onRefusalChange: (refusal: TransientRelayRefusal | null) => void = () => undefined,
): PhoneRelayNode {
  let foreground = AppState.currentState === 'active';
  let network: PhoneRelayNetwork = { unmetered: false, ipv4: null };
  let appSub: NativeEventSubscription | null = null;
  let netUnsub: (() => void) | null = null;
  let stopped = false;

  const gate = createPhoneRelayGate({
    foreground: () => foreground,
    network: () => network,
    readMembers,
    onRefusalChange,
  });

  const onNet = (state: PhoneRelayNetInfoState) => {
    if (stopped) return;
    network = networkFromNetInfo(state);
    gate.changed();
  };

  return {
    gate,
    options: {
      relayServer: { listen: [PHONE_RELAY_LISTEN], slots: PHONE_RELAY_SLOTS, unauthorizedSlots: PHONE_RELAY_UNAUTHORIZED_SLOTS },
      connectionGater: gate.connectionGater as unknown as Record<string, unknown>,
    },
    wsListener: () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { socketWebSocketListener } = require('@votetorrent/workflows/socket-ws-listener');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const tcp = require('react-native-tcp-socket');
      return socketWebSocketListener({
        net: tcp.default ?? tcp,
        hostAddresses: gate.hostAddresses,
        admit: gate.admit,
        onInboundConnection: gate.onInboundConnection,
        onAddressesChanged: gate.onAddressesChanged,
      });
    },
    attach: () => {
      if (appSub !== null || stopped) return;
      appSub = AppState.addEventListener('change', (s: AppStateStatus) => {
        foreground = s === 'active';
        gate.changed();
        if (foreground) void gate.refreshMembers();
      });
      const ni = netInfo();
      netUnsub = ni.addEventListener(onNet);
      ni.fetch().then(onNet, () => undefined);
    },
    detach: () => {
      stopped = true;
      appSub?.remove();
      appSub = null;
      netUnsub?.();
      netUnsub = null;
    },
  };
}
