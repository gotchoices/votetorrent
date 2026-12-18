// `clock-advance` (src/verbs/clock-advance.ts) over the election clock (@votetorrent/vote-engine
// clock/election-clock.ts): refused unless the daemon enabled its virtual clock, refused on a reserved
// party, forward only, and every role serves it.

import { expect } from 'chai'
import { electionNow, enableVirtualElectionClock, resetElectionClockForTests } from '@votetorrent/vote-engine/rn'
import clockAdvance from '../src/verbs/clock-advance.js'
import { ROLE_VERB_ENTRIES } from '../src/daemon/registries.js'
import type { VerbContext } from '../src/daemon/verb-context.js'

const ctxFor = (partyId: string): VerbContext => ({ partyId } as unknown as VerbContext)

async function codeOf (p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p
    return undefined
  } catch (e) {
    return (e as { code?: string }).code
  }
}

describe('clock-advance verb', () => {
  afterEach(() => resetElectionClockForTests())

  it('every role serves it', () => {
    for (const role of ['officer', 'keyholder', 'voter'] as const) expect(Object.keys(ROLE_VERB_ENTRIES[role]), role).to.include('clock-advance')
  })

  it('is refused clock-disabled on a daemon started without --virtual-election-clock, and production-party on a reserved party', async () => {
    expect(await codeOf(clockAdvance(ctxFor('party-x'), { toMs: String(Date.now() + 60_000) }))).to.equal('clock-disabled')
    enableVirtualElectionClock()
    expect(await codeOf(clockAdvance(ctxFor('votetorrent'), { toMs: String(Date.now() + 60_000) }))).to.equal('production-party')
  })

  it('jumps election time forward, never back, and leaves wall time alone', async () => {
    enableVirtualElectionClock()
    const target = Date.now() + 3_600_000
    const moved = (await clockAdvance(ctxFor('party-x'), { toMs: String(target) })) as { nowMs: number, offsetMs: number, movedMs: number }
    expect(moved.nowMs).to.be.at.least(target)
    expect(moved.offsetMs).to.be.greaterThan(3_500_000)
    expect(electionNow() - Date.now()).to.be.greaterThan(3_500_000)
    const back = (await clockAdvance(ctxFor('party-x'), { toMs: String(target - 600_000) })) as { movedMs: number }
    expect(back.movedMs, 'a target already passed does not move the clock').to.equal(0)
    expect(electionNow()).to.be.at.least(target)
  })

  it('reads the clock with no args and refuses a malformed target or an unknown arg', async () => {
    enableVirtualElectionClock()
    const read = (await clockAdvance(ctxFor('party-x'), {})) as { movedMs: number, offsetMs: number }
    expect(read).to.include({ movedMs: 0, offsetMs: 0 })
    expect(await codeOf(clockAdvance(ctxFor('party-x'), { toMs: 'soon' }))).to.equal('clock-args')
    expect(await codeOf(clockAdvance(ctxFor('party-x'), { toMs: '-5' }))).to.equal('clock-args')
    expect(await codeOf(clockAdvance(ctxFor('party-x'), { toMs: '1', extra: 'x' }))).to.equal('clock-args')
  })
})
