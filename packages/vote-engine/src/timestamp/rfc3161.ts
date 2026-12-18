// rfc3161.ts: RFC 3161 timestamp requests, responses and token verification (RFC 5816 for ESS v2).
//
// A timestamp token is a CMS SignedData whose content is a TSTInfo: the timestamp authority (TSA)
// signs "this hash existed at genTime". A token proves a block existed no later than genTime plus
// the stated accuracy, at a time the block's writer did not choose.
//
// Trust: each network lists its TSAs with a pinned certificate (the "anchor"). A token is accepted
// when its signer certificate IS the anchor, or is issued directly by the anchor (one level). The
// signer certificate must carry the timeStamping extended key usage and be valid at genTime.
// Revocation is not checked: verification is offline and must give every device the same answer.
//
// Pure: noble hashes and curves, BigInt RSA, the local DER reader. No Node globals; safe on Hermes.
// Every failure is a typed result; nothing here throws to the caller.

import { p256, p384 } from '@noble/curves/nist.js'
import { sha1 } from '@noble/hashes/legacy.js'
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js'
import {
  TAG, bool, bytesEqual, children, ctx, derNull, expectTag, octets, oid, parseDer, readBitString, readOid,
  readSmallInt, readTime, readUint, retag, seq, uint, type DerNode
} from './der.js'
import { rsaPublicKey, verifyRsaPkcs1, type RsaPublicKey } from './rsa.js'

export const OID = Object.freeze({
  signedData: '1.2.840.113549.1.7.2',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingCertificate: '1.2.840.113549.1.9.16.2.12',
  signingCertificateV2: '1.2.840.113549.1.9.16.2.47',
  sha1: '1.3.14.3.2.26',
  sha256: '2.16.840.1.101.3.4.2.1',
  sha384: '2.16.840.1.101.3.4.2.2',
  sha512: '2.16.840.1.101.3.4.2.3',
  rsaEncryption: '1.2.840.113549.1.1.1',
  sha256WithRSA: '1.2.840.113549.1.1.11',
  sha384WithRSA: '1.2.840.113549.1.1.12',
  sha512WithRSA: '1.2.840.113549.1.1.13',
  ecPublicKey: '1.2.840.10045.2.1',
  ecdsaSha256: '1.2.840.10045.4.3.2',
  ecdsaSha384: '1.2.840.10045.4.3.3',
  ecdsaSha512: '1.2.840.10045.4.3.4',
  p256: '1.2.840.10045.3.1.7',
  p384: '1.3.132.0.34',
  extKeyUsage: '2.5.29.37',
  basicConstraints: '2.5.29.19',
  subjectKeyIdentifier: '2.5.29.14',
  timeStamping: '1.3.6.1.5.5.7.3.8'
})

const HASHES: Record<string, (m: Uint8Array) => Uint8Array> = {
  [OID.sha256]: m => sha256(m),
  [OID.sha384]: m => sha384(m),
  [OID.sha512]: m => sha512(m)
}

/** Signature algorithm -> its fixed hash; rsaEncryption and ecPublicKey take the digest algorithm. */
const SIG_HASH: Record<string, string | null> = {
  [OID.sha256WithRSA]: OID.sha256,
  [OID.sha384WithRSA]: OID.sha384,
  [OID.sha512WithRSA]: OID.sha512,
  [OID.ecdsaSha256]: OID.sha256,
  [OID.ecdsaSha384]: OID.sha384,
  [OID.ecdsaSha512]: OID.sha512,
  [OID.rsaEncryption]: null,
  [OID.ecPublicKey]: null
}
const RSA_SIGS = new Set<string>([OID.sha256WithRSA, OID.sha384WithRSA, OID.sha512WithRSA, OID.rsaEncryption])

type PublicKey =
  | { kind: 'rsa', rsa: RsaPublicKey }
  | { kind: 'ec', curve: 'p256' | 'p384', point: Uint8Array }

export interface ParsedCertificate {
  der: Uint8Array
  tbs: Uint8Array
  signatureAlgorithm: string
  signature: Uint8Array
  serial: Uint8Array
  issuer: Uint8Array
  subject: Uint8Array
  notBefore: number
  notAfter: number
  key: PublicKey | null
  extKeyUsage: string[] | null
  isCa: boolean
  subjectKeyId: Uint8Array | null
}

function algorithmOid (node: DerNode | undefined, what: string): string {
  const parts = children(expectTag(node, TAG.SEQUENCE, what))
  return readOid(parts[0]!)
}

function parsePublicKey (spki: DerNode): PublicKey | null {
  const [alg, bits] = children(expectTag(spki, TAG.SEQUENCE, 'subjectPublicKeyInfo'))
  const algParts = children(expectTag(alg, TAG.SEQUENCE, 'key algorithm'))
  const algOid = readOid(algParts[0]!)
  const keyBytes = readBitString(bits!)
  if (algOid === OID.rsaEncryption) {
    const [n, e] = children(parseDer(keyBytes))
    expectTag(n, TAG.INTEGER, 'RSA modulus')
    return { kind: 'rsa', rsa: rsaPublicKey(n!.content, readUint(e!)) }
  }
  if (algOid === OID.ecPublicKey) {
    const curveOid = algParts[1] !== undefined && algParts[1].tag === TAG.OID ? readOid(algParts[1]) : ''
    if (curveOid === OID.p256) return { kind: 'ec', curve: 'p256', point: keyBytes }
    if (curveOid === OID.p384) return { kind: 'ec', curve: 'p384', point: keyBytes }
  }
  return null
}

/** Parse an X.509 certificate, keeping the raw bytes signature checks need. Throws DerError on bad input. */
export function parseCertificate (der: Uint8Array): ParsedCertificate {
  const top = parseDer(der)
  const [tbsNode, sigAlg, sigBits] = children(expectTag(top, TAG.SEQUENCE, 'certificate'))
  const tbs = children(expectTag(tbsNode, TAG.SEQUENCE, 'tbsCertificate'))
  let i = 0
  if (tbs[0]?.tag === ctx(0)) i++
  const serial = expectTag(tbs[i++], TAG.INTEGER, 'serial number').content
  i++ // signature algorithm inside the TBS
  const issuer = expectTag(tbs[i++], TAG.SEQUENCE, 'issuer').raw
  const [nb, na] = children(expectTag(tbs[i++], TAG.SEQUENCE, 'validity'))
  const subject = expectTag(tbs[i++], TAG.SEQUENCE, 'subject').raw
  const key = parsePublicKey(tbs[i++]!)
  let extKeyUsage: string[] | null = null
  let isCa = false
  let subjectKeyId: Uint8Array | null = null
  for (; i < tbs.length; i++) {
    if (tbs[i]!.tag !== ctx(3)) continue
    const [exts] = children(tbs[i]!)
    for (const ext of children(expectTag(exts, TAG.SEQUENCE, 'extensions'))) {
      const parts = children(ext)
      const id = readOid(parts[0]!)
      const value = parts[parts.length - 1]!
      expectTag(value, TAG.OCTET_STRING, 'extension value')
      if (id === OID.extKeyUsage) extKeyUsage = children(parseDer(value.content)).map(readOid)
      else if (id === OID.basicConstraints) {
        const bc = children(parseDer(value.content))
        isCa = bc[0]?.tag === TAG.BOOLEAN && bc[0].content[0] === 0xff
      } else if (id === OID.subjectKeyIdentifier) subjectKeyId = expectTag(parseDer(value.content), TAG.OCTET_STRING, 'key identifier').content
    }
  }
  return {
    der,
    tbs: tbsNode!.raw,
    signatureAlgorithm: algorithmOid(sigAlg, 'certificate signature algorithm'),
    signature: readBitString(sigBits!),
    serial,
    issuer,
    subject,
    notBefore: readTime(nb!),
    notAfter: readTime(na!),
    key,
    extKeyUsage,
    isCa,
    subjectKeyId
  }
}

function verifySignature (key: PublicKey | null, sigAlg: string, digestAlg: string | null, message: Uint8Array, signature: Uint8Array): boolean {
  if (key === null || !(sigAlg in SIG_HASH)) return false
  const hashOid = SIG_HASH[sigAlg] ?? digestAlg
  const hash = hashOid === null ? undefined : HASHES[hashOid]
  if (hash === undefined || hashOid === null) return false
  const digest = hash(message)
  try {
    if (RSA_SIGS.has(sigAlg)) return key.kind === 'rsa' && verifyRsaPkcs1(key.rsa, hashOid, digest, signature)
    if (key.kind !== 'ec') return false
    const curve = key.curve === 'p256' ? p256 : p384
    return curve.verify(signature, digest, key.point, { prehash: false, format: 'der', lowS: false })
  } catch {
    return false
  }
}

// ---- requests and responses ---------------------------------------------------------------------

/** A DER TimeStampReq over a SHA-256 imprint, asking for the signer certificate. */
export function buildTimeStampRequest (imprint: Uint8Array, nonce: bigint): Uint8Array {
  if (imprint.length !== 32) throw new Error('buildTimeStampRequest: the imprint must be a SHA-256 digest')
  return seq(uint(1), seq(seq(oid(OID.sha256), derNull()), octets(imprint)), uint(nonce), bool(true))
}

export type TimeStampResponse =
  | { ok: true, token: Uint8Array, status: number }
  | { ok: false, reason: 'malformed-response' | 'rejected' | 'no-token', detail: string }

/** The token out of a DER TimeStampResp. Status 0 (granted) and 1 (grantedWithMods) carry one. */
export function parseTimeStampResponse (der: Uint8Array): TimeStampResponse {
  try {
    const parts = children(expectTag(parseDer(der), TAG.SEQUENCE, 'TimeStampResp'))
    const statusInfo = children(expectTag(parts[0], TAG.SEQUENCE, 'PKIStatusInfo'))
    const status = readSmallInt(statusInfo[0]!)
    if (status !== 0 && status !== 1) return { ok: false, reason: 'rejected', detail: `the TSA refused the request with status ${status}` }
    if (parts[1] === undefined) return { ok: false, reason: 'no-token', detail: 'the TSA granted the request but sent no token' }
    return { ok: true, token: Uint8Array.from(parts[1].raw), status }
  } catch (err) {
    return { ok: false, reason: 'malformed-response', detail: err instanceof Error ? err.message : String(err) }
  }
}

// ---- token verification -------------------------------------------------------------------------

/** A TSA's pinned certificate: the signer itself, or the CA that issued the signer. */
export interface TimestampAnchor {
  certificate: ParsedCertificate
}

export type TokenFailure =
  | 'malformed-token' | 'not-a-timestamp' | 'imprint-mismatch' | 'nonce-mismatch' | 'unsupported-algorithm'
  | 'message-digest-mismatch' | 'signer-not-found' | 'bad-signature' | 'signing-certificate-mismatch'
  | 'not-a-timestamping-certificate' | 'certificate-expired' | 'untrusted-signer'

export type TokenVerification =
  | {
    ok: true
    /** epoch ms the TSA states */
    genTime: number
    /** stated accuracy in ms (0 when the token states none) */
    accuracyMs: number
    /** index into the anchors that vouched for the signer */
    anchorIndex: number
    /** the TSTInfo serial number, hex */
    serial: string
  }
  | { ok: false, reason: TokenFailure, detail: string }

const fail = (reason: TokenFailure, detail: string): TokenVerification => ({ ok: false, reason, detail })

const hex = (b: Uint8Array): string => Array.from(b, x => x.toString(16).padStart(2, '0')).join('')

interface TstInfo { imprintAlg: string, imprint: Uint8Array, serial: string, genTime: number, accuracyMs: number, nonce: bigint | null }

function parseTstInfo (der: Uint8Array): TstInfo {
  const parts = children(expectTag(parseDer(der), TAG.SEQUENCE, 'TSTInfo'))
  if (readSmallInt(parts[0]!) !== 1) throw new Error('TSTInfo version is not 1')
  const [algId, hashed] = children(expectTag(parts[2], TAG.SEQUENCE, 'messageImprint'))
  const serial = hex(expectTag(parts[3], TAG.INTEGER, 'serial number').content)
  const genTime = readTime(expectTag(parts[4], TAG.GENERALIZED_TIME, 'genTime'))
  let accuracyMs = 0
  let nonce: bigint | null = null
  for (const p of parts.slice(5)) {
    if (p.tag === TAG.SEQUENCE) {
      for (const a of children(p)) {
        if (a.tag === TAG.INTEGER) accuracyMs += readSmallInt(a) * 1000
        else if (a.tag === ctx(0, false)) accuracyMs += readSmallInt({ ...a, tag: TAG.INTEGER })
        else if (a.tag === ctx(1, false)) accuracyMs += Math.ceil(readSmallInt({ ...a, tag: TAG.INTEGER }) / 1000)
      }
    } else if (p.tag === TAG.INTEGER) {
      nonce = readUint(p)
    }
  }
  return {
    imprintAlg: algorithmOid(algId, 'imprint algorithm'),
    imprint: expectTag(hashed, TAG.OCTET_STRING, 'hashedMessage').content,
    serial,
    genTime,
    accuracyMs,
    nonce
  }
}

interface SignerInfoParts {
  sid: { issuer: Uint8Array, serial: Uint8Array } | { keyId: Uint8Array }
  digestAlg: string
  signedAttrs: DerNode
  signatureAlg: string
  signature: Uint8Array
}

function parseSignerInfo (node: DerNode): SignerInfoParts {
  const p = children(expectTag(node, TAG.SEQUENCE, 'SignerInfo'))
  let sid: SignerInfoParts['sid']
  if (p[1]!.tag === TAG.SEQUENCE) {
    const [issuer, serial] = children(p[1]!)
    sid = { issuer: issuer!.raw, serial: expectTag(serial, TAG.INTEGER, 'signer serial').content }
  } else if (p[1]!.tag === ctx(0, false)) {
    sid = { keyId: p[1]!.content }
  } else {
    throw new Error('unknown signer identifier')
  }
  const signedAttrs = expectTag(p[3], ctx(0), 'signedAttrs')
  return {
    sid,
    digestAlg: algorithmOid(p[2], 'digest algorithm'),
    signedAttrs,
    signatureAlg: algorithmOid(p[4], 'signature algorithm'),
    signature: expectTag(p[5], TAG.OCTET_STRING, 'signature').content
  }
}

function attributes (signedAttrs: DerNode): Map<string, DerNode[]> {
  const out = new Map<string, DerNode[]>()
  for (const attr of children(signedAttrs)) {
    const [type, values] = children(expectTag(attr, TAG.SEQUENCE, 'attribute'))
    const id = readOid(type!)
    if (out.has(id)) throw new Error(`attribute ${id} appears twice`)
    const vs = children(expectTag(values, TAG.SET, 'attribute values'))
    if (vs.length !== 1) throw new Error(`attribute ${id} does not hold exactly one value`)
    out.set(id, vs)
  }
  return out
}

/** The first ESSCertID / ESSCertIDv2 of a signing-certificate attribute: its hash algorithm and hash. */
function essCertHash (attrs: Map<string, DerNode[]>): { alg: string, hash: Uint8Array } | null {
  const v2 = attrs.get(OID.signingCertificateV2)?.[0]
  if (v2 !== undefined) {
    const [certs] = children(expectTag(v2, TAG.SEQUENCE, 'SigningCertificateV2'))
    const [first] = children(expectTag(certs, TAG.SEQUENCE, 'ESSCertIDv2 list'))
    const id = children(expectTag(first, TAG.SEQUENCE, 'ESSCertIDv2'))
    if (id[0]!.tag === TAG.SEQUENCE) return { alg: algorithmOid(id[0], 'ESS hash algorithm'), hash: expectTag(id[1], TAG.OCTET_STRING, 'certHash').content }
    return { alg: OID.sha256, hash: expectTag(id[0], TAG.OCTET_STRING, 'certHash').content }
  }
  const v1 = attrs.get(OID.signingCertificate)?.[0]
  if (v1 !== undefined) {
    const [certs] = children(expectTag(v1, TAG.SEQUENCE, 'SigningCertificate'))
    const [first] = children(expectTag(certs, TAG.SEQUENCE, 'ESSCertID list'))
    const id = children(expectTag(first, TAG.SEQUENCE, 'ESSCertID'))
    return { alg: OID.sha1, hash: expectTag(id[0], TAG.OCTET_STRING, 'certHash').content }
  }
  return null
}

function signerMatches (cert: ParsedCertificate, sid: SignerInfoParts['sid']): boolean {
  if ('keyId' in sid) return cert.subjectKeyId !== null && bytesEqual(cert.subjectKeyId, sid.keyId)
  return bytesEqual(cert.issuer, sid.issuer) && bytesEqual(cert.serial, sid.serial)
}

const within = (c: ParsedCertificate, t: number): boolean => c.notBefore <= t && t <= c.notAfter

/**
 * Verify one DER TimeStampToken over `imprint` (a SHA-256 digest) against the network's anchors.
 * `nonce` is checked when given (right after a request; stored tokens are checked without it).
 */
export function verifyTimeStampToken (
  token: Uint8Array, opts: { imprint: Uint8Array, anchors: readonly TimestampAnchor[], nonce?: bigint }
): TokenVerification {
  let tst: TstInfo
  let tstDer: Uint8Array
  let signer: SignerInfoParts
  let embedded: ParsedCertificate[] = []
  try {
    const [type, wrapped] = children(expectTag(parseDer(token), TAG.SEQUENCE, 'ContentInfo'))
    if (readOid(type!) !== OID.signedData) return fail('not-a-timestamp', 'the token is not a CMS SignedData')
    const [signedData] = children(expectTag(wrapped, ctx(0), 'SignedData wrapper'))
    const sd = children(expectTag(signedData, TAG.SEQUENCE, 'SignedData'))
    const [eType, eContent] = children(expectTag(sd[2], TAG.SEQUENCE, 'encapContentInfo'))
    if (readOid(eType!) !== OID.tstInfo) return fail('not-a-timestamp', 'the signed content is not a TSTInfo')
    const [eOctets] = children(expectTag(eContent, ctx(0), 'eContent'))
    tstDer = expectTag(eOctets, TAG.OCTET_STRING, 'eContent octets').content
    tst = parseTstInfo(tstDer)
    let signerSet: DerNode | undefined
    for (const node of sd.slice(3)) {
      if (node.tag === ctx(0)) embedded = children(node).filter(c => c.tag === TAG.SEQUENCE).map(c => parseCertificate(Uint8Array.from(c.raw)))
      else if (node.tag === TAG.SET) signerSet = node
    }
    const signers = children(expectTag(signerSet, TAG.SET, 'signerInfos'))
    if (signers.length !== 1) return fail('malformed-token', `a timestamp token has one signer, this one has ${signers.length}`)
    signer = parseSignerInfo(signers[0]!)
  } catch (err) {
    return fail('malformed-token', err instanceof Error ? err.message : String(err))
  }

  if (tst.imprintAlg !== OID.sha256 || !bytesEqual(tst.imprint, opts.imprint)) return fail('imprint-mismatch', 'the token stamps another hash')
  if (opts.nonce !== undefined && tst.nonce !== opts.nonce) return fail('nonce-mismatch', 'the token does not answer this request')

  let attrs: Map<string, DerNode[]>
  let ess: { alg: string, hash: Uint8Array } | null
  try {
    attrs = attributes(signer.signedAttrs)
    const ct = attrs.get(OID.contentType)?.[0]
    if (ct === undefined || readOid(ct) !== OID.tstInfo) return fail('not-a-timestamp', 'the signed content type is not TSTInfo')
    const md = attrs.get(OID.messageDigest)?.[0]
    const hash = HASHES[signer.digestAlg]
    if (hash === undefined) return fail('unsupported-algorithm', `digest algorithm ${signer.digestAlg}`)
    if (md === undefined || !bytesEqual(expectTag(md, TAG.OCTET_STRING, 'messageDigest').content, hash(tstDer))) {
      return fail('message-digest-mismatch', 'the signed digest is not the digest of the TSTInfo')
    }
    ess = essCertHash(attrs)
  } catch (err) {
    return fail('malformed-token', err instanceof Error ? err.message : String(err))
  }
  if (ess === null) return fail('signing-certificate-mismatch', 'the token names no signing certificate')
  if (!(signer.signatureAlg in SIG_HASH)) return fail('unsupported-algorithm', `signature algorithm ${signer.signatureAlg}`)

  const candidates = [...embedded, ...opts.anchors.map(a => a.certificate)]
  const cert = candidates.find(c => signerMatches(c, signer.sid))
  if (cert === undefined) return fail('signer-not-found', 'no certificate in the token or the anchors matches the signer')
  const essHash = ess.alg === OID.sha1 ? sha1 : HASHES[ess.alg]
  if (essHash === undefined) return fail('unsupported-algorithm', `ESS hash algorithm ${ess.alg}`)
  if (!bytesEqual(essHash(cert.der), ess.hash)) return fail('signing-certificate-mismatch', 'the signed certificate hash is not the signer certificate')
  if (!verifySignature(cert.key, signer.signatureAlg, signer.digestAlg, retag(signer.signedAttrs.raw, TAG.SET), signer.signature)) {
    return fail('bad-signature', 'the TSA signature does not verify')
  }
  if (cert.extKeyUsage === null || !cert.extKeyUsage.includes(OID.timeStamping)) {
    return fail('not-a-timestamping-certificate', 'the signer certificate lacks the timeStamping key usage')
  }
  if (!within(cert, tst.genTime)) return fail('certificate-expired', 'the signer certificate is not valid at genTime')

  for (let i = 0; i < opts.anchors.length; i++) {
    const anchor = opts.anchors[i]!.certificate
    if (bytesEqual(anchor.der, cert.der)) return ok(tst, i)
  }
  for (let i = 0; i < opts.anchors.length; i++) {
    const anchor = opts.anchors[i]!.certificate
    if (!anchor.isCa || !bytesEqual(anchor.subject, cert.issuer) || !within(anchor, tst.genTime)) continue
    if (verifySignature(anchor.key, cert.signatureAlgorithm, null, cert.tbs, cert.signature)) return ok(tst, i)
  }
  return fail('untrusted-signer', 'the signer certificate is neither a pinned TSA certificate nor issued by one')
}

function ok (tst: TstInfo, anchorIndex: number): TokenVerification {
  return { ok: true, genTime: tst.genTime, accuracyMs: tst.accuracyMs, anchorIndex, serial: tst.serial }
}
