// retimeable-signal-patch.spec.ts: guards the VoteTorrent yarn patch to retimeable-signal 1.0.1 (T4 step 4h).
// libp2p's circuit-relay-v2 server refreshes a reservation with `signal.reset(ttl)`. In 1.0.1 only the first
// reset moved the abort, so a relay dropped a live client's reservation at first refresh + TTL. Without the
// patch the first test aborts at about 2 x BASE, and the second aborts even though clear() was called.
import { expect } from 'chai'
import { retimeableSignal } from 'retimeable-signal'

const BASE = 80
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

describe('retimeable-signal patch: every reset() moves the abort', () => {
  it('three resets push the abort past the second reset', async () => {
    const t0 = Date.now()
    const s = retimeableSignal(BASE)
    let abortedAt: number | null = null
    s.addEventListener('abort', () => { abortedAt = Date.now() - t0 })
    await wait(BASE / 2); s.reset(BASE) // abort due at 1.5 x BASE
    await wait(BASE / 2); s.reset(BASE) // due at 2 x BASE
    await wait(BASE / 2); s.reset(BASE) // due at 2.5 x BASE; unpatched fires at 1.5 x BASE
    await wait(BASE / 2) // now 2 x BASE
    expect(abortedAt, 'aborted before the last reset was due').to.equal(null)
    await wait(BASE) // now 3 x BASE
    expect(abortedAt, 'never aborted after the last reset was due').to.not.equal(null)
    expect(abortedAt as unknown as number).to.be.at.least(Math.floor(2.5 * BASE) - 5)
  })

  it('clear() after several resets stops the abort', async () => {
    const s = retimeableSignal(BASE)
    await wait(BASE / 4); s.reset(BASE)
    await wait(BASE / 4); s.reset(BASE)
    s.clear()
    await wait(3 * BASE)
    expect(s.aborted).to.equal(false)
  })
})
