/**
 * Unit tests for NetworkHeader's title: the open network's name when given, the `networkName`
 * copy otherwise. Presentational — no provider, mirrors RegistrationCard.test.tsx.
 */
import React from 'react';
import renderer from 'react-test-renderer';
import {Text} from 'react-native';
import {ThemeProvider} from '@react-navigation/native';
import {SafeAreaProvider} from 'react-native-safe-area-context';
import {NetworkHeader} from '../NetworkHeader';
import {lightTheme} from '../../theme/themes';
import '../../i18n'; // initializes the global i18next instance useTranslation() reads from

function renderTitle(networkName?: string): string {
	let tr!: renderer.ReactTestRenderer;
	renderer.act(() => {
		tr = renderer.create(
			<SafeAreaProvider initialMetrics={{frame: {x: 0, y: 0, width: 390, height: 844}, insets: {top: 0, left: 0, right: 0, bottom: 0}}}>
				<ThemeProvider value={lightTheme}>
					<NetworkHeader networkName={networkName} />
				</ThemeProvider>
			</SafeAreaProvider>,
		);
	});
	return JSON.stringify(tr.root.findByProps({testID: 'network-header-title'}).findAllByType(Text)[0]!.props.children);
}

function renderHeader(props: {onPressNetwork?: () => void; onPressBell?: () => void}): renderer.ReactTestRenderer {
	let tr!: renderer.ReactTestRenderer;
	renderer.act(() => {
		tr = renderer.create(
			<SafeAreaProvider initialMetrics={{frame: {x: 0, y: 0, width: 390, height: 844}, insets: {top: 0, left: 0, right: 0, bottom: 0}}}>
				<ThemeProvider value={lightTheme}>
					<NetworkHeader networkName="Lean Network" {...props} />
				</ThemeProvider>
			</SafeAreaProvider>,
		);
	});
	return tr;
}
const byId = (tr: renderer.ReactTestRenderer, testID: string) => tr.root.findAll(n => n.props.testID === testID && typeof n.type !== 'string');

describe('NetworkHeader', () => {
	it('offers no bell and no menu chevron when nothing is wired to them', () => {
		const tr = renderHeader({});
		expect(byId(tr, 'network-header-bell')).toHaveLength(0);
		const title = byId(tr, 'network-header-title')[0]!;
		expect(title.props.accessibilityRole).toBe('header');
		expect(title.props.disabled).toBe(true);
		expect(tr.root.findAll(n => n.props.name === 'chevron-down')).toHaveLength(0);
	});

	it('shows the bell and the chevron as buttons when handlers are given', () => {
		const onPressNetwork = jest.fn();
		const onPressBell = jest.fn();
		const tr = renderHeader({onPressNetwork, onPressBell});
		const title = byId(tr, 'network-header-title')[0]!;
		expect(title.props.accessibilityRole).toBe('button');
		title.props.onPress();
		byId(tr, 'network-header-bell')[0]!.props.onPress();
		expect(onPressNetwork).toHaveBeenCalledTimes(1);
		expect(onPressBell).toHaveBeenCalledTimes(1);
		expect(tr.root.findAll(n => n.props.name === 'chevron-down').length).toBeGreaterThan(0);
	});

	it("shows the open network's name", () => {
		expect(renderTitle('Lean Network')).toBe('"Lean Network"');
	});

	it('falls back to the common network name when none is open', () => {
		expect(renderTitle()).toBe('"No network joined"');
	});
});
