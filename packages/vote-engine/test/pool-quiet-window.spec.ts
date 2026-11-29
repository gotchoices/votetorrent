// The pool quiet window: one release default, and a bounded configured value (the send flow's poolQuietMs).
import { expect } from 'chai'
import { POOL_QUIET_MS_DEFAULT, POOL_QUIET_MS_MAX, POOL_QUIET_MS_MIN, resolvePoolQuietMs } from '../src/pool/index.js'

describe('pool quiet window', () => {
  it('the default lies within the configurable bounds', () => {
    expect(POOL_QUIET_MS_DEFAULT).to.be.at.least(POOL_QUIET_MS_MIN)
    expect(POOL_QUIET_MS_DEFAULT).to.be.at.most(POOL_QUIET_MS_MAX)
  })

  it('takes a configured value within bounds, the bounds themselves included', () => {
    expect(resolvePoolQuietMs(5_000)).to.equal(5_000)
    expect(resolvePoolQuietMs(POOL_QUIET_MS_MIN)).to.equal(POOL_QUIET_MS_MIN)
    expect(resolvePoolQuietMs(POOL_QUIET_MS_MAX)).to.equal(POOL_QUIET_MS_MAX)
  })

  it('falls back to the default for absent, out-of-range or non-finite values', () => {
    for (const v of [undefined, 0, POOL_QUIET_MS_MIN - 1, POOL_QUIET_MS_MAX + 1, Number.NaN, Number.POSITIVE_INFINITY, -5]) {
      expect(resolvePoolQuietMs(v), String(v)).to.equal(POOL_QUIET_MS_DEFAULT)
    }
  })
})
