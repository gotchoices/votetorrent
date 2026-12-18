/**
 * @jest-environment node
 *
 * Guards the Android theme setting that keeps React Native text from losing a line.
 *
 * 2026-12-08, Samsung Galaxy A08 (Android 17): the Authority's "JOIN A NETWORK" button
 * showed only "JOIN A", with a wide gap where the rest should be. React Native 0.87 measures text by
 * advance widths, but from Android 15 a TextView in an app that targets SDK 35 or higher breaks
 * lines by glyph bounds (useBoundsForWidth). A line whose glyphs reach past their advances no longer
 * fits the measured box, so the TextView wraps it and the extra line is clipped. The Redmi 8
 * (Android 10) never had bounds-based breaking and drew the label whole. The Voter runs the same
 * React Native and targets the same SDK, so it carries the same theme fix and this same guard.
 *
 * The fix is native: AppTheme points android:textViewStyle at a style that sets
 * android:useBoundsForWidth to false. No JS render test can see it, so this test reads the files as
 * text. The real proof is the Voter's buttons drawing whole on the A08.
 */
import * as fs from "fs";
import * as path from "path";

const APP_DIR = path.resolve(__dirname, "..");
const STYLES = "android/app/src/main/res/values/styles.xml";
const MANIFEST = "android/app/src/main/AndroidManifest.xml";
const BUILD_GRADLE = "android/build.gradle";

const read = (rel: string) => fs.readFileSync(path.join(APP_DIR, rel), "utf8");
const stripXmlComments = (s: string) => s.replace(/<!--[\s\S]*?-->/g, "");

/** The body of `<style name="…" …>…</style>`, with its opening-tag attributes. */
function style(xml: string, name: string): { attrs: string; body: string } | undefined {
	const m = new RegExp(`<style\\s+name="${name.replace(/\./g, "\\.")}"([^>]*)>([\\s\\S]*?)</style>`).exec(xml);
	return m ? { attrs: m[1], body: m[2] } : undefined;
}

/** The text of `<item name="…" …>value</item>` in a style body. */
function item(body: string, name: string): string | undefined {
	return new RegExp(`<item\\s+name="${name}"[^>]*>([^<]*)</item>`).exec(body)?.[1].trim();
}

describe("Android text: drawn lines match React Native's measured width", () => {
	const xml = () => stripXmlComments(read(STYLES));

	it("the app targets SDK 35+, where TextView would otherwise break lines by glyph bounds", () => {
		// If this ever drops below 35 the setting is moot, not wrong; the test says so instead of passing silently.
		const target = Number(/targetSdkVersion\s*=\s*(\d+)/.exec(read(BUILD_GRADLE))?.[1]);
		expect(target).toBeGreaterThanOrEqual(35);
	});

	it("the application uses AppTheme", () => {
		expect(stripXmlComments(read(MANIFEST))).toMatch(/<application\b[^>]*android:theme="@style\/AppTheme"/);
	});

	it("AppTheme sends every TextView to AppTextView", () => {
		const appTheme = style(xml(), "AppTheme");
		expect(appTheme).toBeDefined();
		expect(item(appTheme!.body, "android:textViewStyle")).toBe("@style/AppTextView");
	});

	it("AppTextView turns off bounds-based line breaking and keeps AppCompat's default TextView style", () => {
		const s = style(xml(), "AppTextView");
		expect(s).toBeDefined();
		expect(s!.attrs).toMatch(/parent="Widget\.AppCompat\.TextView"/);
		expect(item(s!.body, "android:useBoundsForWidth")).toBe("false");
	});
});
