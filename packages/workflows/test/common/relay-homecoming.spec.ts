// relay-homecoming.spec.ts: T4 step 4d. A node that moved off its first-choice relay goes back once that relay
// takes it again, releases the lower one, and always hands the full list back. Fixture ids are the ones
// relay-order.spec.ts uses.
import { expect } from 'chai'

import * as root from '../../src/index.js'
import {
  heldPositions,
  superviseRelayHomecoming,
  type RelayHomecomingPort,
} from '../../src/common/relay-homecoming.js'

const S_ID = '12D3KooWBqKHipu5hGGcPt2Hk8noxN38ABAstFMPAvo4ASq3dCVe'
const R_ID = '12D3KooWSV9Cxp3zns7Uvu7pHXgkPYgmM8KewyfCfy2XBM7nm2y7'
const T_ID = '12D3KooWHvgnZvU9WJ8fCPrbmTxAyhUVRBBW6Ske3DuMnhBkq9pM'
const S = `/dns4/tunnel.inspiringlab.com.np/tcp/443/wss/p2p/${S_ID}`
const R = `/ip4/192.168.10.20/tcp/4011/ws/p2p/${R_ID}`
const T = `/ip4/192.168.10.21/tcp/4012/ws/p2p/${T_ID}`

/**
 * A node over a fake relay world: `up` relays answer and take a reservation, `held` is what the node holds now.
 * One circuit slot, as cadre-core gives a control node: a single-relay reserve lands only while none is held.
 */
function fakePort (init: { held: string[]; up: string[]; settled?: boolean }) {
  const held = new Set(init.held)
  const up = new Set(init.up)
  const calls: string[] = []
  let settled = init.settled ?? true
  const port: RelayHomecomingPort = {
    settled: () => settled,
    heldRelays: () => [...held],
    async reserve (addrs) {
      calls.push(`reserve ${addrs.length === 1 ? addrs[0] : `all(${addrs.length})`}`)
      if (addrs.length === 1 && up.has(addrs[0]!) && held.size === 0) held.add(addrs[0]!)
      return addrs.some((a) => held.has(a))
    },
    async release (addr) {
      calls.push(`release ${addr}`)
      held.delete(addr)
    },
    async probe (addr) {
      calls.push(`probe ${addr}`)
      return up.has(addr)
    },
  }
  return { port, held, up, calls, setSettled: (v: boolean) => { settled = v } }
}

const quiet = { checkMs: 1_000_000 }

describe('relay homecoming (T4 step 4d)', () => {
  it('RHC-1 heldPositions maps relays by peer id, ascending, ignoring relays not in the list', () => {
    const otherR = `/ip4/10.0.0.5/tcp/4011/ws/p2p/${R_ID}`
    expect(heldPositions([R, S, T], [T, otherR])).to.deep.equal([0, 2])
    expect(heldPositions([R, S], [T])).to.deep.equal([])
  })

  it('RHC-2 does nothing with one relay, while unsettled, with nothing held, or when already home', async () => {
    const one = fakePort({ held: [R], up: [R] })
    const h1 = superviseRelayHomecoming([R], one.port, quiet)
    expect(await h1.tick()).to.deep.equal({ kind: 'idle', reason: 'one-relay' })
    h1.stop()
    const uns = fakePort({ held: [S], up: [R, S], settled: false })
    const h2 = superviseRelayHomecoming([R, S], uns.port, quiet)
    expect(await h2.tick()).to.deep.equal({ kind: 'idle', reason: 'unsettled' })
    h2.stop()
    const none = fakePort({ held: [], up: [R, S] })
    const h3 = superviseRelayHomecoming([R, S], none.port, quiet)
    expect(await h3.tick()).to.deep.equal({ kind: 'idle', reason: 'none-held' })
    h3.stop()
    const home = fakePort({ held: [R], up: [R, S] })
    const h4 = superviseRelayHomecoming([R, S], home.port, quiet)
    expect(await h4.tick()).to.deep.equal({ kind: 'idle', reason: 'home' })
    h4.stop()
    for (const f of [one, uns, none, home]) expect(f.calls).to.deep.equal([])
  })

  it('RHC-3 on a lower relay with the first choice back: probe it, release the lower one, reserve it, hand the full list back', async () => {
    const f = fakePort({ held: [S], up: [R, S] })
    const h = superviseRelayHomecoming([R, S], f.port, quiet)
    expect(await h.tick()).to.deep.equal({ kind: 'moved', to: 0, released: [1] })
    expect(f.calls).to.deep.equal([`probe ${R}`, `release ${S}`, `reserve ${R}`, 'reserve all(2)'])
    expect([...f.held]).to.deep.equal([R])
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'home' })
    h.stop()
  })

  it('RHC-4 the first choice still down: only probes, nothing released or reserved, and it backs off doubling', async () => {
    let t = 0
    const f = fakePort({ held: [T], up: [T] })
    const h = superviseRelayHomecoming([R, S, T], f.port, { checkMs: 100, maxBackoffMs: 400, now: () => t })
    expect(await h.tick()).to.deep.equal({ kind: 'stayed', tried: [0, 1] })
    expect(f.calls).to.deep.equal([`probe ${R}`, `probe ${S}`])
    f.calls.length = 0
    t = 99
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'backoff' })
    t = 100
    expect(await h.tick()).to.deep.equal({ kind: 'stayed', tried: [0, 1] })
    // the second failure waits 200, the third 400 (the cap), and the next again 400
    t = 299
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'backoff' })
    t = 300
    await h.tick()
    t = 699
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'backoff' })
    t = 700
    await h.tick()
    t = 1099
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'backoff' })
    expect(f.calls.filter((c) => !c.startsWith('probe'))).to.deep.equal([])
    expect([...f.held]).to.deep.equal([T])
    h.stop()
  })

  it('RHC-5 moves to the best relay that takes it and releases only the relays below that one', async () => {
    // R (first) is down, S (second) is up, the node is on T (third)
    const f = fakePort({ held: [T], up: [S, T] })
    const h = superviseRelayHomecoming([R, S, T], f.port, quiet)
    expect(await h.tick()).to.deep.equal({ kind: 'moved', to: 1, released: [2] })
    expect([...f.held]).to.deep.equal([S])
    // later R comes back: the node moves to R and releases S
    f.up.add(R)
    // R failed once, so it is in backoff for checkMs
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'backoff' })
    h.stop()
    const g = superviseRelayHomecoming([R, S, T], f.port, quiet)
    expect(await g.tick()).to.deep.equal({ kind: 'moved', to: 0, released: [1] })
    expect([...f.held]).to.deep.equal([R])
    g.stop()
  })

  it('RHC-6 a reserve that throws after the release still hands the full list back, and a stopped loop does nothing', async () => {
    const f = fakePort({ held: [S], up: [] })
    const calls: string[] = []
    const port: RelayHomecomingPort = {
      ...f.port,
      probe: async () => true,
      async reserve (addrs) {
        calls.push(addrs.length === 1 ? 'one' : 'all')
        if (addrs.length === 1) throw new Error('dial failed')
        return true
      },
    }
    const h = superviseRelayHomecoming([R, S], port, quiet)
    expect(await h.tick()).to.deep.equal({ kind: 'stayed', tried: [0] })
    expect(calls).to.deep.equal(['one', 'all'])
    h.stop()
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'stopped' })
  })

  it('RHC-7 the timer ticks on its own with jitter and stops; the root index re-exports the module', async () => {
    const f = fakePort({ held: [S], up: [R, S] })
    const outcomes: string[] = []
    const h = superviseRelayHomecoming([R, S], f.port, { checkMs: 10, random: () => 0.5, onOutcome: (o) => outcomes.push(o.kind) })
    await new Promise((r) => setTimeout(r, 60))
    h.stop()
    expect(outcomes[0]).to.equal('moved')
    expect(outcomes.slice(1).every((k) => k === 'idle')).to.equal(true)
    const n = outcomes.length
    await new Promise((r) => setTimeout(r, 40))
    expect(outcomes.length).to.equal(n)
    expect(root.superviseRelayHomecoming).to.equal(superviseRelayHomecoming)
    expect(root.heldPositions).to.equal(heldPositions)
  })

  it('RHC-8 a move that fails after the release falls back to the full list and tries no further relay this tick', async () => {
    // R answers the probe but refuses the reservation (full); S and T are up; the node is on T
    const f = fakePort({ held: [T], up: [S, T] })
    const port: RelayHomecomingPort = { ...f.port, probe: async (a) => (f.calls.push(`probe ${a}`), a === R || f.up.has(a)) }
    const fallback = port.reserve
    port.reserve = async (addrs) => {
      if (addrs.length > 1) {
        f.calls.push(`reserve all(${addrs.length})`)
        // the supervisor's full-list drive lands on the first relay that takes it
        for (const a of addrs) if (f.up.has(a) && f.held.size === 0) f.held.add(a)
        return addrs.some((a) => f.held.has(a))
      }
      return fallback(addrs)
    }
    const h = superviseRelayHomecoming([R, S, T], port, quiet)
    expect(await h.tick()).to.deep.equal({ kind: 'stayed', tried: [0] })
    expect(f.calls).to.deep.equal([`probe ${R}`, `release ${T}`, `reserve ${R}`, 'reserve all(3)'])
    // the full list put it on S, the best relay that takes it
    expect([...f.held]).to.deep.equal([S])
    h.stop()
  })

  it('RHC-9 past the top k: with nothing held for fallbackAfterMs it reserves on the first relay past k that answers, then homecoming brings it back', async () => {
    let t = 0
    // pool R, S, T with k = 2: the top two are down, T (past k) is up, nothing is held
    const f = fakePort({ held: [], up: [T], settled: false })
    const opts = { checkMs: 100, fanout: 2, fallbackAfterMs: 50, now: () => t }
    const h = superviseRelayHomecoming([R, S, T], f.port, opts)
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'waiting' })
    t = 49
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'waiting' })
    expect(f.calls).to.deep.equal([])
    t = 50
    expect(await h.tick()).to.deep.equal({ kind: 'failover', to: 2 })
    // cadre is handed the top k plus the fallback, so it keeps trying R and S
    expect(f.calls).to.deep.equal([`probe ${T}`, `reserve ${T}`, 'reserve all(3)'])
    expect([...f.held]).to.deep.equal([T])
    // R comes back: the usual homecoming moves the node to R, releases T and hands back only the top k
    f.calls.length = 0
    f.up.add(R)
    f.setSettled(true)
    expect(await h.tick()).to.deep.equal({ kind: 'moved', to: 0, released: [2] })
    expect(f.calls).to.deep.equal([`probe ${R}`, `release ${T}`, `reserve ${R}`, 'reserve all(2)'])
    expect([...f.held]).to.deep.equal([R])
    h.stop()
  })

  it('RHC-10 past the top k: nothing past k answers, so it backs off; a held relay resets the wait', async () => {
    let t = 0
    const f = fakePort({ held: [], up: [], settled: false })
    const h = superviseRelayHomecoming([R, S, T], f.port, { checkMs: 100, fanout: 2, fallbackAfterMs: 50, now: () => t })
    await h.tick()
    t = 50
    expect(await h.tick()).to.deep.equal({ kind: 'stayed', tried: [2] })
    expect(f.calls).to.deep.equal([`probe ${T}`])
    t = 149
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'backoff' })
    // cadre lands on S by itself: the none-held clock resets, so losing S later waits the full fallbackAfterMs again
    f.held.add(S)
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'unsettled' })
    f.held.clear()
    t = 160
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'waiting' })
    t = 209
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'waiting' })
    h.stop()
  })

  it('RHC-11 no pool past the top k (fanout at or above the list length): nothing held stays idle as before', async () => {
    const f = fakePort({ held: [], up: [R, S], settled: true })
    const h = superviseRelayHomecoming([R, S], f.port, { ...quiet, fanout: 2, fallbackAfterMs: 0 })
    expect(await h.tick()).to.deep.equal({ kind: 'idle', reason: 'none-held' })
    const g = superviseRelayHomecoming([R, S], f.port, { ...quiet, fanout: 9, fallbackAfterMs: 0 })
    expect(await g.tick()).to.deep.equal({ kind: 'idle', reason: 'none-held' })
    expect(f.calls).to.deep.equal([])
    h.stop()
    g.stop()
  })

  it('RHC-12 a failed move off a fallback hands back the top k plus that fallback, and the loop ticks every fallbackCheckMs', async () => {
    // on T (past k = 2); R answers the probe but refuses the reservation
    const f = fakePort({ held: [T], up: [T] })
    const handed: number[] = []
    const port: RelayHomecomingPort = { ...f.port, probe: async (a) => a === R }
    const one = port.reserve
    port.reserve = async (addrs) => {
      if (addrs.length > 1) {
        handed.push(addrs.length)
        if (f.held.size === 0) f.held.add(T)
        return true
      }
      return one(addrs)
    }
    const h = superviseRelayHomecoming([R, S, T], port, { ...quiet, fanout: 2 })
    expect(await h.tick()).to.deep.equal({ kind: 'stayed', tried: [0] })
    expect(handed).to.deep.equal([3])
    expect([...f.held]).to.deep.equal([T])
    h.stop()
    // the timer: checkMs is huge, but with a pool past k it ticks every fallbackCheckMs
    const g2 = fakePort({ held: [R], up: [R] })
    const outcomes: string[] = []
    const g = superviseRelayHomecoming([R, S, T], g2.port, { checkMs: 1_000_000, fanout: 2, fallbackCheckMs: 10, random: () => 0.5, onOutcome: (o) => outcomes.push(o.kind) })
    await new Promise((r) => setTimeout(r, 60))
    g.stop()
    expect(outcomes.length).to.be.greaterThan(2)
  })
})
