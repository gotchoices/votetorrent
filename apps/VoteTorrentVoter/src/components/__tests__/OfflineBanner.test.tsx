/**
 * OfflineBanner + NetworkReachProvider — the Voter's "this phone is offline" banner under
 * NetworkHeader (run 2026-12-08, finding 25: the phones were offline for long spans and nothing
 * said so). Real i18n (en and es) and the real light theme; the node is a plain double behind a
 * mocked useCadreNode.
 */
import React from 'react';
import * as fs from 'fs';
import * as path from 'path';
import renderer, {act} from 'react-test-renderer';
import {AppState} from 'react-native';
import {ThemeProvider} from '@react-navigation/native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import i18n from '../../i18n';
import {lightTheme} from '../../theme/themes';
import {NetworkReachProvider} from '../../providers/NetworkReachProvider';
import {NetworkReachContext} from '../../providers/network-reach-context';
import {OFFLINE_SHOW_AFTER_MS} from '../../engines/network-reach';
import type {NetworkReach} from '../../engines/network-reach';
import {OfflineBanner} from '../OfflineBanner';
import {NetworkHeader} from '../NetworkHeader';

jest.mock('react-native-vector-icons/FontAwesome6', () => 'FontAwesome6');

let mockCadre: {node: unknown} = {node: null};
jest.mock('../../providers/CadreNodeProvider', () => ({
	useCadreNode: () => mockCadre,
}));

/** A control node double whose connections the test opens and closes. */
function fakeNode(open: number) {
	const listeners = new Set<() => void>();
	const conns = Array.from({length: open}, (_, i) => ({remotePeer: {toString: () => `peer${i}`}}));
	const control = {
		getConnections: () => conns,
		addEventListener: (_type: string, l: () => void) => listeners.add(l),
		removeEventListener: (_type: string, l: () => void) => listeners.delete(l),
	};
	return {
		getControlNode: () => control,
		getStrands: () => new Map(),
		on: () => undefined,
		off: () => undefined,
		drop() {
			conns.length = 0;
			listeners.forEach(l => l());
		},
		reconnect() {
			conns.push({remotePeer: {toString: () => 'relay'}});
			listeners.forEach(l => l());
		},
	};
}

const SAFE_AREA = {frame: {x: 0, y: 0, width: 390, height: 844}, insets: {top: 0, left: 0, right: 0, bottom: 0}};

function wrap(children: React.ReactNode) {
	return (
		<SafeAreaProvider initialMetrics={SAFE_AREA}>
			<ThemeProvider value={lightTheme}>{children}</ThemeProvider>
		</SafeAreaProvider>
	);
}

function text(tr: renderer.ReactTestRenderer): string {
	return JSON.stringify(tr.toJSON());
}

function bannerCount(tr: renderer.ReactTestRenderer): number {
	return tr.root.findAll(n => n.props.testID === 'offline-banner' && typeof n.type === 'string').length;
}

/** The provider with NetworkHeader under it, the way Home and Registration render it. */
function renderHeader(node: ReturnType<typeof fakeNode> | null) {
	mockCadre = {node};
	let tr!: renderer.ReactTestRenderer;
	act(() => {
		tr = renderer.create(
			wrap(
				<NetworkReachProvider>
					<NetworkHeader networkName="Lean Network" />
				</NetworkReachProvider>,
			),
		);
	});
	return tr;
}

function renderState(reach: NetworkReach) {
	let tr!: renderer.ReactTestRenderer;
	act(() => {
		tr = renderer.create(
			wrap(
				<NetworkReachContext.Provider value={reach}>
					<OfflineBanner />
				</NetworkReachContext.Provider>,
			),
		);
	});
	return tr;
}

beforeEach(() => jest.useFakeTimers());
afterEach(async () => {
	jest.useRealTimers();
	await act(async () => {
		await i18n.changeLanguage('en');
	});
});

describe('OfflineBanner under NetworkHeader', () => {
	it('shows only after the delay once the phone has no connection', () => {
		const node = fakeNode(1);
		const tr = renderHeader(node);
		expect(bannerCount(tr)).toBe(0);

		act(() => node.drop());
		act(() => jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS - 1));
		expect(bannerCount(tr)).toBe(0);
		act(() => jest.advanceTimersByTime(1));
		expect(bannerCount(tr)).toBe(1);
		expect(text(tr)).toContain("This phone is offline. Check Wi-Fi or mobile data. Saves will wait until it's back.");
		// The header itself is still there, above it.
		expect(text(tr)).toContain('Lean Network');
	});

	it('hides at once when a connection opens again', () => {
		const node = fakeNode(0);
		const tr = renderHeader(node);
		act(() => jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS));
		expect(bannerCount(tr)).toBe(1);
		act(() => node.reconnect());
		expect(bannerCount(tr)).toBe(0);
	});

	it('does not flash for a short drop', () => {
		const node = fakeNode(1);
		const tr = renderHeader(node);
		act(() => node.drop());
		act(() => jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS / 2));
		act(() => node.reconnect());
		act(() => jest.advanceTimersByTime(60_000));
		expect(bannerCount(tr)).toBe(0);
	});

	it('shows nothing while the node is still starting', () => {
		const tr = renderHeader(null);
		act(() => jest.advanceTimersByTime(120_000));
		expect(bannerCount(tr)).toBe(0);
	});

	it('pauses in the background and gives a fresh delay on return', () => {
		const addSpy = AppState.addEventListener as jest.Mock;
		addSpy.mockClear();
		const node = fakeNode(1);
		const tr = renderHeader(node);
		const handler = addSpy.mock.calls.find(c => c[0] === 'change')?.[1] as (s: string) => void;
		act(() => handler('background'));
		act(() => node.drop());
		act(() => jest.advanceTimersByTime(60_000));
		expect(bannerCount(tr)).toBe(0);
		act(() => handler('active'));
		act(() => jest.advanceTimersByTime(OFFLINE_SHOW_AFTER_MS));
		expect(bannerCount(tr)).toBe(1);
	});
});

describe('OfflineBanner presentation', () => {
	it('renders nothing when online, and NetworkHeader renders without any provider', () => {
		expect(renderState('online').toJSON()).toBeNull();
		let tr!: renderer.ReactTestRenderer;
		act(() => {
			tr = renderer.create(wrap(<NetworkHeader />));
		});
		expect(bannerCount(tr)).toBe(0);
	});

	it('is an accessible alert with a polite live region', () => {
		const banner = renderState('offline').root.find(n => n.props.testID === 'offline-banner' && typeof n.type === 'string');
		expect(banner.props.accessibilityRole).toBe('alert');
		expect(banner.props.accessibilityLiveRegion).toBe('polite');
	});

	it('has a softer variant when the phone is online but no phone answers', () => {
		const tr = renderState('no-peers');
		expect(tr.root.findAll(n => n.props.testID === 'no-peers-banner').length).toBeGreaterThan(0);
		expect(text(tr)).toContain("Can't reach the other phones.");
		expect(text(tr)).not.toContain('This phone is offline.');
	});

	it('says it in Spanish', async () => {
		await act(async () => {
			await i18n.changeLanguage('es');
		});
		expect(text(renderState('offline'))).toContain(
			'Este teléfono no tiene conexión. Revisa el Wi-Fi o los datos móviles. Lo que guardes esperará hasta que vuelva la conexión.',
		);
		expect(text(renderState('no-peers'))).toContain('No se puede llegar a los otros teléfonos.');
	});
});

describe('network-reach.ts', () => {
	it('is byte-identical to the Authority copy (one logic, two apps)', () => {
		const voter = fs.readFileSync(path.join(__dirname, '../../engines/network-reach.ts'), 'utf8');
		const authority = fs.readFileSync(
			path.join(__dirname, '../../../../VoteTorrentAuthority/src/engines/network-reach.ts'),
			'utf8',
		);
		expect(voter).toBe(authority);
	});
});
