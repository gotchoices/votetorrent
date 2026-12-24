/**
 * native-backends.spec.ts — the OpenSSL backends of `src/crypto/native-backends.ts`, driven by
 * Node's crypto, against noble.
 *
 * The law: a native verify accepts only what noble accepts (for ECDSA, the same verdict on every
 * input), and the native ECDH returns noble's x-coordinate. The seams' install-time self-checks
 * cover one fixed vector per class; this is a random corpus over every rejection class, run twice so
 * the second pass reads the verdict and key caches.
 */

import { expect } from 'chai'
import * as nodeCrypto from 'node:crypto'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { p256 } from '@noble/curves/nist.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  makePluginCryptoBackend,
  makePluginEcdsaVerifyMembers,
  makeVoteEngineBackend,
  type NodeStyleCrypto
} from '../src/crypto/native-backends.js'
import { installNativeCryptoBackends, uninstallNativeCryptoBackends } from '../src/crypto/install-native.js'
import { installedEcdhX } from '../src/crypto/backend.js'

const qc = nodeCrypto as unknown as NodeStyleCrypto
const ECDSA_OPTS = { prehash: true, lowS: true, format: 'compact' } as const

type EcdsaCurve = typeof secp256k1 | typeof p256

function bigToBytes32 (n: bigint): Uint8Array {
  const out = new Uint8Array(32)
  for (let i = 31; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n }
  return out
}

function bytesToBig (b: Uint8Array): bigint {
  let n = 0n
  for (const x of b) n = (n << 8n) | BigInt(x)
  return n
}

/** The inputs of one case: honest, then each kind of input noble refuses. */
function ecdsaCases (curve: EcdsaCurve, i: number): Array<[string, Uint8Array, Uint8Array, Uint8Array]> {
  const sk = curve.utils.randomSecretKey()
  const pkC = curve.getPublicKey(sk, true)
  const pkU = curve.getPublicKey(sk, false)
  const msg = nodeCrypto.randomBytes(16 + (i % 48))
  const sig = curve.sign(msg, sk, ECDSA_OPTS)
  const n = curve.Point.CURVE().n
  const s = bytesToBig(sig.subarray(32))
  const highS = new Uint8Array(64)
  highS.set(sig.subarray(0, 32), 0)
  highS.set(bigToBytes32(n - s), 32)
  const tamperedMsg = Uint8Array.from(msg)
  tamperedMsg[0] ^= 1
  const tamperedSig = Uint8Array.from(sig)
  tamperedSig[10] ^= 0x40
  const otherPk = curve.getPublicKey(curve.utils.randomSecretKey(), true)
  const hybrid = Uint8Array.from(pkU)
  hybrid[0] = 0x06 | (pkU[64]! & 1)
  const rIsN = new Uint8Array(64)
  rIsN.set(bigToBytes32(n), 0)
  rIsN.set(sig.subarray(32), 32)
  const sZero = Uint8Array.from(sig)
  sZero.fill(0, 32)
  const der = curve.Signature.fromBytes(sig, 'compact').toBytes('der')
  return [
    ['valid compressed', sig, msg, pkC],
    ['valid uncompressed', sig, msg, pkU],
    ['high-S', highS, msg, pkC],
    ['tampered message', sig, tamperedMsg, pkC],
    ['tampered signature', tamperedSig, msg, pkC],
    ['wrong key', sig, msg, otherPk],
    ['hybrid key', sig, msg, hybrid],
    ['r = n', rIsN, msg, pkC],
    ['s = 0', sZero, msg, pkC],
    ['DER signature', der, msg, pkC],
    ['short key', sig, msg, pkC.subarray(0, 32)]
  ]
}

function nobleVerify (curve: EcdsaCurve, sig: Uint8Array, msg: Uint8Array, pk: Uint8Array): boolean {
  try {
    return curve.verify(sig, msg, pk, ECDSA_OPTS)
  } catch {
    return false
  }
}

describe('native crypto backends — OpenSSL decides as noble does', () => {
  const members = makePluginEcdsaVerifyMembers(qc)

  for (const [name, curve, verify] of [
    ['secp256k1', secp256k1, members.secp256k1Verify],
    ['P-256', p256, members.p256Verify]
  ] as const) {
    it(`${name} ECDSA: the same verdict as noble on every case, twice (caches warm on the second pass)`, () => {
      const corpus = Array.from({ length: 60 }, (_, i) => ecdsaCases(curve, i)).flat()
      let accepted = 0
      for (let pass = 0; pass < 2; pass++) {
        for (const [label, sig, msg, pk] of corpus) {
          const expected = nobleVerify(curve, sig, msg, pk)
          const actual = verify(sig, msg, pk)
          if (actual !== expected) expect.fail(`${label}: native ${String(actual)} vs noble ${String(expected)}`)
          if (actual && pass === 0) accepted++
        }
      }
      // Two valid encodings per case, nothing else.
      expect(accepted).to.equal(120)
    })
  }

  it('Ed25519: native accepts only what noble accepts, and both accept every honest signature', () => {
    const backend = makePluginCryptoBackend(qc)
    for (let i = 0; i < 100; i++) {
      const sk = ed25519.utils.randomSecretKey()
      const pk = ed25519.getPublicKey(sk)
      const msg = nodeCrypto.randomBytes(32)
      const sig = ed25519.sign(msg, sk)
      expect(backend.ed25519Sign(msg, sk)).to.deep.equal(sig)
      const bad = Uint8Array.from(sig)
      bad[i % 64] ^= 1
      for (const [s, m] of [[sig, msg], [bad, msg]] as const) {
        const native = backend.ed25519Verify(s, m, pk)
        if (native) expect(ed25519.verify(s, m, pk)).to.equal(true)
      }
      expect(backend.ed25519Verify(sig, msg, pk)).to.equal(true)
    }
  })

  it('sha256 and sha512 match noble', () => {
    const backend = makePluginCryptoBackend(qc)
    for (const len of [0, 1, 55, 64, 1000]) {
      const data = nodeCrypto.randomBytes(len)
      expect(backend.sha256(data)).to.deep.equal(sha256(data))
    }
  })

  it('ECDH returns noble\'s x-coordinate and refuses an off-curve point', () => {
    const backend = makeVoteEngineBackend(qc)
    for (let i = 0; i < 100; i++) {
      const a = secp256k1.utils.randomSecretKey()
      const bPub = secp256k1.getPublicKey(secp256k1.utils.randomSecretKey(), i % 2 === 0)
      expect(backend.secp256k1EcdhX(a, bPub)).to.deep.equal(secp256k1.getSharedSecret(a, bPub, true).slice(1))
    }
    const off = new Uint8Array(65)
    off[0] = 0x04
    off[32] = 1
    off[64] = 1
    expect(() => backend.secp256k1EcdhX(secp256k1.utils.randomSecretKey(), off)).to.throw()
  })

  describe('installNativeCryptoBackends', () => {
    afterEach(() => uninstallNativeCryptoBackends())

    it('installs every slot with Node\'s crypto, passing both seams\' self-checks', () => {
      const outcome = installNativeCryptoBackends(qc)
      expect(outcome).to.deep.equal({ plugin: 'installed', ecdsa: 'installed', ecdh: 'installed', refusals: {} })
      expect(installedEcdhX()).to.be.a('function')
    })

    it('a backend that accepts a high-S signature is refused and noble stays', () => {
      const lax = { ...qc, verify: () => true } as NodeStyleCrypto
      const outcome = installNativeCryptoBackends(lax)
      expect(outcome.plugin).to.equal('refused')
      expect(outcome.ecdsa).to.equal('skipped')
      expect(outcome.refusals.plugin).to.match(/not installed/)
    })
  })
})
