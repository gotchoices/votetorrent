// dev-tsa.ts: a development timestamp authority (RFC 3161) for tests and host rigs.
//
// It makes a small CA and a timestamping certificate issued by it (ECDSA P-256), and answers
// TimeStampReq messages with signed tokens in the same format real TSAs use, so the verifier is
// exercised exactly as in production. Never list a development TSA on a production network: its keys
// live in process memory, or in whatever file the caller saves them to.

import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  TAG, bitString, bool, children, ctx, derNull, encode, expectTag, generalizedTime, octets, oid, parseDer,
  readOid, readUint, retag, seq, setOf, uint, utf8
} from './der.js'
import { OID } from './rfc3161.js'

const CN = '2.5.4.3'
const KEY_USAGE = '2.5.29.15'
const DEV_POLICY = '1.3.6.1.4.1.57264.9.1'

export interface DevTimestampAuthorityOptions {
  name?: string
  /** 32-byte P-256 secret keys; random when omitted */
  caKey?: Uint8Array
  signerKey?: Uint8Array
  /** certificate validity (epoch ms); defaults to one year either side of now */
  notBefore?: number
  notAfter?: number
  /** the clock genTime reads; Date.now by default */
  now?: () => number
  /** stated accuracy in seconds; none when 0 or omitted */
  accuracySeconds?: number
  /** pin the signer certificate itself instead of the CA */
  pinSigner?: boolean
}

export interface DevTimestampAuthority {
  /** the certificate a network pins for this TSA (the CA, or the signer with pinSigner) */
  anchor: Uint8Array
  caCertificate: Uint8Array
  signerCertificate: Uint8Array
  caKey: Uint8Array
  signerKey: Uint8Array
  /** a token over a SHA-256 imprint */
  stamp: (imprint: Uint8Array, opts?: { genTime?: number, nonce?: bigint }) => Uint8Array
  /** a DER TimeStampResp for a DER TimeStampReq */
  respond: (request: Uint8Array) => Uint8Array
}

const name = (cn: string): Uint8Array => seq(setOf(seq(oid(CN), utf8(cn))))

function extension (id: string, critical: boolean, value: Uint8Array): Uint8Array {
  return critical ? seq(oid(id), bool(true), octets(value)) : seq(oid(id), octets(value))
}

function certificate (opts: {
  serial: bigint, issuer: Uint8Array, subject: Uint8Array, notBefore: number, notAfter: number,
  publicKey: Uint8Array, extensions: Uint8Array[], issuerKey: Uint8Array
}): Uint8Array {
  const sigAlg = seq(oid(OID.ecdsaSha256))
  const tbs = seq(
    encode(ctx(0), uint(2)),
    uint(opts.serial),
    sigAlg,
    opts.issuer,
    seq(generalizedTime(opts.notBefore), generalizedTime(opts.notAfter)),
    opts.subject,
    seq(seq(oid(OID.ecPublicKey), oid(OID.p256)), bitString(opts.publicKey)),
    encode(ctx(3), seq(...opts.extensions))
  )
  const signature = p256.sign(sha256(tbs), opts.issuerKey, { prehash: false, format: 'der' })
  return seq(tbs, sigAlg, bitString(signature))
}

let serialCounter = 1n

export function createDevTimestampAuthority (options: DevTimestampAuthorityOptions = {}): DevTimestampAuthority {
  const now = options.now ?? (() => Date.now())
  const label = options.name ?? 'VoteTorrent development TSA'
  const year = 365 * 24 * 3600 * 1000
  const notBefore = options.notBefore ?? now() - year
  const notAfter = options.notAfter ?? now() + year
  const caKey = options.caKey ?? p256.utils.randomSecretKey()
  const signerKey = options.signerKey ?? p256.utils.randomSecretKey()
  const caName = name(`${label} CA`)
  const signerName = name(label)
  const caCertificate = certificate({
    serial: 1n,
    issuer: caName,
    subject: caName,
    notBefore,
    notAfter,
    publicKey: p256.getPublicKey(caKey, false),
    extensions: [extension(OID.basicConstraints, true, seq(bool(true))), extension(KEY_USAGE, true, encode(TAG.BIT_STRING, Uint8Array.of(1, 0x06)))],
    issuerKey: caKey
  })
  const signerCertificate = certificate({
    serial: 2n,
    issuer: caName,
    subject: signerName,
    notBefore,
    notAfter,
    publicKey: p256.getPublicKey(signerKey, false),
    extensions: [extension(OID.extKeyUsage, true, seq(oid(OID.timeStamping))), extension(KEY_USAGE, true, encode(TAG.BIT_STRING, Uint8Array.of(7, 0x80)))],
    issuerKey: caKey
  })

  const stamp = (imprint: Uint8Array, opts: { genTime?: number, nonce?: bigint } = {}): Uint8Array => {
    const accuracy = options.accuracySeconds !== undefined && options.accuracySeconds > 0 ? [seq(uint(options.accuracySeconds))] : []
    const tstInfo = seq(
      uint(1),
      oid(DEV_POLICY),
      seq(seq(oid(OID.sha256), derNull()), octets(imprint)),
      uint(serialCounter++),
      generalizedTime(opts.genTime ?? now()),
      ...accuracy,
      ...(opts.nonce !== undefined ? [uint(opts.nonce)] : [])
    )
    const attrs = setOf(
      seq(oid(OID.contentType), setOf(oid(OID.tstInfo))),
      seq(oid(OID.messageDigest), setOf(octets(sha256(tstInfo)))),
      seq(oid(OID.signingCertificateV2), setOf(seq(seq(seq(octets(sha256(signerCertificate)))))))
    )
    const signature = p256.sign(sha256(attrs), signerKey, { prehash: false, format: 'der' })
    const signerInfo = seq(
      uint(1),
      seq(caName, uint(2)),
      seq(oid(OID.sha256), derNull()),
      retag(attrs, ctx(0)),
      seq(oid(OID.ecdsaSha256)),
      octets(signature)
    )
    const signedData = seq(
      uint(3),
      setOf(seq(oid(OID.sha256), derNull())),
      seq(oid(OID.tstInfo), encode(ctx(0), octets(tstInfo))),
      encode(ctx(0), signerCertificate),
      setOf(signerInfo)
    )
    return seq(oid(OID.signedData), encode(ctx(0), signedData))
  }

  const respond = (request: Uint8Array): Uint8Array => {
    try {
      const parts = children(expectTag(parseDer(request), TAG.SEQUENCE, 'TimeStampReq'))
      const [alg, hashed] = children(expectTag(parts[1], TAG.SEQUENCE, 'messageImprint'))
      if (readOid(children(alg!)[0]!) !== OID.sha256) return seq(seq(uint(2)))
      const imprint = expectTag(hashed, TAG.OCTET_STRING, 'hashedMessage').content
      const nonceNode = parts.slice(2).find(p => p.tag === TAG.INTEGER)
      const token = stamp(Uint8Array.from(imprint), nonceNode === undefined ? {} : { nonce: readUint(nonceNode) })
      return seq(seq(uint(0)), token)
    } catch {
      return seq(seq(uint(2)))
    }
  }

  return {
    anchor: options.pinSigner === true ? signerCertificate : caCertificate,
    caCertificate,
    signerCertificate,
    caKey,
    signerKey,
    stamp,
    respond
  }
}
