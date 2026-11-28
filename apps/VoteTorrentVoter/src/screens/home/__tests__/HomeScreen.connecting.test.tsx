/**
 * HomeScreen while the joined network reconnects (tester item 1, 2026-11-28): Home renders at once
 * with a connecting banner and the last card this phone saved (engines/home-cache.ts), read-only.
 */
import React from 'react';
import renderer from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {NavigationContainer} from '@react-navigation/native';
import {createNativeStackNavigator} from '@react-navigation/native-stack';
jest.mock('../../../providers/VoterAppProvider');
jest.mock('../../../providers/CadreNodeProvider', () => ({
	useCadreNode: () => ({node: null, syncState: 'offline', connectedPeers: () => 0}),
	CadreNodeProvider: ({children}: {children: React.ReactNode}) => children,
}));
import {VoterAppProvider} from '../../../providers/VoterAppProvider';
import {writeHomeSnapshot} from '../../../engines/home-cache';
import HomeScreen from '../HomeScreen';
import {lightTheme} from '../../../theme/themes';
import '../../../i18n';

const mockProvider = jest.requireMock('../../../providers/VoterAppProvider') as {
	__setMockConnecting: (s?: {hash: string; name?: string; slow?: boolean}) => void;
	__mockAbandonConnecting: jest.Mock;
};
const Stack = createNativeStackNavigator();
const SNAP_ELECTION = {id: 'e-saved', title: 'Saved City Election', lifecycleState: 'Upcoming'} as never;
let tr: renderer.ReactTestRenderer;

async function mount() {
	await renderer.act(async () => {
		tr = renderer.create(
			<NavigationContainer theme={lightTheme}>
				<VoterAppProvider>
					<Stack.Navigator initialRouteName="Home" screenOptions={{headerShown: false}}>
						<Stack.Screen name="Home" component={HomeScreen} />
					</Stack.Navigator>
				</VoterAppProvider>
			</NavigationContainer>,
		);
	});
	for (let i = 0; i < 6; i++) {
		// eslint-disable-next-line no-await-in-loop
		await renderer.act(async () => {
			await Promise.resolve();
		});
	}
}
const hosts = (id: string) => tr.root.findAll(n => typeof n.type === 'string' && n.props.testID === id);
const allText = () => JSON.stringify(tr.toJSON());

describe('HomeScreen while connecting', () => {
	beforeEach(async () => {
		await AsyncStorage.clear();
	});
	afterEach(() => {
		mockProvider.__setMockConnecting();
		mockProvider.__mockAbandonConnecting.mockClear();
		tr?.unmount();
	});

	it('shows the banner with the local network name and the saved card, read-only', async () => {
		await writeHomeSnapshot('net-a', SNAP_ELECTION, {state: 'sent'}, Date.UTC(2026, 10, 28, 9, 30));
		mockProvider.__setMockConnecting({hash: 'net-a', name: 'Lakeside Votes'});
		await mount();
		expect(hosts('home-connecting')).toHaveLength(1);
		expect(allText()).toContain('Connecting to Lakeside Votes');
		expect(allText()).toContain('Showing what this phone saved on');
		const card = hosts('home-snapshot-card');
		expect(card).toHaveLength(1);
		expect(card[0]!.props.pointerEvents).toBe('none');
		expect(allText()).toContain('Saved City Election');
		expect(hosts('home-connecting-continue')).toHaveLength(0);
	});

	it('another network\'s snapshot is never shown; without one Home says the election will appear', async () => {
		await writeHomeSnapshot('net-other', SNAP_ELECTION, undefined, 1);
		mockProvider.__setMockConnecting({hash: 'net-a', name: 'Lakeside Votes'});
		await mount();
		expect(hosts('home-snapshot-card')).toHaveLength(0);
		expect(allText()).toContain('Your election will appear here once this phone is connected.');
	});

	it('once the wait runs long it offers to continue without a network', async () => {
		mockProvider.__setMockConnecting({hash: 'net-a', slow: true});
		await mount();
		const button = tr.root.findAll(n => n.props.testID === 'home-connecting-continue' && typeof n.props.onPress === 'function')[0]!;
		await renderer.act(async () => {
			button.props.onPress();
		});
		expect(mockProvider.__mockAbandonConnecting).toHaveBeenCalledTimes(1);
	});

	it('a ready app shows no banner', async () => {
		await mount();
		expect(hosts('home-connecting')).toHaveLength(0);
		expect(hosts('home-snapshot-card')).toHaveLength(0);
	});
});
