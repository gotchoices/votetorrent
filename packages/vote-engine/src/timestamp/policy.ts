// policy.ts: a network's timestamp authorities, read from Network.TimestampAuthorities and
// Network.NumberRequiredTSAs.
//
// Each entry is { url, certificate?, proxy? }:
//   - url: the TSA's RFC 3161 HTTP endpoint (authority servers call it directly)
//   - certificate: the pinned certificate (PEM, base64 or base64url DER), the TSA signer's own or the
//     CA that issues it. An entry without a readable certificate cannot vouch for anything.
//   - proxy: the endpoint voter apps use for this TSA. A token request carries only a hash, but the
//     TSA would see each voter's address and the time they voted, so a voter app never calls `url`
//     directly (doc/identity-provider-contract.md 7.1). With no proxy, voter apps do not stamp; the
//     authority's servers stamp every block instead.

import { fromBase64url, toBase64url } from '../pool/pool-codec.js'
import { parseCertificate, type TimestampAnchor } from './rfc3161.js'

export interface TimestampAuthorityEntry {
  url: string
  certificate?: string
  proxy?: string
}

export interface ResolvedTimestampAuthority {
  url: string
  proxy: string | null
  /** null when the entry has no readable certificate */
  anchor: TimestampAnchor | null
  /** why the anchor is null */
  problem?: string
}

export interface TimestampPolicy {
  /** distinct TSAs whose tokens a block needs; 0 means blocks are not timestamped */
  required: number
  authorities: ResolvedTimestampAuthority[]
}

export const NO_TIMESTAMPS: TimestampPolicy = Object.freeze({ required: 0, authorities: [] }) as TimestampPolicy

/** Certificate text (PEM, base64 or base64url) as DER bytes, or null. */
export function certificateBytes (text: unknown): Uint8Array | null {
  if (typeof text !== 'string') return null
  const body = text
    .replace(/-----BEGIN [A-Z ]+-----/g, '')
    .replace(/-----END [A-Z ]+-----/g, '')
    .replace(/\s+/g, '')
    .replace(/=+$/, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
  return body.length === 0 ? null : fromBase64url(body)
}

/** DER bytes as the base64url text this code stores (tokens) and accepts (certificates). */
export const derToText = (der: Uint8Array): string => toBase64url(der)

const anchorCache = new Map<string, TimestampAnchor | string>()

function anchorOf (text: unknown): TimestampAnchor | string {
  if (typeof text !== 'string' || text.length === 0) return 'no certificate'
  const hit = anchorCache.get(text)
  if (hit !== undefined) return hit
  const der = certificateBytes(text)
  let out: TimestampAnchor | string
  if (der === null) out = 'the certificate is not base64 or PEM'
  else {
    try {
      out = { certificate: parseCertificate(der) }
    } catch (err) {
      out = `the certificate does not parse: ${err instanceof Error ? err.message : String(err)}`
    }
  }
  if (anchorCache.size > 64) anchorCache.clear()
  anchorCache.set(text, out)
  return out
}

function asEntries (value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value)
      return Array.isArray(parsed) ? parsed : []
    } catch {
      return []
    }
  }
  return []
}

/** The policy from the Network row's two columns (JSON text or parsed values). Never throws. */
export function readTimestampPolicy (timestampAuthorities: unknown, numberRequired: unknown): TimestampPolicy {
  const n = typeof numberRequired === 'bigint' ? Number(numberRequired) : numberRequired
  const required = typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : 0
  const authorities: ResolvedTimestampAuthority[] = []
  for (const e of asEntries(timestampAuthorities)) {
    if (e === null || typeof e !== 'object') continue
    const entry = e as Record<string, unknown>
    if (typeof entry.url !== 'string') continue
    const anchor = anchorOf(entry.certificate)
    authorities.push({
      url: entry.url,
      proxy: typeof entry.proxy === 'string' && entry.proxy.length > 0 ? entry.proxy : null,
      anchor: typeof anchor === 'string' ? null : anchor,
      ...(typeof anchor === 'string' ? { problem: anchor } : {})
    })
  }
  return { required, authorities }
}

/** Why a policy cannot work, or null: more TSAs required than have readable certificates. */
export function timestampPolicyProblem (policy: TimestampPolicy): string | null {
  if (policy.required === 0) return null
  const usable = policy.authorities.filter(a => a.anchor !== null).length
  if (usable < policy.required) return `${policy.required} timestamp authorities are required but ${usable} have a readable certificate`
  return null
}
