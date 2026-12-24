// signature-batch.spec.ts — one device signature over a workflow's rows (signing/signature-batch.ts),
// checked through the SAME verifySig / verifySigP256 the schema's SignatureValid UDFs call.
import { expect } from 'chai'
import { p256 } from '@noble/curves/nist.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/curves/utils.js'
import { verifySig, verifySigP256 } from '../src/database/initialize.js'
import { bytesToBase64url } from '../src/utils.js'
import {
  batchLeaf,
  batchRootMessage,
  createBatchedSigner,
  decodeBatchSignature,
  encodeBatchSignature,
  isBatchSignature,
  signDigestBatch,
} from '../src/signing/signature-batch.js'

type Sig = { signature: string; signerKey: string; signerUserId: string }

const OPTS = { prehash: true, lowS: true, format: 'compact' } as const

function digestOf (label: string): Uint8Array {
  return sha256(new TextEncoder().encode(label))
}

function makeSigner (curve: typeof p256 | typeof secp256k1) {
  const secret = curve.utils.randomSecretKey()
  const signerKey = bytesToHex(curve.getPublicKey(secret, true))
  const calls: Uint8Array[] = []
  const sign = async (digest: Uint8Array): Promise<Sig> => {
    calls.push(digest)
    return { signature: bytesToHex(curve.sign(digest, secret, OPTS)), signerKey, signerUserId: 'u1' }
  }
  return { sign, calls, signerKey }
}

const CASES = [
  { name: 'p256', curve: p256, verify: verifySigP256 },
  { name: 'secp256k1', curve: secp256k1, verify: verifySig },
] as const

describe('signature batch (one prompt per workflow)', () => {
  for (const { name, curve, verify } of CASES) {
    describe(name, () => {
      for (const n of [2, 3, 5, 8, 13]) {
        it(`${n} digests: one sign call, and every row verifies through the UDF verifier`, async () => {
          const { sign, calls, signerKey } = makeSigner(curve)
          const digests = Array.from({ length: n }, (_, i) => digestOf(`row-${i}`))
          const sigs = await signDigestBatch(digests, sign)
          expect(calls).to.have.lengthOf(1)
          expect(sigs).to.have.lengthOf(n)
          digests.forEach((d, i) => {
            expect(isBatchSignature(sigs[i]!.signature)).to.equal(true)
            expect(sigs[i]!.signerKey).to.equal(signerKey)
            expect(verify(bytesToBase64url(d), sigs[i]!.signature, signerKey)).to.equal(true)
          })
        })
      }

      it('a row signature never verifies for another row, a digest outside the batch, or another key', async () => {
        const { sign } = makeSigner(curve)
        const other = makeSigner(curve)
        const digests = [digestOf('a'), digestOf('b'), digestOf('c')]
        const sigs = await signDigestBatch(digests, sign)
        expect(verify(bytesToBase64url(digests[1]!), sigs[0]!.signature, sigs[0]!.signerKey)).to.equal(false)
        expect(verify(bytesToBase64url(digestOf('d')), sigs[0]!.signature, sigs[0]!.signerKey)).to.equal(false)
        expect(verify(bytesToBase64url(digests[0]!), sigs[0]!.signature, other.signerKey)).to.equal(false)
      })

      it('the bare root signature is not accepted as a signature over any row', async () => {
        const { sign } = makeSigner(curve)
        const digests = [digestOf('a'), digestOf('b')]
        const sigs = await signDigestBatch(digests, sign)
        const bare = decodeBatchSignature(sigs[0]!.signature)!.signatureHex
        for (const d of digests) expect(verify(bytesToBase64url(d), bare, sigs[0]!.signerKey)).to.equal(false)
      })

      it('a tampered proof, a truncated proof and malformed encodings fail closed', async () => {
        const { sign } = makeSigner(curve)
        const digests = [digestOf('a'), digestOf('b'), digestOf('c'), digestOf('d')]
        const sigs = await signDigestBatch(digests, sign)
        const d0 = bytesToBase64url(digests[0]!)
        const key = sigs[0]!.signerKey
        const decoded = decodeBatchSignature(sigs[0]!.signature)!
        const flipped = decoded.siblings.map((s) => s.slice())
        flipped[0]![0] ^= 1
        expect(verify(d0, encodeBatchSignature(flipped, decoded.signatureHex), key)).to.equal(false)
        expect(verify(d0, encodeBatchSignature(decoded.siblings.slice(1), decoded.signatureHex), key)).to.equal(false)
        for (const bad of ['b1:', 'b1::', 'b1:zz:' + decoded.signatureHex, 'b1:abc:' + decoded.signatureHex, 'b1:' + 'a'.repeat(64) + ':', 'b1:a:b:c']) {
          expect(verify(d0, bad, key), bad).to.equal(false)
        }
      })
    })
  }

  it('a single distinct digest is signed plainly, exactly as an unbatched call', async () => {
    const { sign, calls, signerKey } = makeSigner(p256)
    const d = digestOf('only')
    const sigs = await signDigestBatch([d, d], sign)
    expect(calls).to.have.lengthOf(1)
    expect(bytesToHex(calls[0]!)).to.equal(bytesToHex(d))
    expect(isBatchSignature(sigs[0]!.signature)).to.equal(false)
    expect(verifySigP256(bytesToBase64url(d), sigs[1]!.signature, signerKey)).to.equal(true)
  })

  it('the signed message is domain-separated from a row digest and from a leaf', () => {
    const d = digestOf('x')
    expect(bytesToHex(batchRootMessage(batchLeaf(d)))).to.not.equal(bytesToHex(d))
    expect(bytesToHex(batchLeaf(d))).to.not.equal(bytesToHex(d))
  })

  describe('createBatchedSigner', () => {
    it('signs nothing until asked, answers the whole batch from one prompt, and falls back for a miss', async () => {
      const { sign, calls, signerKey } = makeSigner(p256)
      const digests = [digestOf('q1'), digestOf('o1'), digestOf('o2')]
      let misses = 0
      const signer = createBatchedSigner(digests, sign, () => misses++)
      expect(calls).to.have.lengthOf(0)
      for (const d of digests) {
        const s = await signer(d)
        expect(verifySigP256(bytesToBase64url(d), s.signature, signerKey)).to.equal(true)
      }
      expect(calls).to.have.lengthOf(1)
      const extra = digestOf('unpredicted')
      const s = await signer(extra)
      expect(misses).to.equal(1)
      expect(calls).to.have.lengthOf(2)
      expect(isBatchSignature(s.signature)).to.equal(false)
      expect(verifySigP256(bytesToBase64url(extra), s.signature, signerKey)).to.equal(true)
    })

    it('a cancelled prompt is retried on the next request instead of failing the batch forever', async () => {
      const { sign, calls } = makeSigner(p256)
      let cancel = true
      const flaky = async (d: Uint8Array): Promise<Sig> => {
        if (cancel) {
          cancel = false
          throw Object.assign(new Error('canceled'), { code: 'CANCELED' })
        }
        return await sign(d)
      }
      const digests = [digestOf('a'), digestOf('b')]
      const signer = createBatchedSigner(digests, flaky)
      let thrown: unknown
      try {
        await signer(digests[0]!)
      } catch (e) {
        thrown = e
      }
      expect((thrown as { code?: string }).code).to.equal('CANCELED')
      await signer(digests[0]!)
      await signer(digests[1]!)
      expect(calls).to.have.lengthOf(1)
    })
  })
})
