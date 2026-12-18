/**
 * device-signing-session-abi.gate.test.ts — the officer prompt-batching ABI (`signWithDeviceKeySession`,
 * `endDeviceSigningSession`) must agree across the codegen spec (TS), the Kotlin TurboModule, the Swift
 * `@objc(...)` selectors and the ObjC `RCT_EXTERN_METHOD` externs, and the native contract the JS side relies on
 * must hold in the source:
 *  - Swift reuses a retained context only for the SAME session id and key, skips the evaluation only then, and
 *    drops the context on failure, on another session id, at its time cap, and on end;
 *  - Kotlin keeps one prompt per call (it delegates to `signWithDeviceKey`: the per-use key cannot be reused).
 *
 * The native code is UNCOMPILED (no Xcode or Gradle run); this gate is the only check that the four layers line up.
 * A Swift/ObjC selector mismatch is an "unrecognized selector" crash on first call, not a compile error.
 * Extraction runs on comment-stripped text; the comparator is pure so the planted-mismatch tests prove it can fail.
 */

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function strip(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\//g, (b) => b.replace(/[^\n]/g, ' ')).replace(/\/\/.*$/gm, '');
}

const PKG = join(resolve(__dirname, '..', '..', '..', '..', '..'), 'packages', 'attestation-native');
const KT = join(PKG, 'android', 'src', 'main', 'java', 'org', 'votetorrent', 'attestationnative');

interface Texts {
	spec: string;
	kotlinModule: string;
	swift: string;
	objc: string;
}

function load(): Texts {
	const r = (p: string) => strip(readFileSync(p, 'utf8'));
	return {
		spec: r(join(PKG, 'src', 'specs', 'NativeAttestation.ts')),
		kotlinModule: r(join(KT, 'AttestationNativeModule.kt')),
		swift: r(join(PKG, 'ios', 'AttestationNativeModule.swift')),
		objc: r(join(PKG, 'ios', 'AttestationNative.m')),
	};
}

const METHODS = ['signWithDeviceKeySession', 'endDeviceSigningSession'] as const;
type Method = (typeof METHODS)[number];

const EXPECTED_PARAMS: Record<Method, string[]> = {
	signWithDeviceKeySession: ['keyAlias', 'digestBase64', 'promptTitle', 'promptSubtitle', 'promptNegativeButton', 'sessionId'],
	endDeviceSigningSession: ['sessionId'],
};

const names = (raw: string) =>
	raw
		.split(',')
		.map((p) => p.trim())
		.filter((p) => p.length > 0)
		.map((p) => p.split(':')[0]!.trim());

function specParams(t: Texts, m: Method): string[] | undefined {
	const x = new RegExp(`\\b${m}\\(([\\s\\S]*?)\\):\\s*Promise<Object>`).exec(t.spec);
	return x ? names(x[1]!) : undefined;
}

function kotlinParams(t: Texts, m: Method): string[] | undefined {
	const x = new RegExp(`override fun ${m}\\(([\\s\\S]*?)\\)\\s*\\{`).exec(t.kotlinModule);
	return x ? names(x[1]!).filter((n) => n !== 'promise') : undefined;
}

function swiftSelector(t: Texts, m: Method): string | undefined {
	return new RegExp(`@objc\\((${m}:[A-Za-z0-9:]*)\\)`).exec(t.swift)?.[1];
}

function objcSelector(t: Texts, m: Method): string | undefined {
	const x = new RegExp(`RCT_EXTERN_METHOD\\(${m}:([\\s\\S]*?)\\)\\s*(?:\\n|$)`).exec(t.objc);
	if (!x) return undefined;
	const labels = [...`${m}:${x[1]}`.matchAll(/([A-Za-z0-9]+):\(/g)].map((g) => g[1]);
	return `${m}:${labels.slice(1).map((l) => `${l}:`).join('')}`;
}

function expectedSelector(m: Method): string {
	return `${m}:${EXPECTED_PARAMS[m].slice(1).map((p) => `${p}:`).join('')}resolver:rejecter:`;
}

/** Brace-balanced body of the first function whose header matches `header`. */
function body(text: string, header: RegExp): string | undefined {
	const at = text.search(header);
	if (at < 0) return undefined;
	const open = text.indexOf('{', at);
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === '{') depth++;
		else if (text[i] === '}' && --depth === 0) return text.slice(open, i + 1);
	}
	return undefined;
}

/** Pure comparator: every mismatch as a line. */
export function abiMismatches(t: Texts): string[] {
	const out: string[] = [];
	for (const m of METHODS) {
		const want = EXPECTED_PARAMS[m].join(',');
		if (specParams(t, m)?.join(',') !== want) out.push(`spec ${m}: ${specParams(t, m)?.join(',')} != ${want}`);
		if (kotlinParams(t, m)?.join(',') !== want) out.push(`kotlin ${m}: ${kotlinParams(t, m)?.join(',')} != ${want}`);
		if (swiftSelector(t, m) !== expectedSelector(m)) out.push(`swift ${m}: ${swiftSelector(t, m)} != ${expectedSelector(m)}`);
		if (objcSelector(t, m) !== expectedSelector(m)) out.push(`objc ${m}: ${objcSelector(t, m)} != ${expectedSelector(m)}`);
	}

	// Kotlin: one prompt per call, by delegation to the plain sign (the per-use key cannot be reused).
	const ktSession = body(t.kotlinModule, /override fun signWithDeviceKeySession\(/);
	if (!ktSession || !/\bsignWithDeviceKey\(\s*keyAlias\s*,\s*digestBase64\s*,/.test(ktSession)) {
		out.push('kotlin signWithDeviceKeySession: does not delegate to signWithDeviceKey');
	}
	const ktEnd = body(t.kotlinModule, /override fun endDeviceSigningSession\(/);
	if (!ktEnd || !/putBoolean\(\s*"ended"\s*,\s*false\s*\)/.test(ktEnd)) out.push('kotlin endDeviceSigningSession: does not resolve ended=false');

	// Swift: reuse only for the same id and key, never past the cap; drop on mismatch, failure and end.
	const swSession = body(t.swift, /func signWithDeviceKeySession\(/);
	if (!swSession) {
		out.push('swift signWithDeviceKeySession: not found');
	} else {
		if (!/session\.id\s*==\s*sessionId\s*&&\s*session\.tag\s*==\s*deviceTag/.test(swSession)) out.push('swift: reuse is not bound to the session id and key');
		if (!/!session\.isExpired\(after:\s*Self\.signingSessionMaxSeconds\)/.test(swSession)) out.push('swift: reuse ignores the time cap');
		if (!/dropped\s*=\s*session[\s\S]*?signingSession\s*=\s*nil/.test(swSession)) out.push('swift: a mismatched session is not dropped');
		if (!/dropped\?\.context\.invalidate\(\)/.test(swSession)) out.push('swift: a dropped session is not invalidated');
		const rejectAt = swSession.indexOf('reject: {');
		if (rejectAt < 0 || !/ended\?\.context\.invalidate\(\)/.test(swSession.slice(rejectAt))) out.push('swift: a failed session sign does not invalidate the session');
		if (!/result\["sessionRetained"\]\s*=\s*true/.test(swSession)) out.push('swift: success does not report sessionRetained');
		if (!swSession.includes('deviceKeyTag(for: keyAlias)')) out.push('swift: the session sign does not map the alias through deviceKeyTag');
	}
	const swEnd = body(t.swift, /func endDeviceSigningSession\(/);
	if (!swEnd || !/session\?\.context\.invalidate\(\)/.test(swEnd)) out.push('swift endDeviceSigningSession: does not invalidate the context');
	const cap = /signingSessionMaxSeconds:\s*UInt64\s*=\s*(\d+)/.exec(t.swift)?.[1];
	if (cap === undefined || Number(cap) > 120) out.push(`swift: session cap ${cap} is missing or above 120 s`);
	const signWith = body(t.swift, /private func signWith\(/);
	if (!signWith) {
		out.push('swift signWith: not found');
	} else {
		// The evaluation is skipped ONLY for an already-evaluated session context.
		if (!/if\s+session\?\.evaluated\s*==\s*true\s*\{[\s\S]*?evaluation\.ok\s*=\s*true[\s\S]*?\}\s*else\s+if\s+let\s+access\s*=\s*signingAccessControl/.test(signWith)) {
			out.push('swift signWith: the evaluation skip is not limited to an evaluated session context');
		}
		if (!/pending\.context\.evaluateAccessControl\(/.test(signWith)) out.push('swift signWith: no longer evaluates the access control');
	}
	// The plain sign never brings a session.
	const plain = body(t.swift, /func signWithDeviceKey\(/);
	if (!plain || /session:/.test(plain)) out.push('swift signWithDeviceKey: passes a session');
	return out;
}

describe('device signing session native ABI gate', () => {
	it('spec, Kotlin, Swift and ObjC agree, and the native session contract holds in the source', () => {
		expect(abiMismatches(load())).toEqual([]);
	});

	/** A planted edit that must apply exactly once, or the self-test would prove nothing. */
	function mutate(text: string, from: string, to: string): string {
		expect(text.split(from).length - 1).toBe(1);
		return text.replace(from, to);
	}

	it('self-test: a renamed ObjC label and a dropped Kotlin parameter are caught', () => {
		const t = load();
		const objc = mutate(t.objc, '                  sessionId:(NSString *)sessionId\n                  resolver:', '                  session:(NSString *)sessionId\n                  resolver:');
		expect(abiMismatches({ ...t, objc })).not.toEqual([]);
		const kotlinModule = mutate(t.kotlinModule, '\t\tsessionId: String,\n\t\tpromise: Promise,', '\t\tpromise: Promise,');
		expect(abiMismatches({ ...t, kotlinModule })).not.toEqual([]);
	});

	it('self-test: reuse unbound from the session id, the cap ignored, or the evaluation always skipped are caught', () => {
		const t = load();
		expect(abiMismatches({ ...t, swift: mutate(t.swift, 'session.id == sessionId && session.tag == deviceTag', 'session.tag == deviceTag') })).not.toEqual([]);
		expect(abiMismatches({ ...t, swift: mutate(t.swift, '&& !session.isExpired(after: Self.signingSessionMaxSeconds)', '') })).not.toEqual([]);
		expect(abiMismatches({ ...t, swift: mutate(t.swift, 'if session?.evaluated == true {', 'if true {') })).not.toEqual([]);
		expect(abiMismatches({ ...t, swift: mutate(t.swift, 'signingSessionMaxSeconds: UInt64 = 120', 'signingSessionMaxSeconds: UInt64 = 3600') })).not.toEqual([]);
	});

	it('self-test: a Kotlin session sign that stops delegating is caught', () => {
		const t = load();
		const kotlinModule = mutate(
			t.kotlinModule,
			'signWithDeviceKey(keyAlias, digestBase64, promptTitle, promptSubtitle, promptNegativeButton, promise)',
			'promise.resolve(null)',
		);
		expect(abiMismatches({ ...t, kotlinModule })).not.toEqual([]);
	});
});
