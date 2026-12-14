// T4 step 4d: the vt daemon's homecoming port over a fake CadreNode's public relay API.
import { expect } from 'chai'
import { describeHomecoming, homecomingPort, probeRelay, relaysUnder, startRelayHomecoming, type HomecomingCadreNode } from '../src/node/relay-homecoming-port.js'

const R_ID = '12D3KooWSV9Cxp3zns7Uvu7pHXgkPYgmM8KewyfCfy2XBM7nm2y7'
const S_ID = '12D3KooWBqKHipu5hGGcPt2Hk8noxN38ABAstFMPAvo4ASq3dCVe'
const SELF = '12D3KooWHvgnZvU9WJ8fCPrbmTxAyhUVRBBW6Ske3DuMnhBkq9pM'
const R = `/ip4/127.0.0.1/tcp/47110/ws/p2p/${R_ID}`
const S = `/ip4/127.0.0.1/tcp/47101/ws/p2p/${S_ID}`
const T_ID = '12D3KooWT11qptn7aGX7YHxcwB85XgKmAjTjDMHET4dTXD1SgAhc'
const T = `/ip4/127.0.0.1/tcp/47102/ws/p2p/${T_ID}`
const circuit = (relayId: string): string => `/ip4/127.0.0.1/tcp/1/ws/p2p/${relayId}/p2p-circuit/p2p/${SELF}`

// One circuit slot, as cadre-core gives a control node: a reservation lands only while none is held.
function fakeNode (init: { held: string[], up: string[], addrs?: string[], hop?: string[] }) {
  const held = new Set(init.held)
  const closed: string[] = []
  const dialed: string[] = []
  const hop = new Set(init.hop ?? init.up)
  let addrs = init.addrs ?? [R, S]
  let driving = false
  const state = () => ({ status: held.size > 0 ? 'reserved' : 'retrying', addrs: [...addrs], circuitAddrs: [...held].map(circuit), retryAtMs: driving ? null : 1 })
  const node: HomecomingCadreNode = {
    getRelayReservationState: state,
    async reserveRelays (list) {
      addrs = [...list]
      for (const a of list) {
        const id = a.split('/p2p/')[1]!
        if (init.up.includes(id) && list.length === 1 && held.size === 0) held.add(id)
      }
      return state()
    },
    getControlNode: () => ({
      getConnections: () => [R_ID, S_ID, T_ID].map((id) => ({ remotePeer: { toString: () => id }, async close () { closed.push(id); held.delete(id) } })),
      async dial (ma) {
        const id = ma.toString().split('/p2p/')[1]!
        dialed.push(id)
        if (!init.up.includes(id)) throw new Error('dial failed')
        return { remotePeer: id, remoteAddr: { toString: () => ma.toString() } }
      },
      peerStore: { async get (id: unknown) { return { protocols: hop.has(String(id)) ? ['/libp2p/circuit/relay/0.2.0/hop'] : ['/ipfs/id/1.0.0'] } } }
    })
  }
  return { node, held, closed, dialed, setDriving: (v: boolean) => { driving = v }, addrsNow: () => addrs }
}

describe('vt relay homecoming port (T4 step 4d)', () => {
  it('relaysUnder picks the relays a circuit address goes through, by peer id', () => {
    expect(relaysUnder([R, S], [circuit(S_ID)])).to.deep.equal([S])
    expect(relaysUnder([R, S], [])).to.deep.equal([])
  })

  it('settled needs a reservation and no drive in flight', () => {
    const f = fakeNode({ held: [S_ID], up: [] })
    const port = homecomingPort(f.node, [R, S])
    expect(port.settled()).to.equal(true)
    f.setDriving(true)
    expect(port.settled()).to.equal(false)
  })

  it('a node on S with R back moves to R, gets the full list back, and closes only its S connections', async () => {
    const f = fakeNode({ held: [S_ID], up: [R_ID, S_ID] })
    const lines: string[] = []
    const h = startRelayHomecoming(f.node, (l) => lines.push(l), { checkMs: 1_000_000 })
    expect(h).to.not.equal(null)
    const o = await h!.tick()
    h!.stop()
    expect(o).to.deep.equal({ kind: 'moved', to: 0, released: [1] })
    expect(f.addrsNow()).to.deep.equal([R, S])
    expect(f.closed).to.deep.equal([S_ID])
    expect([...f.held]).to.deep.equal([R_ID])
    expect(describeHomecoming(o)).to.equal('VT-RELAY-HOMECOMING moved to=0 released=1')
  })

  it('R down: the probe fails, S is kept (nothing closed, no reservation asked)', async () => {
    const f = fakeNode({ held: [S_ID], up: [S_ID] })
    const h = startRelayHomecoming(f.node, () => {}, { checkMs: 1_000_000 })
    const o = await h!.tick()
    h!.stop()
    expect(o).to.deep.equal({ kind: 'stayed', tried: [0] })
    expect(f.dialed).to.deep.equal([R_ID])
    expect(f.closed).to.deep.equal([])
    expect([...f.held]).to.deep.equal([S_ID])
  })

  it('a peer at R that answers but offers no hop protocol is not a relay to move to', async () => {
    const f = fakeNode({ held: [S_ID], up: [R_ID, S_ID], hop: [S_ID] })
    expect(await probeRelay(f.node, R, 300)).to.equal(false)
    expect(await homecomingPort(f.node, [R, S]).probe(S)).to.equal(true)
    expect(f.closed).to.deep.equal([])
  })

  it('no loop for a one-relay node; the log lines carry no address or peer id', () => {
    const f = fakeNode({ held: [R_ID], up: [R_ID], addrs: [R] })
    expect(startRelayHomecoming(f.node, () => {})).to.equal(null)
    const line = describeHomecoming({ kind: 'stayed', tried: [0, 1] })
    expect(line).to.equal('VT-RELAY-HOMECOMING stayed tried=0,1')
    expect(line).to.not.match(/12D3Koo|\/ip4\//)
    expect(describeHomecoming({ kind: 'idle', reason: 'home' })).to.equal(null)
  })

  it('a pool past the node\'s own list: with R and S down and nothing held, it falls back to T and hands cadre R, S and T', async () => {
    const f = fakeNode({ held: [], up: [T_ID] })
    const lines: string[] = []
    const h = startRelayHomecoming(f.node, (l) => lines.push(l), { checkMs: 1_000_000, pool: [R, S, T], fallbackAfterMs: 0 })
    const o = await h!.tick()
    h!.stop()
    expect(o).to.deep.equal({ kind: 'failover', to: 2 })
    expect(f.dialed).to.deep.equal([T_ID])
    expect([...f.held]).to.deep.equal([T_ID])
    expect(f.addrsNow()).to.deep.equal([R, S, T])
    expect(describeHomecoming(o)).to.equal('VT-RELAY-HOMECOMING failover to=2')
  })

  it('a pool that does not start with the node\'s own list is ignored (no fallback past it)', async () => {
    const f = fakeNode({ held: [], up: [T_ID] })
    const h = startRelayHomecoming(f.node, () => {}, { checkMs: 1_000_000, pool: [S, R, T], fallbackAfterMs: 0 })
    const o = await h!.tick()
    h!.stop()
    expect(o).to.deep.equal({ kind: 'idle', reason: 'unsettled' })
    expect(f.dialed).to.deep.equal([])
  })
})
