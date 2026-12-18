/**
 * profile-lazy.js — the runtime half of the noble wrapper modules metro.profile.js generates in a
 * VT_PROFILE=1 bundle. Each wrapper is evaluated whenever its importer loads (polyfills included),
 * which can be before the profiler installs, so the timing is decided at CALL time: with
 * globalThis.__VT_PROFILER__ present a call runs as a leaf of its crypto category, otherwise it is the
 * original call. Results, `this` and errors are the original's. BYTE-IDENTICAL in both apps.
 */
const profiler = () => globalThis.__VT_PROFILER__;

function copyStatics(from, to) {
	for (const key of Reflect.ownKeys(from)) {
		if (key === 'name' || key === 'length' || key === 'prototype' || key === 'arguments' || key === 'caller') continue;
		const d = Object.getOwnPropertyDescriptor(from, key);
		if (d) {
			try {
				Object.defineProperty(to, key, d);
			} catch {
				// a non-copyable static stays behind
			}
		}
	}
}

export function lazyFn(fn, name, cat) {
	if (typeof fn !== 'function') return fn;
	const wrapped = function (...args) {
		const p = profiler();
		return p ? p.leaf(cat, fn, this, args, name) : fn.apply(this, args);
	};
	Object.defineProperty(wrapped, 'name', { value: fn.name || name, configurable: true });
	copyStatics(fn, wrapped);
	return wrapped;
}

/** A copy of a (frozen) object whose listed methods are lazy leaves. */
export function lazyObj(obj, prefix, methods) {
	if (obj === null || typeof obj !== 'object') return obj;
	const copy = Object.create(Object.getPrototypeOf(obj));
	for (const key of Reflect.ownKeys(obj)) {
		const d = Object.getOwnPropertyDescriptor(obj, key);
		if (!d) continue;
		const cat = typeof key === 'string' ? methods[key] : undefined;
		if (cat && typeof d.value === 'function') Object.defineProperty(copy, key, { ...d, value: lazyFn(d.value, `${prefix}.${key}`, cat) });
		else Object.defineProperty(copy, key, d);
	}
	return Object.isFrozen(obj) ? Object.freeze(copy) : copy;
}

/** A cipher factory whose ciphers' encrypt/decrypt are data-cipher leaves (crypto.encrypt.data / crypto.decrypt.data). */
export function lazyCipher(factory, name) {
	if (typeof factory !== 'function') return factory;
	const wrapped = function (...args) {
		const cipher = factory.apply(this, args);
		if (!profiler() || cipher === null || typeof cipher !== 'object') return cipher;
		const out = Object.isFrozen(cipher) ? { ...cipher } : cipher;
		try {
			for (const m of ['encrypt', 'decrypt']) {
				if (typeof cipher[m] === 'function') out[m] = lazyFn(cipher[m].bind(cipher), `${name}.${m}`, `crypto.${m}.data`);
			}
		} catch {
			return cipher;
		}
		return out;
	};
	Object.defineProperty(wrapped, 'name', { value: factory.name || name, configurable: true });
	copyStatics(factory, wrapped);
	return wrapped;
}
