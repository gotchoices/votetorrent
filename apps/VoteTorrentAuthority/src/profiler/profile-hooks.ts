// The app's few touch points with the on-device profiler. Each is the identity when the profiler is
// not installed (every normal build), so call sites stay unconditional. BYTE-IDENTICAL in both apps.

interface ProfilerHandle {
  step<T>(step: string, fn: () => T): T;
  wrapLeaves<T extends object>(obj: T, prefix: string, methods: Record<string, string>): T;
}

const profiler = (): ProfilerHandle | undefined =>
  (globalThis as { __VT_PROFILER__?: ProfilerHandle }).__VT_PROFILER__;

/**
 * Runs `fn` as the named step (a root, or a span of an already open step). `step` must fit the device
 * profiler's name guard (lowercase letters, digits, space, `.` and `-`; no `:` or brackets) or the trace
 * records it as the generic `<role>.step`. workflows test/profiler/device-app-step-names.spec.ts checks it.
 */
export function profileStep<T>(step: string, fn: () => T): T {
  const p = profiler();
  if (p === undefined) return fn();
  return p.step(step, fn);
}

/** The Noise link crypto, its frame encrypt/decrypt and handshake primitives timed as leaves. */
export function profileNoiseCrypto<T>(noiseCrypto: T): T {
  const p = profiler();
  if (p === undefined || noiseCrypto === null || typeof noiseCrypto !== 'object') return noiseCrypto;
  return p.wrapLeaves(noiseCrypto as unknown as object, 'noise', {
    chaCha20Poly1305Encrypt: 'crypto.encrypt',
    chaCha20Poly1305Decrypt: 'crypto.decrypt',
    hashSHA256: 'crypto.hash',
    getHKDF: 'crypto.kdf',
    generateX25519KeyPair: 'crypto.keygen',
    generateX25519KeyPairFromSeed: 'crypto.keygen',
    generateX25519SharedKey: 'crypto.ecdh',
  }) as unknown as T;
}
