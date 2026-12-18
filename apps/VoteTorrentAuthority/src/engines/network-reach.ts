/**
 * network-reach.ts — can this phone reach the network right now? (run 2026-12-08, findings 21-25)
 *
 * In that run the phones lost internet for long spans (the Redmi's Wi-Fi stayed "connected" with
 * DNS and the gateway dead, so Android itself never said so) and nothing in either app told the
 * testers. The SyncChip's 'connected' comes from `control:connected`, which cadre-core emits when
 * the node STARTS, not when it reaches anyone: every offline boot settled with 0 control
 * connections and still read "Connected".
 *
 * The signal here is the one fact that does track the link: the open libp2p connections of this
 * phone's own nodes, the control node and every live strand node. A dead link closes them (libp2p's
 * connection monitor pings every 10 s and drops a connection whose ping misses cadre-core's 30 s
 * deadline), and the relay supervisor's redial opens one again the moment the link is back. No
 * OS-level signal is used, so no native dependency is needed.
 *
 *  - 'offline'  no open connection at all: not to a relay, not to a phone.
 *  - 'no-peers' connected, but only to the relays, while a network is open here (a strand node is
 *               live): the other phones of the network do not answer. Never reported without the
 *               relays' peer ids (an empty bootstrap config), since a relay could not be told apart.
 *  - 'online'   anything else, including "no network open yet".
 *
 * Pure: no React, no React Native. NetworkReachProvider wires it to the node and the app state.
 * The file is byte-identical in both RN apps (the Voter's engine test pins that); change both.
 */

/** The debounced state the banner shows. */
export type NetworkReach = 'online' | 'offline' | 'no-peers';

/** What one read of the node says; 'starting' while no node is up (no evidence either way). */
export type RawNetworkReach = NetworkReach | 'starting';

/** Show 'offline' only after this long with no connection (short blips never show). */
export const OFFLINE_SHOW_AFTER_MS = 10_000;

/**
 * Show 'no-peers' only after this long. Longer than offline: it is the softer state, and a normal
 * launch takes a while to dial the other phones after the relay is up.
 */
export const NO_PEERS_SHOW_AFTER_MS = 30_000;

// ---------------------------------------------------------------------------
// The node surface read here (structural, so a test passes a plain double)
// ---------------------------------------------------------------------------

type ConnectionEvent = 'connection:open' | 'connection:close';

export interface ReachLibp2p {
  getConnections(): ReadonlyArray<{ remotePeer: { toString(): string } }>;
  addEventListener(type: ConnectionEvent, listener: () => void): void;
  removeEventListener(type: ConnectionEvent, listener: () => void): void;
}

/** CadreNode events after which the set of libp2p nodes (or their connections) may have changed. */
export const REACH_LIFECYCLE_EVENTS = [
  'control:connected',
  'control:disconnected',
  'strand:started',
  'strand:stopped',
  'strand:idle',
  'strand:hibernating',
  'strand:waking',
  'strand:writable',
  'strand:error',
] as const;

export type ReachLifecycleEvent = (typeof REACH_LIFECYCLE_EVENTS)[number];

export interface ReachNode {
  getControlNode(): ReachLibp2p | null;
  getStrands(): ReadonlyMap<string, { libp2pNode?: ReachLibp2p }>;
  on(event: ReachLifecycleEvent, handler: () => void): void;
  off(event: ReachLifecycleEvent, handler: () => void): void;
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/**
 * The relays' peer ids, from the bare relay addresses the app was built with (each ends in
 * `/p2p/<peer id>`). An address without one is skipped.
 */
export function relayPeerIdsOf(addrs: readonly string[]): Set<string> {
  const ids = new Set<string>();
  for (const addr of addrs) {
    const parts = addr.split('/');
    const at = parts.lastIndexOf('p2p');
    const id = at >= 0 ? parts[at + 1] : undefined;
    if (id) ids.add(id);
  }
  return ids;
}

function safely<T>(read: () => T, fallback: T): T {
  try {
    return read() ?? fallback;
  } catch {
    return fallback;
  }
}

/** The node's live libp2p nodes: the control node, then each running strand's. */
function libp2pNodesOf(node: ReachNode): { control: ReachLibp2p | null; strands: ReachLibp2p[] } {
  const control = safely(() => node.getControlNode(), null);
  const strands: ReachLibp2p[] = [];
  const instances = safely<ReadonlyMap<string, { libp2pNode?: ReachLibp2p }>>(() => node.getStrands(), new Map());
  for (const instance of instances.values()) {
    if (instance?.libp2pNode) strands.push(instance.libp2pNode);
  }
  return { control, strands };
}

/** One read of the node, right now. Never throws. */
export function readNetworkReach(node: ReachNode | null, relayPeerIds: ReadonlySet<string>): RawNetworkReach {
  if (!node) return 'starting';
  const { control, strands } = libp2pNodesOf(node);
  let open = 0;
  let toAPhone = false;
  for (const libp2p of control ? [control, ...strands] : strands) {
    const connections = safely(() => libp2p.getConnections(), []);
    open += connections.length;
    if (!toAPhone) toAPhone = connections.some((c) => !relayPeerIds.has(String(c.remotePeer)));
  }
  if (open === 0) return 'offline';
  // No network open here (no live strand), or no way to tell a relay from a phone: nothing more to say.
  if (strands.length === 0 || relayPeerIds.size === 0) return 'online';
  return toAPhone ? 'online' : 'no-peers';
}

// ---------------------------------------------------------------------------
// Watching
// ---------------------------------------------------------------------------

export interface NetworkReachWatch {
  /** Re-attach to the node's current libp2p nodes (a strand started, woke or stopped). */
  refresh(): void;
  stop(): void;
}

/**
 * Calls `onChange` on every connection opened or closed on any of the node's libp2p nodes, and
 * on every node lifecycle event. Event-driven only: no polling (D-10).
 */
export function watchNetworkReach(node: ReachNode, onChange: () => void): NetworkReachWatch {
  const attached = new Map<ReachLibp2p, () => void>();
  const onConnection = () => onChange();

  const refresh = () => {
    const { control, strands } = libp2pNodesOf(node);
    const current = new Set<ReachLibp2p>(control ? [control, ...strands] : strands);
    for (const [libp2p, detach] of attached) {
      if (!current.has(libp2p)) {
        detach();
        attached.delete(libp2p);
      }
    }
    for (const libp2p of current) {
      if (attached.has(libp2p)) continue;
      try {
        libp2p.addEventListener('connection:open', onConnection);
        libp2p.addEventListener('connection:close', onConnection);
      } catch {
        continue;
      }
      attached.set(libp2p, () => {
        try {
          libp2p.removeEventListener('connection:open', onConnection);
          libp2p.removeEventListener('connection:close', onConnection);
        } catch {
          // a stopped node may refuse; it emits nothing more either way
        }
      });
    }
  };

  const onLifecycle = () => {
    refresh();
    onChange();
  };
  for (const event of REACH_LIFECYCLE_EVENTS) node.on(event, onLifecycle);
  refresh();

  return {
    refresh,
    stop: () => {
      for (const event of REACH_LIFECYCLE_EVENTS) node.off(event, onLifecycle);
      for (const detach of attached.values()) detach();
      attached.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Debouncing
// ---------------------------------------------------------------------------

/**
 * Turns raw reads into what the banner shows: a state appears only after it has held for its
 * delay, and recovery shows at once.
 *
 * Both clocks start at launch: until the node reports a connection the phone has none, so an
 * offline launch (whose node takes ~18 s to give up on the relay) shows the banner as soon as the
 * node is up. A slow but online launch never shows it, because the node comes up connected.
 *
 * While the app is in the background nothing new is shown (JS may be suspended there, and its
 * timers fire late). Coming back, a state not yet shown gets its full delay again.
 */
export class ReachDebouncer {
  private shown: NetworkReach = 'online';
  /** Since when no phone has been reachable (also true while offline); null while one is. */
  private noPeersSince: number | null;
  /** Since when no connection at all has been open; null while one is. */
  private offlineSince: number | null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private read: () => RawNetworkReach = () => 'starting';

  constructor(
    private readonly emit: (reach: NetworkReach) => void,
    private readonly delays = { offline: OFFLINE_SHOW_AFTER_MS, noPeers: NO_PEERS_SHOW_AFTER_MS },
    now: number = Date.now(),
  ) {
    this.noPeersSince = now;
    this.offlineSince = now;
  }

  /** The current state (what was last emitted). */
  get value(): NetworkReach {
    return this.shown;
  }

  setSource(read: () => RawNetworkReach): void {
    this.read = read;
  }

  /** Re-read and apply. Called on every node event and when a delay runs out. */
  update(): void {
    this.clearTimer();
    const raw = this.read();
    const now = Date.now();

    if (raw === 'online') {
      this.noPeersSince = null;
      this.offlineSince = null;
    } else {
      if (this.noPeersSince === null) this.noPeersSince = now;
      if (raw === 'no-peers') this.offlineSince = null;
      else if (this.offlineSince === null) this.offlineSince = now;
    }

    // Not up yet: nothing is known, so nothing is shown, but the clocks keep running.
    if (raw === 'starting') {
      this.set('online');
      return;
    }

    const offlineDue = raw === 'offline' && this.offlineSince !== null ? this.offlineSince + this.delays.offline : null;
    const noPeersDue = raw !== 'online' && this.noPeersSince !== null ? this.noPeersSince + this.delays.noPeers : null;

    let next: NetworkReach = 'online';
    if (offlineDue !== null && now >= offlineDue) next = 'offline';
    else if (noPeersDue !== null && now >= noPeersDue) next = 'no-peers';

    // In the background only recovery applies (a shown state may go away or soften, never appear).
    if (this.paused && severity(next) > severity(this.shown)) next = this.shown;
    this.set(next);
    if (this.paused) return;

    const pending = [offlineDue, noPeersDue].filter((due): due is number => due !== null && due > now);
    if (pending.length > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.update();
      }, Math.min(...pending) - now);
    }
  }

  /** The app went to the background. */
  pause(): void {
    this.paused = true;
    this.clearTimer();
  }

  /** The app is in the foreground again: a state not shown yet waits its full delay from now. */
  resume(now: number = Date.now()): void {
    this.paused = false;
    if (this.shown === 'online') {
      if (this.noPeersSince !== null) this.noPeersSince = now;
      if (this.offlineSince !== null) this.offlineSince = now;
    } else if (this.shown === 'no-peers' && this.offlineSince !== null) {
      this.offlineSince = now;
    }
    this.update();
  }

  /** Drop a pending delay (the provider unmounted). The next `update` starts afresh. */
  stop(): void {
    this.clearTimer();
  }

  private set(next: NetworkReach): void {
    if (next === this.shown) return;
    this.shown = next;
    this.emit(next);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

function severity(reach: NetworkReach): number {
  return reach === 'offline' ? 2 : reach === 'no-peers' ? 1 : 0;
}
