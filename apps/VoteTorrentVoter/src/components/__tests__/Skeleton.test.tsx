/** Skeleton primitives: one announced busy group, theme-only colors, no crash with Reduce Motion on. */
import React from 'react';
import renderer from 'react-test-renderer';
import {AccessibilityInfo} from 'react-native';
import {ThemeProvider} from '@react-navigation/native';
import {ElectionCardSkeleton, KeyholderRowSkeleton, Skeleton, SkeletonGroup, TimelineRowSkeleton} from '../Skeleton';
import {lightTheme} from '../../theme/themes';

function host(tr: renderer.ReactTestRenderer, id: string) {
	return tr.root.findAll(n => n.props.testID === id && typeof n.type === 'string')[0];
}

function render(children: React.ReactNode) {
	let tr!: renderer.ReactTestRenderer;
	renderer.act(() => {
		tr = renderer.create(<ThemeProvider value={lightTheme}>{children}</ThemeProvider>);
	});
	return tr;
}

describe('Skeleton', () => {
	it('announces one busy progressbar with the given label', () => {
		const tr = render(
			<SkeletonGroup testID="g" label="Loading">
				<ElectionCardSkeleton />
				<TimelineRowSkeleton />
				<KeyholderRowSkeleton />
			</SkeletonGroup>,
		);
		const g = host(tr, 'g');
		expect(g.props.accessibilityLabel).toBe('Loading');
		expect(g.props.accessibilityRole).toBe('progressbar');
		expect(g.props.accessibilityState).toEqual({busy: true});
		tr.unmount();
	});

	it('uses the theme track color and keeps the requested footprint', () => {
		const tr = render(<Skeleton testID="b" width={120} height={20} />);
		const style = [host(tr, 'b').props.style].flat(2);
		expect(style).toEqual(expect.arrayContaining([expect.objectContaining({width: 120, height: 20, backgroundColor: lightTheme.colors.progressTrack})]));
		tr.unmount();
	});

	it('renders without a group (static, full opacity) and with Reduce Motion on', async () => {
		jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
		const tr = render(
			<SkeletonGroup label="x">
				<Skeleton height={8} />
			</SkeletonGroup>,
		);
		await renderer.act(async () => {});
		tr.unmount();
		const solo = render(<Skeleton height={8} testID="solo" />);
		expect(host(solo, 'solo')).toBeTruthy();
		solo.unmount();
	});
});
