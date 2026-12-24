/**
 * join-code-timeout.spec.ts — the optional join timeout a code carries (set by the officer in
 * Network details, used by every joining device).
 *
 *   JT-1  absent by default: the code is byte-identical to a code without the field
 *   JT-2  a set timeout round-trips in v1 and v2
 *   JT-3  the decoder refuses an out-of-range or non-integer timeout as malformed
 *   JT-4  the encoder refuses an out-of-range timeout with a closed message
 *   JT-5  an older decoder's key set still matches a default code (compatibility pin)
 */
import { expect } from 'chai'
import {
  decodeNetworkJoinCode,
  encodeNetworkJoinCode,
  isValidJoinTimeoutMs,
  MAX_JOIN_TIMEOUT_MS,
  MIN_JOIN_TIMEOUT_MS,
  NETWORK_JOIN_CODE_PREFIX_V2,
  type NetworkJoinCode
} from '../src/networks/join-code.js'
import { mintInvitation, randomCadreInvitation, randomJoinAnchor } from './fixtures/join-code-fixtures.js'

function b64u (text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
function unb64u (text: string): string {
  return atob(text.replace(/-/g, '+').replace(/_/g, '/'))
}

function makeCode (v: 1 | 2): NetworkJoinCode {
  const inv = randomCadreInvitation({ members: 1 })
  return { v, invitation: mintInvitation(inv), ...randomJoinAnchor({}) }
}

/** The decoded JSON body of a v2 code. */
function bodyOf (text: string): Record<string, unknown> {
  return JSON.parse(unb64u(text.slice(NETWORK_JOIN_CODE_PREFIX_V2.length))) as Record<string, unknown>
}

describe('join code: optional join timeout (JT)', () => {
  it('JT-1 a code without a timeout has no joinTimeoutMs on the wire or after decode', () => {
    const text = encodeNetworkJoinCode(makeCode(2))
    expect(Object.keys(bodyOf(text))).to.not.include('joinTimeoutMs')
    const decoded = decodeNetworkJoinCode(text)
    if (!decoded.ok) throw new Error('JT-1: expected ok')
    expect('joinTimeoutMs' in decoded.code).to.equal(false)
  })

  it('JT-2 a set timeout round-trips in both forms', () => {
    for (const v of [1, 2] as const) {
      for (const ms of [MIN_JOIN_TIMEOUT_MS, 5 * 60_000, MAX_JOIN_TIMEOUT_MS]) {
        const code = { ...makeCode(v), joinTimeoutMs: ms }
        const decoded = decodeNetworkJoinCode(encodeNetworkJoinCode(code))
        if (!decoded.ok) throw new Error(`JT-2: expected ok (v${v}, ${ms})`)
        expect(decoded.code.joinTimeoutMs, `v${v} ${ms}`).to.equal(ms)
        expect(decoded.code.invitation).to.equal(code.invitation)
      }
    }
  })

  it('JT-3 an out-of-range, fractional or non-number timeout on the wire is malformed', () => {
    const good = bodyOf(encodeNetworkJoinCode({ ...makeCode(2), joinTimeoutMs: 5 * 60_000 }))
    for (const bad of [MIN_JOIN_TIMEOUT_MS - 1, MAX_JOIN_TIMEOUT_MS + 1, 90_000.5, '300000', null, -1, 0]) {
      const text = NETWORK_JOIN_CODE_PREFIX_V2 + b64u(JSON.stringify({ ...good, joinTimeoutMs: bad }))
      expect(decodeNetworkJoinCode(text), String(bad)).to.deep.equal({ ok: false, reason: 'malformed' })
    }
    const text = NETWORK_JOIN_CODE_PREFIX_V2 + b64u(JSON.stringify(good))
    expect(decodeNetworkJoinCode(text).ok, 'positive control').to.equal(true)
  })

  it('JT-4 the encoder refuses an out-of-range timeout with a closed message', () => {
    for (const ms of [MIN_JOIN_TIMEOUT_MS - 1, MAX_JOIN_TIMEOUT_MS + 1, 1.5]) {
      let message = ''
      try { encodeNetworkJoinCode({ ...makeCode(2), joinTimeoutMs: ms }) } catch (e) { message = (e as Error).message }
      expect(message, String(ms)).to.equal('encodeNetworkJoinCode: the join timeout is out of range')
    }
  })

  it('JT-5 a default code keeps exactly the key set older decoders require', () => {
    expect(Object.keys(bodyOf(encodeNetworkJoinCode(makeCode(2)))).sort())
      .to.deep.equal(['digest', 'genesis', 'invitation', 'name', 'networkHash', 'v'])
  })

  it('isValidJoinTimeoutMs bounds', () => {
    expect(isValidJoinTimeoutMs(MIN_JOIN_TIMEOUT_MS)).to.equal(true)
    expect(isValidJoinTimeoutMs(MAX_JOIN_TIMEOUT_MS)).to.equal(true)
    expect(isValidJoinTimeoutMs(MIN_JOIN_TIMEOUT_MS - 1)).to.equal(false)
    expect(isValidJoinTimeoutMs(Number.NaN)).to.equal(false)
  })
})
