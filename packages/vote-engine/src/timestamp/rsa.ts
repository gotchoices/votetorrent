// rsa.ts: RSASSA-PKCS1-v1_5 signature verification (RFC 8017 section 8.2.2) with BigInt.
//
// Timestamp authorities commonly sign with RSA, and the @noble libraries have no RSA. Verification
// needs only s^e mod n and a byte comparison with the expected encoding, so it is done here in plain
// BigInt arithmetic, which Hermes supports. Signing is never done here. RSA-PSS is not supported.

import { bytesEqual, concatBytes, derNull, octets, oid, seq } from './der.js'

export interface RsaPublicKey {
  n: bigint
  e: bigint
  /** modulus length in bytes */
  size: number
}

function toBigInt (b: Uint8Array): bigint {
  let v = 0n
  for (const x of b) v = (v << 8n) | BigInt(x)
  return v
}

function toBytes (v: bigint, size: number): Uint8Array | null {
  const out = new Uint8Array(size)
  let x = v
  for (let i = size - 1; i >= 0; i--) {
    out[i] = Number(x & 0xffn)
    x >>= 8n
  }
  return x === 0n ? out : null
}

function modPow (base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n
  let b = base % mod
  let e = exp
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod
    e >>= 1n
    if (e > 0n) b = (b * b) % mod
  }
  return result
}

export function rsaPublicKey (modulus: Uint8Array, exponent: bigint): RsaPublicKey {
  let m = modulus
  while (m.length > 0 && m[0] === 0) m = m.subarray(1)
  return { n: toBigInt(m), e: exponent, size: m.length }
}

/**
 * True when `signature` is a valid RSASSA-PKCS1-v1_5 signature by `key` over a message whose `hashOid`
 * digest is `digest`. Accepts the DigestInfo with and without the NULL parameters. Refuses keys under
 * 2048 bits.
 */
export function verifyRsaPkcs1 (key: RsaPublicKey, hashOid: string, digest: Uint8Array, signature: Uint8Array): boolean {
  if (key.size < 256 || signature.length !== key.size) return false
  if (key.e < 3n || (key.e & 1n) === 0n) return false
  const s = toBigInt(signature)
  if (s >= key.n) return false
  const em = toBytes(modPow(s, key.e, key.n), key.size)
  if (em === null) return false
  for (const info of [seq(seq(oid(hashOid), derNull()), octets(digest)), seq(seq(oid(hashOid)), octets(digest))]) {
    const padLen = key.size - info.length - 3
    if (padLen < 8) continue
    const expected = concatBytes(Uint8Array.of(0, 1), new Uint8Array(padLen).fill(0xff), Uint8Array.of(0), info)
    if (bytesEqual(em, expected)) return true
  }
  return false
}
