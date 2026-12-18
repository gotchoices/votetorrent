import { expect } from 'chai'
import {
  advanceElectionClockTo,
  electionClock,
  electionNow,
  enableVirtualElectionClock,
  isVirtualElectionClockEnabled,
  resetElectionClockForTests
} from '../src/clock/election-clock.js'
import { nowCanonicalDatetime } from '../src/utils.js'

describe('election clock', () => {
  afterEach(() => resetElectionClockForTests())

  it('is wall time and refuses to move until a test daemon enables it', () => {
    expect(isVirtualElectionClockEnabled()).to.equal(false)
    expect(Math.abs(electionNow() - Date.now())).to.be.lessThan(50)
    expect(() => advanceElectionClockTo(Date.now() + 60_000)).to.throw('clock-disabled')
  })

  it('moves forward only, and the context.now of every signed write follows it', () => {
    enableVirtualElectionClock()
    const target = Date.UTC(2099, 0, 2, 3, 4, 5)
    const moved = advanceElectionClockTo(target)
    expect(moved.nowMs).to.be.at.least(target)
    expect(electionClock.now()).to.be.at.least(target)
    expect(nowCanonicalDatetime().startsWith('2099-01-02T03:04:0')).to.equal(true)
    expect(advanceElectionClockTo(target - 1_000).movedMs, 'never back').to.equal(0)
    expect(Date.now(), 'wall time is untouched').to.be.lessThan(target)
  })

  it('refuses a non-integer or non-positive target', () => {
    enableVirtualElectionClock()
    expect(() => advanceElectionClockTo(Number.NaN)).to.throw('clock-shape')
    expect(() => advanceElectionClockTo(0)).to.throw('clock-shape')
    expect(() => advanceElectionClockTo(1.5)).to.throw('clock-shape')
  })
})
