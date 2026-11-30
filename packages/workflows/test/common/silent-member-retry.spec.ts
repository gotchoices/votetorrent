import { expect } from 'chai'
import { isSilentMemberShortfall, retryOnceAfterSilentMember } from '../../src/common/silent-member-retry.js'

class PromiseShortfallError extends Error {
  constructor () { super('promise shortfall: approvals 1, needed 3'); this.name = 'PromiseShortfallError' }
}

describe('silent-member retry', () => {
  it('recognises a shortfall by name, by super-majority text, and inside a cause or an aggregate', () => {
    expect(isSilentMemberShortfall(new PromiseShortfallError())).to.equal(true)
    expect(isSilentMemberShortfall(new Error('supermajority failed'))).to.equal(true)
    expect(isSilentMemberShortfall(new Error('write failed', { cause: new PromiseShortfallError() }))).to.equal(true)
    expect(isSilentMemberShortfall(new AggregateError([new Error('x'), new PromiseShortfallError()]))).to.equal(true)
  })

  it('does not treat a rejection or another failure as a shortfall', () => {
    expect(isSilentMemberShortfall(new Error('super-majority rejected the transaction'))).to.equal(false)
    expect(isSilentMemberShortfall(new Error('invite-spent'))).to.equal(false)
    expect(isSilentMemberShortfall(undefined)).to.equal(false)
  })

  it('runs once more after a shortfall and returns the second outcome', async () => {
    let calls = 0
    const result = await retryOnceAfterSilentMember(async () => {
      calls++
      if (calls === 1) throw new PromiseShortfallError()
      return 'minted'
    })
    expect(result).to.equal('minted')
    expect(calls).to.equal(2)
  })

  it('retries at most once, and never after another failure', async () => {
    let calls = 0
    const shortfallTwice = retryOnceAfterSilentMember(async () => { calls++; throw new PromiseShortfallError() })
    await shortfallTwice.then(() => expect.fail('resolved'), (e) => expect((e as Error).name).to.equal('PromiseShortfallError'))
    expect(calls).to.equal(2)
    calls = 0
    await retryOnceAfterSilentMember(async () => { calls++; throw new Error('not-owner') }).catch(() => undefined)
    expect(calls).to.equal(1)
  })
})
