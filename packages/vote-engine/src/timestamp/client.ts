// client.ts: requesting RFC 3161 tokens over HTTP (RFC 3161 section 3.4: POST application/timestamp-query).
//
// Every token is verified against the authority's pinned certificate, with the request's nonce, before
// it is returned, so nothing unverified is ever stored. Failures are typed results, never thrown.

import { randomBytes } from '@noble/hashes/utils.js'
import { buildTimeStampRequest, parseTimeStampResponse, verifyTimeStampToken } from './rfc3161.js'
import { derToText, type ResolvedTimestampAuthority, type TimestampPolicy } from './policy.js'

export type FetchLike = (url: string, init: { method: string, headers: Record<string, string>, body: Uint8Array, signal?: AbortSignal }) =>
  Promise<{ ok: boolean, status: number, arrayBuffer: () => Promise<ArrayBuffer> }>

export type TokenRequestResult =
  | { ok: true, token: string, genTime: number }
  | { ok: false, reason: 'no-anchor' | 'no-endpoint' | 'http-error' | 'timeout' | 'rejected' | 'invalid-token', detail: string }

function nonce64 (): bigint {
  let v = 0n
  for (const b of randomBytes(8)) v = (v << 8n) | BigInt(b)
  return v
}

/**
 * One token over `imprint` from one authority. `via: 'proxy'` (voter apps) uses only the entry's
 * proxy endpoint; `via: 'direct'` (authority servers) uses its url.
 */
export async function requestTimestampToken (
  authority: ResolvedTimestampAuthority,
  imprint: Uint8Array,
  opts: { fetch: FetchLike, via: 'proxy' | 'direct', timeoutMs?: number }
): Promise<TokenRequestResult> {
  if (authority.anchor === null) return { ok: false, reason: 'no-anchor', detail: authority.problem ?? 'no certificate' }
  const endpoint = opts.via === 'proxy' ? authority.proxy : authority.url
  if (endpoint === null) return { ok: false, reason: 'no-endpoint', detail: 'the authority lists no proxy for voter apps' }
  const nonce = nonce64()
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller !== null ? setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000) : null
  let body: Uint8Array
  try {
    const res = await opts.fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/timestamp-query', accept: 'application/timestamp-reply' },
      body: buildTimeStampRequest(imprint, nonce),
      ...(controller !== null ? { signal: controller.signal } : {})
    })
    if (!res.ok) return { ok: false, reason: 'http-error', detail: `HTTP ${res.status}` }
    body = new Uint8Array(await res.arrayBuffer())
  } catch (err) {
    const aborted = controller?.signal.aborted === true
    return { ok: false, reason: aborted ? 'timeout' : 'http-error', detail: err instanceof Error ? err.message : String(err) }
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
  const resp = parseTimeStampResponse(body)
  if (!resp.ok) return { ok: false, reason: 'rejected', detail: resp.detail }
  const v = verifyTimeStampToken(resp.token, { imprint, anchors: [authority.anchor], nonce })
  if (!v.ok) return { ok: false, reason: 'invalid-token', detail: `${v.reason}: ${v.detail}` }
  return { ok: true, token: derToText(resp.token), genTime: v.genTime }
}

/** Tokens over `imprint` from every authority of the policy (or only `only`), in parallel. */
export async function requestTimestampTokens (
  policy: TimestampPolicy,
  imprint: Uint8Array,
  opts: { fetch: FetchLike, via: 'proxy' | 'direct', timeoutMs?: number, only?: ReadonlySet<number> }
): Promise<{ tokens: string[], failures: Array<{ authority: string, reason: string, detail: string }> }> {
  const picked = policy.authorities.map((a, i) => ({ a, i })).filter(({ i }) => opts.only === undefined || opts.only.has(i))
  const results = await Promise.all(picked.map(async ({ a }) => await requestTimestampToken(a, imprint, opts)))
  const tokens: string[] = []
  const failures: Array<{ authority: string, reason: string, detail: string }> = []
  results.forEach((r, j) => {
    if (r.ok) tokens.push(r.token)
    else failures.push({ authority: picked[j]!.a.url, reason: r.reason, detail: r.detail })
  })
  return { tokens, failures }
}
