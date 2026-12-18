/**
 * network-reach — the offline signal and its debounce (run 2026-12-08, findings 21-25).
 */
import {
	NO_PEERS_SHOW_AFTER_MS,
	OFFLINE_SHOW_AFTER_MS,
	ReachDebouncer,
	readNetworkReach,
	relayPeerIdsOf,
	watchNetworkReach,
	type NetworkReach,
	type RawNetworkReach,
	type ReachNode,
} from '../network-reach';

const RELAY = '12D3KooWRelayAAAA';
const RELAY_IDS = new Set([RELAY]);

/** A libp2p double: open/close connections and fire the matching events. */
function fakeLibp2p(peers: string[] = []) {
	const listeners = new Map<string, Set<() => void>>();
	const conns = peers.map((p) => ({ remotePeer: { toString: () => p } }));
	const fire = (type: string) => listeners.get(type)?.forEach((l) => l());
	return {
		getConnections: () => conns,
		addEventListener: (type: string, l: () => void) => {
			if (!listeners.has(type)) listeners.set(type, new Set());
			listeners.get(type)!.add(l);
		},
		removeEventListener: (type: string, l: () => void) => listeners.get(type)?.delete(l),
		listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
		open(peer: string) {
			conns.push({ remotePeer: { toString: () => peer } });
			fire('connection:open');
		},
		closeAll() {
			conns.length = 0;
			fire('connection:close');
		},
	};
}

type FakeLibp2p = ReturnType<typeof fakeLibp2p>;

function fakeNode(control: FakeLibp2p | null, strands: Array<FakeLibp2p | undefined> = []) {
	const handlers = new Map<string, Set<() => void>>();
	const map = new Map<string, { libp2pNode?: FakeLibp2p }>(strands.map((s, i) => [`s${i}`, { libp2pNode: s }]));
	const node = {
		getControlNode: () => control,
		getStrands: () => map,
		on: (event: string, h: () => void) => {
			if (!handlers.has(event)) handlers.set(event, new Set());
			handlers.get(event)!.add(h);
		},
		off: (event: string, h: () => void) => handlers.get(event)?.delete(h),
		emit: (event: string) => handlers.get(event)?.forEach((h) => h()),
		handlerCount: () => [...handlers.values()].reduce((n, s) => n + s.size, 0),
		strands: map,
	};
	return node;
}

describe('relayPeerIdsOf', () => {
	it('takes the peer id after the last /p2p/ of each relay address and skips addresses without one', () => {
		const ids = relayPeerIdsOf([
			'/dns4/relay.example/tcp/443/tls/ws/p2p/12D3KooWRelayAAAA',
			'/ip4/10.0.2.2/tcp/9000/ws/p2p/12D3KooWRelayBBBB',
			'/ip4/10.0.2.2/tcp/9001/ws',
		]);
		expect([...ids].sort()).toEqual(['12D3KooWRelayAAAA', '12D3KooWRelayBBBB']);
	});
});

describe('readNetworkReach', () => {
	it('is starting while there is no node', () => {
		expect(readNetworkReach(null, RELAY_IDS)).toBe('starting');
	});

	it('is offline with no open connection anywhere (the 0-control-connection boots of the run)', () => {
		const node = fakeNode(fakeLibp2p(), [fakeLibp2p()]);
		expect(readNetworkReach(node as unknown as ReachNode, RELAY_IDS)).toBe('offline');
	});

	it('is online with a relay connection and no network open (no live strand)', () => {
		const node = fakeNode(fakeLibp2p([RELAY]));
		expect(readNetworkReach(node as unknown as ReachNode, RELAY_IDS)).toBe('online');
	});

	it('is no-peers with only relay connections while a strand is live', () => {
		const node = fakeNode(fakeLibp2p([RELAY]), [fakeLibp2p([RELAY])]);
		expect(readNetworkReach(node as unknown as ReachNode, RELAY_IDS)).toBe('no-peers');
	});

	it('is online once any connection reaches a phone, on the control node or a strand node', () => {
		expect(readNetworkReach(fakeNode(fakeLibp2p([RELAY]), [fakeLibp2p([RELAY, 'phone'])]) as unknown as ReachNode, RELAY_IDS)).toBe('online');
		expect(readNetworkReach(fakeNode(fakeLibp2p([RELAY, 'phone']), [fakeLibp2p([RELAY])]) as unknown as ReachNode, RELAY_IDS)).toBe('online');
	});

	it('never says no-peers when the relays are unknown (cannot tell a relay from a phone)', () => {
		const node = fakeNode(fakeLibp2p([RELAY]), [fakeLibp2p([RELAY])]);
		expect(readNetworkReach(node as unknown as ReachNode, new Set())).toBe('online');
	});

	it('ignores a hibernated strand (no libp2p node) and survives a throwing node', () => {
		expect(readNetworkReach(fakeNode(fakeLibp2p([RELAY]), [undefined]) as unknown as ReachNode, RELAY_IDS)).toBe('online');
		const broken = {
			getControlNode: () => {
				throw new Error('stopped');
			},
			getStrands: () => {
				throw new Error('stopped');
			},
			on: () => undefined,
			off: () => undefined,
		};
		expect(readNetworkReach(broken as unknown as ReachNode, RELAY_IDS)).toBe('offline');
	});
});

describe('watchNetworkReach', () => {
	it('reports connection changes on the control node and on a strand that starts later, and detaches on stop', () => {
		const control = fakeLibp2p([RELAY]);
		const node = fakeNode(control);
		const onChange = jest.fn();
		const watch = watchNetworkReach(node as unknown as ReachNode, onChange);

		control.closeAll();
		expect(onChange).toHaveBeenCalledTimes(1);

		const strand = fakeLibp2p();
		node.strands.set('late', { libp2pNode: strand });
		node.emit('strand:started');
		expect(onChange).toHaveBeenCalledTimes(2);
		strand.open('phone');
		expect(onChange).toHaveBeenCalledTimes(3);

		watch.stop();
		expect(control.listenerCount()).toBe(0);
		expect(strand.listenerCount()).toBe(0);
		expect(node.handlerCount()).toBe(0);
		control.open(RELAY);
		expect(onChange).toHaveBeenCalledTimes(3);
	});
});

describe('ReachDebouncer', () => {
	beforeEach(() => jest.useFakeTimers());
	afterEach(() => jest.useRealTimers());

	function setup(initial: RawNetworkReach) {
		let raw = initial;
		const shown: NetworkReach[] = [];
		const d = new ReachDebouncer((r) => shown.push(r));
		d.setSource(() => raw);
		const set = (next: RawNetworkReach) => {
			raw = next;
			d.update();
		};
		d.update();
		return { d, shown, set };
	}

	it('shows offline only after the delay', () => {
		const { d, set } = setup('online');
		set('offline');
		jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS - 1);
		expect(d.value).toBe('online');
		jest.advanceTimersByTime(1);
		expect(d.value).toBe('offline');
	});

	it('hides at once on recovery', () => {
		const { d, set } = setup('online');
		set('offline');
		jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS);
		expect(d.value).toBe('offline');
		set('online');
		expect(d.value).toBe('online');
	});

	it('never shows a short blip', () => {
		const { d, shown, set } = setup('online');
		for (let i = 0; i < 5; i++) {
			set('offline');
			jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS / 2);
			set('online');
			jest.advanceTimersByTime(1000);
		}
		jest.advanceTimersByTime(60_000);
		expect(d.value).toBe('online');
		expect(shown).toEqual([]);
	});

	it('counts an offline launch from launch: the banner shows as soon as the node is up with no connection', () => {
		const { d, set } = setup('starting');
		jest.advanceTimersByTime(18_000);
		expect(d.value).toBe('online');
		set('offline');
		expect(d.value).toBe('offline');
	});

	it('never shows anything for a slow launch that comes up connected', () => {
		const { d, shown, set } = setup('starting');
		jest.advanceTimersByTime(24_000);
		set('online');
		jest.advanceTimersByTime(60_000);
		expect(d.value).toBe('online');
		expect(shown).toEqual([]);
	});

	it('shows no-peers after its longer delay, and a relay blip during it does not escalate to offline', () => {
		const { d, set } = setup('online');
		set('no-peers');
		jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS);
		expect(d.value).toBe('online');
		jest.advanceTimersByTime(NO_PEERS_SHOW_AFTER_MS - OFFLINE_SHOW_AFTER_MS);
		expect(d.value).toBe('no-peers');

		set('offline');
		jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS / 2);
		expect(d.value).toBe('no-peers');
		set('no-peers');
		jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS);
		expect(d.value).toBe('no-peers');

		set('offline');
		jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS);
		expect(d.value).toBe('offline');
		// The relay comes back but no phone yet: softens at once.
		set('no-peers');
		expect(d.value).toBe('no-peers');
	});

	it('shows nothing new in the background and restarts the delay on return', () => {
		const { d, set } = setup('online');
		set('offline');
		d.pause();
		jest.advanceTimersByTime(60_000);
		d.update();
		expect(d.value).toBe('online');
		d.resume();
		jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS - 1);
		expect(d.value).toBe('online');
		jest.advanceTimersByTime(1);
		expect(d.value).toBe('offline');
		// Recovery still applies in the background.
		d.pause();
		set('online');
		expect(d.value).toBe('online');
	});

	it('does not poll: no setInterval', () => {
		const spy = jest.spyOn(globalThis, 'setInterval');
		const { set } = setup('online');
		set('offline');
		jest.advanceTimersByTime(60_000);
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});
});
