// src/crypto/native-backends.ts — OpenSSL behind the pure-JS crypto seams, for any host that has a
// Node-style crypto module that takes Uint8Array inputs (Node's `node:crypto`).
//
// The `vt` CLI daemons installed nothing, so every signature CHECK, envelope seal and open ran in
// noble even though Node ships OpenSSL. Measured on Node 22 (2026-12-20, noble 2.2.0), per call:
// secp256k1 verify 1364 us vs 198 us, P-256 verify 2015 us vs 65 us, Ed25519 verify 1435 us vs
// 142 us, secp256k1 ECDH 2280 us vs 771 us. The risav.dev vt CLI made the same move (its ADR-0002,
// amendment of 17 December 2026) and cached verified signatures beside it.
//
// The one implementation for every host. The `vt` daemon passes Node's crypto (install-native.ts); the
// apps pass react-native-quick-crypto through a small Buffer adapter (polyfills/native-backends.js).
// Public keys become KeyObjects once (a bounded map), and ECDSA verdicts are remembered (a bounded map
// keyed by every input; a verdict is a pure function of them).
//
// Every native path must decide exactly as noble does, never more leniently: the plugin and the
// engine each run a self-check against noble before they install a backend, and the ECDSA member
// refuses, before OpenSSL sees anything, every input noble refuses and OpenSSL would accept (see
// `makeEcdsaVerify`). OpenSSL's Ed25519 verify is strict RFC 8032 where noble's is ZIP-215: it can
// refuse a crafted non-canonical signature noble accepts, never the reverse; the apps accept the same.
//
// Pure: imports nothing, so it can be driven by any crypto module the caller passes in that takes
// Uint8Array inputs (Node's `node:crypto` does).

/**
 * The slice of a Node-style crypto module these backends use. Every input is passed as a plain
 * Uint8Array (Node's crypto takes any TypedArray view), so no Buffer is needed: `Buffer` is not a
 * Hermes global, and this file stays free of it.
 */
export interface NodeStyleCrypto {
  createHash(name: string): { update(data: Uint8Array): { digest(): Uint8Array } }
  createPrivateKey(options: { key: Uint8Array, format: 'der', type: 'pkcs8' }): unknown
  createPublicKey(options: { key: Uint8Array, format: 'der', type: 'spki' }): unknown
  sign(algorithm: string | null, data: Uint8Array, key: unknown): Uint8Array
  verify(algorithm: string | null, data: Uint8Array, key: unknown, signature: Uint8Array): boolean
  createECDH(curve: string): {
    setPrivateKey(key: Uint8Array): void
    computeSecret(publicKey: Uint8Array): Uint8Array
  }
}

/** `@optimystic/quereus-plugin-crypto`'s `CryptoBackend` members filled here. */
export interface PluginCryptoBackend {
  sha256(data: Uint8Array): Uint8Array
  sha512(data: Uint8Array): Uint8Array
  ed25519Sign(message: Uint8Array, secretKey: Uint8Array): Uint8Array
  ed25519Verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean
}

export interface PluginEcdsaVerifyMembers {
  p256Verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean
  secp256k1Verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean
}

export interface VoteEngineEcdhBackend {
  secp256k1EcdhX(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array
}

// DER prefixes for raw Ed25519 keys (RFC 8410).
const ED25519_PKCS8_PREFIX = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]
const ED25519_SPKI_PREFIX = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]

function withPrefix (prefix: readonly number[], bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(prefix.length + bytes.length)
  out.set(prefix, 0)
  out.set(bytes, prefix.length)
  return out
}

function toHex (bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) s += (bytes[i]! < 16 ? '0' : '') + bytes[i]!.toString(16)
  return s
}

/**
 * A size-bounded map: past `limit` entries the oldest insertion goes. Lookups do not reorder, so
 * this is FIFO, not LRU; a hot entry that falls out is simply recomputed.
 */
class BoundedMap<V> {
  private readonly map = new Map<string, V>()
  constructor (private readonly limit: number) {}
  get (key: string): V | undefined { return this.map.get(key) }
  set (key: string, value: V): void {
    if (this.map.size >= this.limit && !this.map.has(key)) {
      const oldest = this.map.keys().next()
      if (oldest.done !== true) this.map.delete(oldest.value)
    }
    this.map.set(key, value)
  }
}

/** Cached keys and verdicts per backend. Sized for a few thousand voters' keys in one process. */
const KEY_CACHE_LIMIT = 8192
const VERDICT_CACHE_LIMIT = 16384
/** The longest message whose ECDSA verdict is remembered, in bytes. */
const MEMO_MESSAGE_LIMIT = 256

/** The `CryptoBackend` for `@optimystic/quereus-plugin-crypto`'s `setCryptoBackend`. */
export function makePluginCryptoBackend (qc: NodeStyleCrypto): PluginCryptoBackend {
  const ed25519Keys = new BoundedMap<unknown>(KEY_CACHE_LIMIT)
  return {
    sha256: (data) => new Uint8Array(qc.createHash('sha256').update(data).digest()),
    sha512: (data) => new Uint8Array(qc.createHash('sha512').update(data).digest()),
    ed25519Sign (message, secretKey) {
      // Never cached: a secret key is not kept beyond the call.
      const key = qc.createPrivateKey({ key: withPrefix(ED25519_PKCS8_PREFIX, secretKey), format: 'der', type: 'pkcs8' })
      return new Uint8Array(qc.sign(null, message, key))
    },
    ed25519Verify (signature, message, publicKey) {
      const hex = toHex(publicKey)
      let key = ed25519Keys.get(hex)
      if (key === undefined) {
        key = qc.createPublicKey({ key: withPrefix(ED25519_SPKI_PREFIX, publicKey), format: 'der', type: 'spki' })
        ed25519Keys.set(hex, key)
      }
      return qc.verify(null, message, key, signature) === true
    }
  }
}

// SPKI DER prefixes for SEC 1 EC public keys (RFC 5480), for a 33-byte compressed or 65-byte
// uncompressed point.
type Curve = 'p256' | 'secp256k1'
const EC_SPKI: Record<Curve, Record<number, readonly number[]>> = {
  p256: {
    33: [0x30, 0x39, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x22, 0x00],
    65: [0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00]
  },
  secp256k1: {
    33: [0x30, 0x36, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x0a, 0x03, 0x22, 0x00],
    65: [0x30, 0x56, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x0a, 0x03, 0x42, 0x00]
  }
}

function hexBytes (hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}

// Group orders n and floor(n/2), 32 bytes big-endian, for the range and low-S checks.
const EC_ORDER: Record<Curve, { n: Uint8Array, half: Uint8Array }> = {
  p256: {
    n: hexBytes('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'),
    half: hexBytes('7fffffff800000007fffffffffffffffde737d56d38bcf4279dce5617e3192a8')
  },
  secp256k1: {
    n: hexBytes('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141'),
    half: hexBytes('7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0')
  }
}

/** Big-endian compare of `bytes[start, start + 32)` with a 32-byte value: -1, 0 or 1. */
function compare32 (bytes: Uint8Array, start: number, value: Uint8Array): number {
  for (let i = 0; i < 32; i++) {
    const a = bytes[start + i]!
    if (a !== value[i]) return a < value[i]! ? -1 : 1
  }
  return 0
}

function isZero32 (bytes: Uint8Array, start: number): boolean {
  for (let i = 0; i < 32; i++) if (bytes[start + i] !== 0) return false
  return true
}

/** One DER INTEGER from 32 unsigned big-endian bytes: minimal, with a 0x00 pad when the top bit is set. */
function derInteger (bytes: Uint8Array, start: number): Uint8Array {
  let i = start
  const end = start + 32
  while (i < end - 1 && bytes[i] === 0) i++
  const pad = (bytes[i]! & 0x80) !== 0 ? 1 : 0
  const len = end - i + pad
  const out = new Uint8Array(2 + len)
  out[0] = 0x02
  out[1] = len
  out.set(bytes.subarray(i, end), 2 + pad)
  return out
}

/** 64-byte compact r‖s to a DER ECDSA-Sig-Value (always short-form lengths: at most 70 bytes). */
function compactToDer (sig: Uint8Array): Uint8Array {
  const r = derInteger(sig, 0)
  const s = derInteger(sig, 32)
  const out = new Uint8Array(2 + r.length + s.length)
  out[0] = 0x30
  out[1] = r.length + s.length
  out.set(r, 2)
  out.set(s, 2 + r.length)
  return out
}

/**
 * An ECDSA verify member for the plugin's `p256Verify` / `secp256k1Verify` slot: SHA-256 over the
 * message, then OpenSSL. It decides exactly as noble's
 * `verify(sig, msg, key, { prehash: true, lowS: true, format: 'compact' })` does, the plugin's
 * contract: it refuses, before OpenSSL sees anything, every input noble refuses and OpenSSL would
 * accept — a signature that is not 64 bytes (DER included), r or s outside [1, n-1], a high-S
 * signature (s > n/2), and a key that is not 0x02/0x03 with 33 bytes or 0x04 with 65 (OpenSSL also
 * takes hybrid 0x06/0x07). The plugin re-checks the member against noble when it is installed.
 */
function makeEcdsaVerify (qc: NodeStyleCrypto, curve: Curve) {
  const spki = EC_SPKI[curve]
  const { n, half } = EC_ORDER[curve]
  const keys = new BoundedMap<unknown>(KEY_CACHE_LIMIT)
  const verdicts = new BoundedMap<boolean>(VERDICT_CACHE_LIMIT)
  return function ecdsaVerify (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
    if (!(signature instanceof Uint8Array) || signature.length !== 64) return false
    if (!(publicKey instanceof Uint8Array)) return false
    const prefix = spki[publicKey.length]
    if (prefix === undefined) return false
    const tag = publicKey[0]
    if (publicKey.length === 33 ? tag !== 0x02 && tag !== 0x03 : tag !== 0x04) return false
    if (isZero32(signature, 0) || compare32(signature, 0, n) >= 0) return false
    if (isZero32(signature, 32) || compare32(signature, 32, half) > 0) return false
    const keyHex = toHex(publicKey)
    // The schema's CHECKs verify over digests, so a memo key is short. A long message is not remembered:
    // spelling it out would cost more JS time on Hermes, and more memory, than verifying it again.
    const memo = message.length <= MEMO_MESSAGE_LIMIT ? `${keyHex}|${toHex(signature)}|${toHex(message)}` : undefined
    const known = memo === undefined ? undefined : verdicts.get(memo)
    if (known !== undefined) return known
    let key = keys.get(keyHex)
    if (key === undefined) {
      key = qc.createPublicKey({ key: withPrefix(prefix, publicKey), format: 'der', type: 'spki' })
      keys.set(keyHex, key)
    }
    const verdict = qc.verify('sha256', message, key, compactToDer(signature)) === true
    if (memo !== undefined) verdicts.set(memo, verdict)
    return verdict
  }
}

/**
 * The plugin's two ECDSA verify members, installed separately from `makePluginCryptoBackend`'s so
 * that a crypto module without EC support refuses only these two and keeps the hashes and Ed25519.
 */
export function makePluginEcdsaVerifyMembers (qc: NodeStyleCrypto): PluginEcdsaVerifyMembers {
  return {
    p256Verify: makeEcdsaVerify(qc, 'p256'),
    secp256k1Verify: makeEcdsaVerify(qc, 'secp256k1')
  }
}

/**
 * The `CryptoBackend` for `@votetorrent/vote-engine/crypto-backend`'s `setCryptoBackend`. The secret
 * key is set per call and never cached, so no secret outlives the call that used it.
 */
export function makeVoteEngineBackend (qc: NodeStyleCrypto): VoteEngineEcdhBackend {
  return {
    secp256k1EcdhX (secretKey, publicKey) {
      const ecdh = qc.createECDH('secp256k1')
      ecdh.setPrivateKey(secretKey)
      return new Uint8Array(ecdh.computeSecret(publicKey))
    }
  }
}
