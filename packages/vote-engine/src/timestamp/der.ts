// der.ts: a small DER reader and writer for the RFC 3161 timestamp code.
//
// Signature checks need the exact bytes that were signed (a certificate's TBS part, a signer's
// signed attributes, the TSTInfo content). A plain tag-length-value reader keeps every element's raw
// bytes, so nothing is re-encoded before it is hashed. Pure: no Node globals, safe on Hermes.
//
// The reader refuses indefinite lengths, lengths past the buffer and non-minimal length forms; a
// timestamp token is DER, so anything else is not one.

export class DerError extends Error {
  constructor (message: string) {
    super(message)
    this.name = 'DerError'
  }
}

export interface DerNode {
  /** the full identifier octet (class, constructed bit, number); only low tag numbers are supported */
  tag: number
  /** the element's own bytes: header and content */
  raw: Uint8Array
  /** the content bytes only */
  content: Uint8Array
}

export const TAG = Object.freeze({
  BOOLEAN: 0x01,
  INTEGER: 0x02,
  BIT_STRING: 0x03,
  OCTET_STRING: 0x04,
  NULL: 0x05,
  OID: 0x06,
  UTF8_STRING: 0x0c,
  PRINTABLE_STRING: 0x13,
  UTC_TIME: 0x17,
  GENERALIZED_TIME: 0x18,
  SEQUENCE: 0x30,
  SET: 0x31
})

/** Context-specific tag number n, constructed when `constructed` is true. */
export const ctx = (n: number, constructed = true): number => (constructed ? 0xa0 : 0x80) | n

/** Read one element at `offset`; returns it and the offset just past it. */
export function readNode (buf: Uint8Array, offset = 0): { node: DerNode, next: number } {
  if (offset + 2 > buf.length) throw new DerError('truncated element header')
  const tag = buf[offset]!
  if ((tag & 0x1f) === 0x1f) throw new DerError('high tag numbers are not supported')
  let len = buf[offset + 1]!
  let pos = offset + 2
  if (len & 0x80) {
    const n = len & 0x7f
    if (n === 0) throw new DerError('indefinite length is not DER')
    if (n > 4) throw new DerError('length too large')
    if (pos + n > buf.length) throw new DerError('truncated length')
    len = 0
    for (let i = 0; i < n; i++) len = len * 256 + buf[pos + i]!
    if (buf[pos] === 0 || len < 0x80) throw new DerError('non-minimal length')
    pos += n
  }
  const end = pos + len
  if (end > buf.length) throw new DerError('element runs past the buffer')
  return { node: { tag, raw: buf.subarray(offset, end), content: buf.subarray(pos, end) }, next: end }
}

/** Parse a whole buffer as exactly one element. */
export function parseDer (buf: Uint8Array): DerNode {
  const { node, next } = readNode(buf, 0)
  if (next !== buf.length) throw new DerError('trailing bytes after the element')
  return node
}

/** The child elements of a constructed element. */
export function children (node: DerNode): DerNode[] {
  if ((node.tag & 0x20) === 0) throw new DerError('element is not constructed')
  const out: DerNode[] = []
  let pos = 0
  while (pos < node.content.length) {
    const { node: child, next } = readNode(node.content, pos)
    out.push(child)
    pos = next
  }
  return out
}

export function expectTag (node: DerNode | undefined, tag: number, what: string): DerNode {
  if (node === undefined) throw new DerError(`${what} is missing`)
  if (node.tag !== tag) throw new DerError(`${what} has tag 0x${node.tag.toString(16)}, expected 0x${tag.toString(16)}`)
  return node
}

/** Dotted-decimal text of an OBJECT IDENTIFIER element. */
export function readOid (node: DerNode): string {
  expectTag(node, TAG.OID, 'object identifier')
  const b = node.content
  if (b.length === 0) throw new DerError('empty object identifier')
  const parts: number[] = []
  let value = 0
  for (let i = 0; i < b.length; i++) {
    value = value * 128 + (b[i]! & 0x7f)
    if (value > Number.MAX_SAFE_INTEGER) throw new DerError('object identifier arc too large')
    if ((b[i]! & 0x80) === 0) {
      if (parts.length === 0) {
        const first = value < 80 ? Math.floor(value / 40) : 2
        parts.push(first, value - first * 40)
      } else {
        parts.push(value)
      }
      value = 0
    } else if (i === b.length - 1) {
      throw new DerError('object identifier ends mid-arc')
    }
  }
  return parts.join('.')
}

/** An INTEGER element as a non-negative bigint (two's complement, so a negative value is refused). */
export function readUint (node: DerNode): bigint {
  expectTag(node, TAG.INTEGER, 'integer')
  const b = node.content
  if (b.length === 0) throw new DerError('empty integer')
  if (b[0]! & 0x80) throw new DerError('negative integer')
  let v = 0n
  for (const x of b) v = (v << 8n) | BigInt(x)
  return v
}

/** A small INTEGER as a number. */
export function readSmallInt (node: DerNode): number {
  const v = readUint(node)
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new DerError('integer too large')
  return Number(v)
}

/** The bytes of a BIT STRING with no unused bits. */
export function readBitString (node: DerNode): Uint8Array {
  expectTag(node, TAG.BIT_STRING, 'bit string')
  if (node.content.length === 0 || node.content[0] !== 0) throw new DerError('bit string with unused bits')
  return node.content.subarray(1)
}

const digits = (s: string): boolean => /^\d+$/.test(s)

/**
 * A GeneralizedTime (RFC 3161: YYYYMMDDhhmmss[.f+]Z) or UTCTime (YYMMDDhhmmssZ) element as epoch ms.
 * Fractions past milliseconds are dropped (rounded down).
 */
export function readTime (node: DerNode): number {
  const text = String.fromCharCode(...node.content)
  let y: number, rest: string
  if (node.tag === TAG.GENERALIZED_TIME) {
    if (!/^\d{14}(\.\d+)?Z$/.test(text)) throw new DerError('GeneralizedTime is not YYYYMMDDhhmmss[.f]Z')
    y = Number(text.slice(0, 4))
    rest = text.slice(4)
  } else if (node.tag === TAG.UTC_TIME) {
    if (!/^\d{12}Z$/.test(text)) throw new DerError('UTCTime is not YYMMDDhhmmssZ')
    const yy = Number(text.slice(0, 2))
    y = yy >= 50 ? 1900 + yy : 2000 + yy
    rest = text.slice(2)
  } else {
    throw new DerError('not a time element')
  }
  const mo = Number(rest.slice(0, 2))
  const d = Number(rest.slice(2, 4))
  const h = Number(rest.slice(4, 6))
  const mi = Number(rest.slice(6, 8))
  const s = Number(rest.slice(8, 10))
  let ms = 0
  const dot = rest.indexOf('.')
  if (dot >= 0) {
    const frac = rest.slice(dot + 1, rest.length - 1)
    if (!digits(frac) || frac.endsWith('0')) throw new DerError('GeneralizedTime fraction is not DER')
    ms = Math.floor(Number(`0.${frac}`) * 1000)
  }
  const t = Date.UTC(y, mo - 1, d, h, mi, s, ms)
  const back = new Date(t)
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || h > 23 || mi > 59 || s > 59) {
    throw new DerError('time out of range')
  }
  return t
}

// ---- writer -------------------------------------------------------------------------------------

function lengthBytes (n: number): number[] {
  if (n < 0x80) return [n]
  const out: number[] = []
  let v = n
  while (v > 0) {
    out.unshift(v & 0xff)
    v = Math.floor(v / 256)
  }
  return [0x80 | out.length, ...out]
}

export function concatBytes (...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let pos = 0
  for (const p of parts) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

/** One element from its identifier octet and content bytes. */
export function encode (tag: number, content: Uint8Array): Uint8Array {
  return concatBytes(Uint8Array.from([tag, ...lengthBytes(content.length)]), content)
}

export const seq = (...items: Uint8Array[]): Uint8Array => encode(TAG.SEQUENCE, concatBytes(...items))

/** A SET OF, its elements sorted by their encodings (DER). */
export function setOf (...items: Uint8Array[]): Uint8Array {
  const sorted = [...items].sort((a, b) => {
    const n = Math.min(a.length, b.length)
    for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i]! - b[i]!
    return a.length - b.length
  })
  return encode(TAG.SET, concatBytes(...sorted))
}

export const octets = (b: Uint8Array): Uint8Array => encode(TAG.OCTET_STRING, b)
export const bitString = (b: Uint8Array): Uint8Array => encode(TAG.BIT_STRING, concatBytes(Uint8Array.of(0), b))
export const derNull = (): Uint8Array => Uint8Array.of(TAG.NULL, 0)
export const bool = (v: boolean): Uint8Array => Uint8Array.of(TAG.BOOLEAN, 1, v ? 0xff : 0)
export const utf8 = (s: string): Uint8Array => encode(TAG.UTF8_STRING, new TextEncoder().encode(s))

/** A non-negative INTEGER. */
export function uint (v: bigint | number): Uint8Array {
  let n = BigInt(v)
  if (n < 0n) throw new DerError('negative integer')
  const bytes: number[] = []
  do {
    bytes.unshift(Number(n & 0xffn))
    n >>= 8n
  } while (n > 0n)
  if (bytes[0]! & 0x80) bytes.unshift(0)
  return encode(TAG.INTEGER, Uint8Array.from(bytes))
}

export function oid (dotted: string): Uint8Array {
  const arcs = dotted.split('.').map(Number)
  if (arcs.length < 2 || arcs.some(a => !Number.isSafeInteger(a) || a < 0)) throw new DerError(`bad object identifier ${dotted}`)
  const out: number[] = []
  const push = (v: number): void => {
    const chunk: number[] = [v & 0x7f]
    let x = Math.floor(v / 128)
    while (x > 0) {
      chunk.unshift((x & 0x7f) | 0x80)
      x = Math.floor(x / 128)
    }
    out.push(...chunk)
  }
  push(arcs[0]! * 40 + arcs[1]!)
  for (const a of arcs.slice(2)) push(a)
  return encode(TAG.OID, Uint8Array.from(out))
}

const pad = (n: number, w: number): string => String(n).padStart(w, '0')

/** GeneralizedTime with milliseconds when they are not zero (trailing zeros dropped, as DER requires). */
export function generalizedTime (ms: number): Uint8Array {
  const d = new Date(ms)
  let text = `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1, 2)}${pad(d.getUTCDate(), 2)}${pad(d.getUTCHours(), 2)}${pad(d.getUTCMinutes(), 2)}${pad(d.getUTCSeconds(), 2)}`
  const frac = d.getUTCMilliseconds()
  if (frac !== 0) text += `.${pad(frac, 3).replace(/0+$/, '')}`
  return encode(TAG.GENERALIZED_TIME, new TextEncoder().encode(`${text}Z`))
}

/** Replace the identifier octet of an encoded element (an IMPLICIT tag, or back to SET OF). */
export function retag (encoded: Uint8Array, tag: number): Uint8Array {
  const out = Uint8Array.from(encoded)
  out[0] = tag
  return out
}

export function bytesEqual (a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}
