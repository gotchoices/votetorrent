/**
 * signature-batch.ts — one device signature for a whole workflow's rows (batched signing, v1).
 *
 * WHY. The device key is hardware-backed and biometric-gated PER USE (49 D-06/D-10), so every
 * signed row cost one biometric prompt: ballot confirmation measured 5 Face ID prompts (task +
 * each question + each option), registration approve 7. 49 D-10 kept per-use auth and named
 * "aggregate digests" as the way to cut the prompt count without weakening the guarantee; this is
 * that aggregate. The officer still approves, with one prompt, exactly the set of rows the
 * workflow will write. There is no reusable key and no time window: the signature is worth
 * nothing for any digest outside that set.
 *
 * CONSTRUCTION.
 *   leaf(d)     = sha256(0x00 ‖ d)                    d = the row's 32-byte Digest() output
 *   node(a, b)  = sha256(0x01 ‖ min(a, b) ‖ max(a, b)) sorted pair, so a proof needs no index
 *   root        = the Merkle root over the leaves (an odd node is carried up unchanged)
 *   message     = sha256("votetorrent/signature-batch/v1" ‖ root)
 * The device signs `message` exactly as it signs a single row digest (ECDSA over sha256(input),
 * see device-signer.ts WR-10), so the hardware path, the low-S output and the verifier's prehash
 * are unchanged. The 0x00/0x01 prefixes keep a leaf from being read as a node, and the tag keeps
 * `message` from being read as a row digest.
 *
 * ENCODING. A row's `Signature.signature` is normally 128 hex chars (compact r‖s). A batched one
 * is `b1:<siblings>:<sig>` — `<siblings>` the proof's sibling hashes, 64 hex chars each, leaf to
 * root (empty for a one-leaf batch), `<sig>` the 128-hex compact signature over `message`. ':' is
 * outside the hex alphabet, so the two forms cannot be confused. The schema's SignatureValid /
 * SignatureValidP256 UDFs (database/initialize.ts) resolve either form, so every CHECK and every
 * engine-side verifySig/verifySigP256 call accepts a batched signature with no DDL change.
 *
 * Pure (noble only), never logs key material, and imports nothing from the engine so the UDF
 * module can use it without a cycle.
 */
import { sha256 } from '@noble/hashes/sha2.js'

/** Marks a batched signature string. */
export const BATCH_SIGNATURE_PREFIX = 'b1:'
/** Deepest proof accepted (2^24 rows in one batch is far past any workflow). */
export const MAX_BATCH_PROOF_DEPTH = 24

const ROOT_TAG = new TextEncoder().encode('votetorrent/signature-batch/v1')
const HEX_RE = /^[0-9a-f]*$/

function concat (...parts: Uint8Array[]): Uint8Array {
  let length = 0
  for (const p of parts) length += p.length
  const out = new Uint8Array(length)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

function compareBytes (a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
  return a.length - b.length
}

function toHex (bytes: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < bytes.length; i++) hex += (bytes[i]! < 16 ? '0' : '') + bytes[i]!.toString(16)
  return hex
}

function fromHex (hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16)
  return out
}

export function batchLeaf (digest: Uint8Array): Uint8Array {
  return sha256(concat(new Uint8Array([0x00]), digest))
}

export function batchNode (a: Uint8Array, b: Uint8Array): Uint8Array {
  const [lo, hi] = compareBytes(a, b) <= 0 ? [a, b] : [b, a]
  return sha256(concat(new Uint8Array([0x01]), lo, hi))
}

/** The 32 bytes the device signs for a batch whose Merkle root is `root`. */
export function batchRootMessage (root: Uint8Array): Uint8Array {
  return sha256(concat(ROOT_TAG, root))
}

/** Folds a leaf up through its proof to the root. */
export function foldProof (leaf: Uint8Array, siblings: readonly Uint8Array[]): Uint8Array {
  let node = leaf
  for (const s of siblings) node = batchNode(node, s)
  return node
}

/**
 * The Merkle levels over `leaves` (level 0 = the leaves). Each proof is the list of siblings met
 * on the way up; a node with no sibling at a level is carried up and contributes nothing.
 */
function buildProofs (leaves: Uint8Array[]): { root: Uint8Array; proofs: Uint8Array[][] } {
  const proofs: Uint8Array[][] = leaves.map(() => [])
  // positions[i] = index of leaf i's ancestor in the current level
  let positions = leaves.map((_, i) => i)
  let level = leaves
  while (level.length > 1) {
    const next: Uint8Array[] = []
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? batchNode(level[i]!, level[i + 1]!) : level[i]!)
    }
    for (let leaf = 0; leaf < positions.length; leaf++) {
      const pos = positions[leaf]!
      const sibling = pos % 2 === 0 ? pos + 1 : pos - 1
      if (sibling < level.length) proofs[leaf]!.push(level[sibling]!)
      positions[leaf] = Math.floor(pos / 2)
    }
    level = next
  }
  return { root: level[0]!, proofs }
}

export function encodeBatchSignature (siblings: readonly Uint8Array[], signatureHex: string): string {
  return `${BATCH_SIGNATURE_PREFIX}${siblings.map(toHex).join('')}:${signatureHex.toLowerCase()}`
}

export interface DecodedBatchSignature {
  siblings: Uint8Array[]
  signatureHex: string
}

export function isBatchSignature (signature: unknown): signature is string {
  return typeof signature === 'string' && signature.startsWith(BATCH_SIGNATURE_PREFIX)
}

/** Parses a `b1:` signature; undefined for anything malformed (the verifier then fails closed). */
export function decodeBatchSignature (signature: string): DecodedBatchSignature | undefined {
  if (!isBatchSignature(signature)) return undefined
  const body = signature.slice(BATCH_SIGNATURE_PREFIX.length)
  const sep = body.indexOf(':')
  if (sep < 0 || body.indexOf(':', sep + 1) >= 0) return undefined
  const proofHex = body.slice(0, sep)
  const signatureHex = body.slice(sep + 1)
  if (!HEX_RE.test(proofHex) || !HEX_RE.test(signatureHex)) return undefined
  if (proofHex.length % 64 !== 0 || proofHex.length / 64 > MAX_BATCH_PROOF_DEPTH) return undefined
  if (signatureHex.length === 0) return undefined
  const siblings: Uint8Array[] = []
  for (let i = 0; i < proofHex.length; i += 64) siblings.push(fromHex(proofHex.slice(i, i + 64)))
  return { siblings, signatureHex }
}

/**
 * What a verifier checks for `signature` over the row digest `digest`: the message the device
 * signed and the plain compact signature over it. A plain signature resolves to itself; a batched
 * one to its root message. Undefined when a `b1:` signature is malformed.
 */
export function resolveSignedMessage (
  digest: Uint8Array,
  signature: string,
): { message: Uint8Array; signatureHex: string } | undefined {
  if (!isBatchSignature(signature)) return { message: digest, signatureHex: signature }
  const decoded = decodeBatchSignature(signature)
  if (!decoded) return undefined
  return {
    message: batchRootMessage(foldProof(batchLeaf(digest), decoded.siblings)),
    signatureHex: decoded.signatureHex,
  }
}

/** The structural shape of vote-core's `Signature` this module needs. */
export interface BatchableSignature {
  signature: string
}

/**
 * Signs `digests` with ONE call to `sign` and returns one signature per digest, in order. A single
 * distinct digest is signed plainly (identical to an unbatched call). Duplicate digests share a
 * leaf. `sign` must produce a plain compact hex signature.
 */
export async function signDigestBatch<S extends BatchableSignature> (
  digests: readonly Uint8Array[],
  sign: (digest: Uint8Array) => Promise<S>,
): Promise<S[]> {
  if (digests.length === 0) return []
  const distinct: Uint8Array[] = []
  const indexOf = new Map<string, number>()
  for (const d of digests) {
    const key = toHex(d)
    if (!indexOf.has(key)) {
      indexOf.set(key, distinct.length)
      distinct.push(d)
    }
  }
  if (distinct.length === 1) {
    const one = await sign(distinct[0]!)
    return digests.map(() => ({ ...one }))
  }
  const { root, proofs } = buildProofs(distinct.map(batchLeaf))
  const signed = await sign(batchRootMessage(root))
  if (isBatchSignature(signed.signature)) {
    throw new Error('signDigestBatch: the signer returned a batched signature for a batch root')
  }
  return digests.map((d) => {
    const proof = proofs[indexOf.get(toHex(d))!]!
    return { ...signed, signature: encodeBatchSignature(proof, signed.signature) }
  })
}

/**
 * A signer that answers every digest in `digests` from ONE prompt, and any other digest by calling
 * `sign` as before (so a digest a workflow failed to predict costs one extra prompt, never a wrong
 * signature). The batch is signed lazily, on the first request for one of its digests, so a
 * workflow that bails out before signing never prompts.
 */
export function createBatchedSigner<S extends BatchableSignature> (
  digests: readonly Uint8Array[],
  sign: (digest: Uint8Array) => Promise<S>,
  onMiss?: () => void,
): (digest: Uint8Array) => Promise<S> {
  const wanted = new Set(digests.map(toHex))
  let batch: Promise<Map<string, S>> | undefined
  const load = (): Promise<Map<string, S>> => {
    if (!batch) {
      const pending = signDigestBatch(digests, sign).then((signatures) => {
        const map = new Map<string, S>()
        digests.forEach((d, i) => map.set(toHex(d), signatures[i]!))
        return map
      })
      // A failed or cancelled prompt must be retryable on the next request.
      pending.catch(() => {
        if (batch === pending) batch = undefined
      })
      batch = pending
    }
    return batch
  }
  const signer = async (digest: Uint8Array): Promise<S> => {
    const key = toHex(digest)
    if (!wanted.has(key)) {
      onMiss?.()
      return await sign(digest)
    }
    const signed = (await load()).get(key)!
    return { ...signed }
  }
  Object.defineProperty(signer, BATCH_COVERS, { value: (d: Uint8Array) => wanted.has(toHex(d)) })
  return signer
}

const BATCH_COVERS = Symbol.for('votetorrent/signature-batch/covers')

/**
 * True when `signer` is a batched signer (createBatchedSigner) whose batch already holds every
 * digest in `digests`. A layer that would batch those digests itself then passes `signer` through
 * instead of wrapping it: a second wrap would sign its own root through the outer batch's
 * fallback, which is one extra prompt.
 */
export function batchCovers (signer: unknown, digests: readonly Uint8Array[]): boolean {
  const covers = (signer as { [BATCH_COVERS]?: (d: Uint8Array) => boolean } | null)?.[BATCH_COVERS]
  return typeof covers === 'function' && digests.every((d) => covers(d))
}
