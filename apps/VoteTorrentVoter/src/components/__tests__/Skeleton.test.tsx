/**
 * Skeleton primitives and the component placeholders built on them. The placeholders' geometry was
 * checked against the loaded screens on a device (uiautomator bounds); these tests pin the contracts
 * that make that hold: invisible text in the REAL text style sizes each block, one bar per laid-out
 * line, one busy announcement per group, and each placeholder draws the real component's rows.
 */
import React from 'react';
import renderer from 'react-test-renderer';
import {AccessibilityInfo, Text} from 'react-native';
import {ThemeProvider} from '@react-navigation/native';
import {INVISIBLE, SkeletonFill, SkeletonGroup, SkeletonText} from '../Skeleton';
import {TimelineRailSkeleton} from '../TimelineRail';
import {ElectionCardSkeleton} from '../ElectionCard';
import {lightTheme} from '../../theme/themes';
import i18n from '../../i18n';

function render(children: React.ReactNode) {
	let tr!: renderer.ReactTestRenderer;
	renderer.act(() => {
		tr = renderer.create(<ThemeProvider value={lightTheme}>{children}</ThemeProvider>);
	});
	return tr;
}

function host(tr: renderer.ReactTestRenderer, id: string) {
	return tr.root.findAll(n => n.props.testID === id && typeof n.type === 'string')[0];
}

const textStyle = {fontSize: 16, lineHeight: 22, marginTop: 8};

describe('SkeletonGroup', () => {
	it('announces one busy progressbar with the given label', () => {
		const tr = render(
			<SkeletonGroup testID="g" label="Loading">
				<SkeletonText sample="x" style={textStyle} />
			</SkeletonGroup>,
		);
		const g = host(tr, 'g');
		expect(g.props.accessibilityLabel).toBe('Loading');
		expect(g.props.accessibilityRole).toBe('progressbar');
		expect(g.props.accessibilityState).toEqual({busy: true});
		tr.unmount();
	});

	it('does not crash with Reduce Motion on', async () => {
		jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
		const tr = render(
			<SkeletonGroup label="x">
				<SkeletonText sample="x" style={textStyle} />
			</SkeletonGroup>,
		);
		await renderer.act(async () => {});
		tr.unmount();
	});
});

describe('SkeletonText', () => {
	it('lays out the sample invisibly in the real text style, margins on the wrapper', () => {
		const tr = render(<SkeletonText testID="t" sample="Registration Ends" style={textStyle} />);
		const text = host(tr, 't');
		expect(text.props.children).toBe('Registration Ends');
		const flat = [text.props.style].flat(2);
		expect(flat).toEqual(expect.arrayContaining([expect.objectContaining({fontSize: 16, lineHeight: 22}), expect.objectContaining({color: INVISIBLE})]));
		// The margin is the wrapper's, never the text's, so the tint cannot cover it.
		expect(flat.some(s => s && 'marginTop' in s)).toBe(false);
		tr.unmount();
	});

	it('the invisible colour is a non-zero integer colour (Android reads 0 as "unset" and draws black)', () => {
		expect(INVISIBLE).not.toBe('transparent');
		expect(INVISIBLE).not.toBe('rgba(0, 0, 0, 0)');
		expect(INVISIBLE).toMatch(/rgba\(255, 255, 255, 0\)/);
	});

	it('draws one bar per laid-out line, at that line’s own x and width', () => {
		const tr = render(<SkeletonText testID="t" sample="two lines" style={textStyle} />);
		const text = tr.root.findByType(Text);
		renderer.act(() => {
			text.props.onTextLayout({
				nativeEvent: {
					lines: [
						{x: 0, y: 0, width: 120, height: 22, text: 'two', ascender: 0, descender: 0, capHeight: 0, xHeight: 0},
						{x: 0, y: 22, width: 60, height: 22, text: 'lines', ascender: 0, descender: 0, capHeight: 0, xHeight: 0},
					],
				},
			});
		});
		const bars = tr.root.findAll(n => typeof n.type !== 'string' && n.props.style && [n.props.style].flat().some((s: {position?: string}) => s?.position === 'absolute'));
		const geometry = bars.map(b => {
			const s = [b.props.style].flat().find((x: {width?: number}) => x && 'width' in x) as {left: number; top: number; width: number};
			return {left: s.left, top: s.top, width: s.width};
		});
		// Inset by the leading: (22 - 16) / 2 = 3.
		expect(geometry).toEqual(expect.arrayContaining([{left: 0, top: 3, width: 120}, {left: 0, top: 25, width: 60}]));
		tr.unmount();
	});
});

describe('SkeletonFill', () => {
	it('keeps the caller’s style (so its size is the real control’s) and overlays the tint', () => {
		const tr = render(
			<SkeletonFill testID="f" style={{minHeight: 44, paddingHorizontal: 24}}>
				<Text>label</Text>
			</SkeletonFill>,
		);
		const f = host(tr, 'f');
		expect([f.props.style].flat()).toEqual(expect.arrayContaining([expect.objectContaining({minHeight: 44, paddingHorizontal: 24})]));
		tr.unmount();
	});
});

describe('component placeholders', () => {
	it('the Timeline rail placeholder shows the first five stages with their real titles', () => {
		const tr = render(<TimelineRailSkeleton />);
		const titles = tr.root.findAll(n => typeof n.props.testID === 'string' && n.props.testID.startsWith('timeline-row-skeleton-title-') && typeof n.type === 'string');
		expect(titles.map(n => n.props.testID)).toEqual([
			'timeline-row-skeleton-title-registrationEnds',
			'timeline-row-skeleton-title-ballotsFinal',
			'timeline-row-skeleton-title-votingStarts',
			'timeline-row-skeleton-title-accruingVotes',
			'timeline-row-skeleton-title-hashingVotes',
		]);
		expect(titles[0].props.children).toBe(i18n.t('stage.registrationEnds.title', {ns: 'timeline'}));
		// The upcoming-election actions come from the real builder, so the cards keep their height.
		expect(host(tr, 'timeline-row-skeleton-edit-registration-registrationEnds')).toBeTruthy();
		expect(host(tr, 'timeline-row-skeleton-preview-ballot-votingStarts')).toBeTruthy();
		tr.unmount();
	});

	it('the Home card placeholder draws the given election’s state rows', () => {
		const target = new Date(Date.now() + 10 * 86_400_000).toISOString();
		const upcoming = render(<ElectionCardSkeleton election={{id: 'e', title: 'Spring Election', lifecycleState: 'Upcoming', countdownTarget: target}} />);
		expect(host(upcoming, 'election-card-skeleton-title').props.children).toBe('Spring Election');
		expect(host(upcoming, 'countdown-skeleton')).toBeTruthy();
		upcoming.unmount();

		const complete = render(<ElectionCardSkeleton election={{id: 'e', title: 'Spring Election', lifecycleState: 'Complete'}} />);
		expect(complete.root.findAll(n => n.props.testID === 'countdown-skeleton')).toHaveLength(0);
		complete.unmount();
	});
});
