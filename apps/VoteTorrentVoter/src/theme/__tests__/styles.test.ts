import { globalStyleDefs } from '../styles';

describe('globalStyles (theme/styles.ts)', () => {
	// D-16: footer values are byte-identical to Authority's globalStyles.footer
	// (copied/diffed from apps/VoteTorrentAuthority/src/theme/styles.ts, NOT
	// re-derived from Figma, because Figma cannot render the Android gesture bar).
	// 2026-12-28: the footer no longer casts a shadow (it is fixed to the edge, it does not float);
	// a top hairline separates it. Still the same values as Authority's footer.
	it('footer deep-equals the byte-identical Authority values', () => {
		expect(globalStyleDefs.footer).toEqual({
			paddingVertical: 16,
			paddingHorizontal: 16,
			borderTopWidth: 1,
			borderTopColor: 'rgba(128, 128, 128, 0.22)',
		});
	});

	// cardSurface geometry (border radius + padding + margins) is platform-independent.
	it('cardSurface has rounded-corner card geometry', () => {
		expect(globalStyleDefs.cardSurface).toMatchObject({
			borderRadius: 12,
			paddingVertical: 16,
			paddingHorizontal: 16,
			marginVertical: 6,
			marginHorizontal: 0,
		});
	});

	// The shadow uses the CSS-like `boxShadow` prop (RN 0.78 + New Architecture honors it on BOTH
	// platforms), producing a soft, rounded, blended shadow that follows the corners — unlike Android
	// `elevation`, which reads as a hard rectangular strip (see styles.ts). Assert a non-empty
	// boxShadow exists without coupling the test to its exact offset/blur/alpha values.
	// 2026-12-28: a card lies in the page, so it has NO shadow; a hairline border marks its edge.
	// Shadows are kept only for surfaces that float (dialog, toast, menu).
	it('cardSurface has a hairline border and no shadow', () => {
		const cs = globalStyleDefs.cardSurface as Record<string, unknown>;
		expect(cs.borderWidth).toBe(1);
		expect(typeof cs.borderColor).toBe('string');
		expect(cs.boxShadow).toBeUndefined();
		expect(cs.elevation).toBeUndefined();
		expect(cs.shadowOpacity).toBeUndefined();
	});

	it('exposes the shared-shell keys ported from Authority', () => {
		expect(globalStyleDefs).toHaveProperty('content');
		expect(globalStyleDefs).toHaveProperty('container');
		expect(globalStyleDefs).toHaveProperty('section');
		expect(globalStyleDefs).toHaveProperty('sectionTitle');
		expect(globalStyleDefs).toHaveProperty('footerButtonsContainer');
	});
});
