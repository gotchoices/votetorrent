// relay-policy.spec.ts: T4 product rules F-S4-1 (keep a relay that is not a member) and F-S4-2 (a phone relays
// only with 4 or more members). Fixture ids are the ones relay-order.spec.ts uses.
import { expect } from 'chai'

import * as root from '../../src/index.js'
import {
  TRANSIENT_RELAY_MIN_MEMBERS,
  hasNonMemberRelay,
  transientRelayRefusal,
  type TransientRelayGateInput,
} from '../../src/common/relay-policy.js'

const S_ID = '12D3KooWBqKHipu5hGGcPt2Hk8noxN38ABAstFMPAvo4ASq3dCVe'
const R_ID = '12D3KooWSV9Cxp3zns7Uvu7pHXgkPYgmM8KewyfCfy2XBM7nm2y7'
const T_ID = '12D3KooWHvgnZvU9WJ8fCPrbmTxAyhUVRBBW6Ske3DuMnhBkq9pM'
const S = `/dns4/tunnel.inspiringlab.com.np/tcp/443/wss/p2p/${S_ID}`
const R = `/ip4/192.168.10.20/tcp/4011/ws/p2p/${R_ID}`
const R_OTHER = `/ip4/10.0.0.5/tcp/4011/ws/p2p/${R_ID}`
const T = `/ip4/192.168.10.21/tcp/4012/ws/p2p/${T_ID}`

const ok: TransientRelayGateInput = { foreground: true, directAddrConfirmed: true, unmetered: true, members: 4 }

describe('relay policy (T4 F-S4-1, F-S4-2)', () => {
  it('RP-1 a list keeps a non-member relay only when some relay is not a member, by peer id', () => {
    expect(hasNonMemberRelay([S, R], [R])).to.equal(true)
    expect(hasNonMemberRelay([R], [R])).to.equal(false)
    // another address of the same member relay is still that member
    expect(hasNonMemberRelay([R_OTHER], [R])).to.equal(false)
    expect(hasNonMemberRelay([R, T], [R, T])).to.equal(false)
    expect(hasNonMemberRelay([R, T], [])).to.equal(true)
    expect(hasNonMemberRelay([], [])).to.equal(false)
  })

  it('RP-2 a phone relays only in the foreground, on a confirmed direct address, unmetered, with 4+ members', () => {
    expect(TRANSIENT_RELAY_MIN_MEMBERS).to.equal(4)
    expect(transientRelayRefusal(ok)).to.equal(null)
    expect(transientRelayRefusal({ ...ok, members: 7 })).to.equal(null)
    expect(transientRelayRefusal({ ...ok, members: 3 })).to.equal('few-members')
    expect(transientRelayRefusal({ ...ok, members: 0 })).to.equal('few-members')
    expect(transientRelayRefusal({ ...ok, members: Number.NaN })).to.equal('few-members')
    expect(transientRelayRefusal({ ...ok, members: 4.5 })).to.equal('few-members')
    expect(transientRelayRefusal({ ...ok, foreground: false })).to.equal('background')
    expect(transientRelayRefusal({ ...ok, directAddrConfirmed: false })).to.equal('no-direct-addr')
    expect(transientRelayRefusal({ ...ok, unmetered: false })).to.equal('metered')
  })

  it('RP-3 the first failing gate is the one reported', () => {
    expect(transientRelayRefusal({ foreground: false, directAddrConfirmed: false, unmetered: false, members: 1 })).to.equal('background')
    expect(transientRelayRefusal({ ...ok, directAddrConfirmed: false, unmetered: false, members: 1 })).to.equal('no-direct-addr')
    expect(transientRelayRefusal({ ...ok, unmetered: false, members: 1 })).to.equal('metered')
  })

  it('RP-4 the package root exports the rules', () => {
    expect(root.hasNonMemberRelay).to.equal(hasNonMemberRelay)
    expect(root.transientRelayRefusal).to.equal(transientRelayRefusal)
    expect(root.TRANSIENT_RELAY_MIN_MEMBERS).to.equal(4)
  })
})
