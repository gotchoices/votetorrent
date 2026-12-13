/**
 * Skeleton — placeholder blocks shown while a screen's first read is in flight. A block keeps the
 * footprint of the content it stands in for, so nothing jumps when the real content lands.
 *
 * `SkeletonGroup` owns the single pulse (one native-driver opacity loop for every block inside it,
 * so the blocks breathe in unison) and announces ONE "loading" state to screen readers instead of
 * one per block. With Reduce Motion on, the pulse is skipped and the blocks stay at rest.
 * Colors and radii come from the theme only (a low-alpha tint of `colors.text`).
 */
import React, {createContext, useContext, useEffect, useMemo, useRef, useState} from 'react';
import {AccessibilityInfo, Animated, Easing, StyleSheet, Text, View} from 'react-native';
import type {DimensionValue, StyleProp, TextStyle, ViewStyle} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';

// Blocks are the theme's text color at low alpha, so they read on a white card AND on the page
// background in both themes (the old `progressTrack` grey at partial opacity vanished on #fbfbfb).
const TINT = 0.18;
// Android reads a text colour of integer 0 (`'transparent'`, `rgba(0,0,0,0)`) as "unset" and draws
// the glyphs in the default black. Zero-alpha WHITE is a non-zero integer, so it stays invisible.
export const INVISIBLE = 'rgba(255, 255, 255, 0)';
// Placeholders are announced once, by `SkeletonGroup`; their parts stay out of the a11y tree.
const HIDE_FROM_A11Y = {importantForAccessibility: 'no-hide-descendants' as const, accessibilityElementsHidden: true};
const PULSE_LOW = 0.65;
const PULSE_MS = 900;

const PulseContext = createContext<Animated.Value | null>(null);

export function SkeletonGroup({
	label,
	testID,
	style,
	children,
}: {
	/** Spoken once for the whole group (e.g. t('common:loading')). */
	label: string;
	testID?: string;
	style?: StyleProp<ViewStyle>;
	children: React.ReactNode;
}) {
	const pulse = useRef(new Animated.Value(1)).current;

	useEffect(() => {
		let loop: Animated.CompositeAnimation | null = null;
		let live = true;
		Promise.resolve(AccessibilityInfo.isReduceMotionEnabled?.())
			.catch(() => false)
			.then(reduced => {
				if (!live || reduced) return;
				loop = Animated.loop(
					Animated.sequence([
						Animated.timing(pulse, {toValue: PULSE_LOW, duration: PULSE_MS, easing: Easing.inOut(Easing.ease), useNativeDriver: true}),
						Animated.timing(pulse, {toValue: 1, duration: PULSE_MS, easing: Easing.inOut(Easing.ease), useNativeDriver: true}),
					]),
				);
				loop.start();
			});
		return () => {
			live = false;
			loop?.stop();
		};
	}, [pulse]);

	return (
		<PulseContext.Provider value={pulse}>
			<View
				testID={testID}
				style={style}
				accessible
				accessibilityRole="progressbar"
				accessibilityLabel={label}
				accessibilityState={{busy: true}}
				importantForAccessibility="yes">
				{children}
			</View>
		</PulseContext.Provider>
	);
}

export function Skeleton({
	width = '100%',
	height,
	radius,
	style,
	testID,
}: {
	width?: DimensionValue;
	height: number;
	/** Defaults to the small radius; pass `radii.pill` / `radii.lg` for pills and card-sized blocks. */
	radius?: number;
	style?: StyleProp<ViewStyle>;
	testID?: string;
}) {
	const {colors, radii} = useTheme() as ExtendedTheme;
	const pulse = useContext(PulseContext);
	const opacity = useMemo(() => (pulse ? Animated.multiply(pulse, TINT) : TINT), [pulse]);

	return (
		<Animated.View
			testID={testID}
			importantForAccessibility="no-hide-descendants"
			accessibilityElementsHidden
			style={[
				{width, height, borderRadius: radius ?? radii.sm, backgroundColor: colors.text, opacity},
				style,
			]}
		/>
	);
}

const MARGIN_KEYS = ['margin', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight', 'marginHorizontal', 'marginVertical', 'marginStart', 'marginEnd'] as const;

/**
 * A text-shaped block that occupies EXACTLY the box the real `<Text>` would: it renders `sample` in
 * the caller's own text style, invisibly, and paints the tint over it. Same font, size, line height
 * and wrapping as the real text, so every position and height below it is pixel-identical. Pass the
 * real string when it is fixed copy (stage titles, button labels) and the box is exact in width too;
 * pass a stand-in of typical length for content that is not known until the read lands.
 *
 * Margins and `position`/offsets in `style` go on the wrapper (so the tint never covers them); the
 * tint is inset by the line box's leading so it reads as a line of text, not a slab.
 */
export function SkeletonText({
	sample,
	style,
	numberOfLines,
	maxFontSizeMultiplier,
	testID,
	children,
}: {
	sample: string;
	/** Rich content laid out instead of `sample` (e.g. text with an inline icon, as the real text has). */
	children?: React.ReactNode;
	style: TextStyle;
	numberOfLines?: number;
	/** Pass the real text's own cap, if it has one, so font scaling sizes both alike. */
	maxFontSizeMultiplier?: number;
	testID?: string;
}) {
	const {colors, radii} = useTheme() as ExtendedTheme;
	const pulse = useContext(PulseContext);
	const opacity = useMemo(() => (pulse ? Animated.multiply(pulse, TINT) : TINT), [pulse]);
	const [lines, setLines] = useState<Array<{x: number; y: number; width: number; height: number}>>([]);

	const flat = (StyleSheet.flatten(style) ?? {}) as TextStyle;
	// The wrapper takes the parent's own alignment exactly as the real <Text> would (stretched in a
	// column, centred in a centred row), so it IS the real text's box; margins and offsets live on it.
	const wrapper: ViewStyle = {};
	const text: TextStyle = {};
	for (const [key, value] of Object.entries(flat)) {
		if ((MARGIN_KEYS as readonly string[]).includes(key) || ['position', 'top', 'bottom', 'left', 'right', 'alignSelf', 'flex', 'flexShrink', 'flexGrow'].includes(key)) {
			(wrapper as Record<string, unknown>)[key] = value;
		} else {
			(text as Record<string, unknown>)[key] = value;
		}
	}
	const fontSize = text.fontSize ?? 16;
	const inset = (line: {height: number}) => Math.max(0, Math.round((line.height - fontSize) / 2));

	return (
		<View style={wrapper} {...HIDE_FROM_A11Y}>
			{/* The testID sits on the Text, a text node like the real one, so it lays out and rounds to
			    the pixel grid exactly as the real text does. */}
			<Text
				testID={testID}
				style={[text, {color: INVISIBLE}]}
				numberOfLines={numberOfLines}
				maxFontSizeMultiplier={maxFontSizeMultiplier}
				onTextLayout={event => setLines(event.nativeEvent.lines.map(({x, y, width, height}) => ({x, y, width, height})))}>
				{children ?? sample}
			</Text>
			{/* One bar per laid-out line, at that line's own position and width. */}
			{lines.map((line, index) => (
				<Animated.View
					key={index}
					style={{
						position: 'absolute',
						left: line.x,
						top: line.y + inset(line),
						width: line.width,
						height: line.height - 2 * inset(line),
						borderRadius: radii.sm,
						backgroundColor: colors.text,
						opacity,
					}}
				/>
			))}
		</View>
	);
}

/**
 * A tinted shape whose size comes from its children laid out in the caller's real style (e.g. a
 * button's own padding/minHeight/border around its invisible label), so the block is exactly the
 * real control's box.
 */
export function SkeletonFill({style, radius, children, testID}: {style: StyleProp<ViewStyle>; radius?: number; children?: React.ReactNode; testID?: string}) {
	const {colors, radii} = useTheme() as ExtendedTheme;
	const pulse = useContext(PulseContext);
	const opacity = useMemo(() => (pulse ? Animated.multiply(pulse, TINT) : TINT), [pulse]);
	return (
		<View testID={testID} style={style} {...HIDE_FROM_A11Y}>
			{children}
			<Animated.View style={[StyleSheet.absoluteFill, {borderRadius: radius ?? radii.sm, backgroundColor: colors.text, opacity}]} />
		</View>
	);
}

/** Invisible text in the real style: it only sizes its parent (see `SkeletonFill`). */
export function GhostText({sample, style, numberOfLines, maxFontSizeMultiplier}: {sample: string; style: StyleProp<TextStyle>; numberOfLines?: number; maxFontSizeMultiplier?: number}) {
	return (
		<Text style={[style, {color: INVISIBLE, textDecorationLine: 'none'}]} numberOfLines={numberOfLines} maxFontSizeMultiplier={maxFontSizeMultiplier}>
			{sample}
		</Text>
	);
}
