// relay-hints.spec.ts: T4 F-S4-3. A join hint that reaches one of the node's own relays through another
// relay is dropped from controlNetwork.bootstrapNodes, so the bootstrap dial cannot hand the relay drive a
// relayed connection to that relay (libp2p refuses a reservation over one).
import { expect } from 'chai'
import { generateKeyPair } from '@libp2p/crypto/keys'

import { withoutRelayedHintsToRelays } from '../../src/common/cadre-node-options.js'
import { buildCadreNodeOptions, type CadreNodeOptionsInput } from '../../src/common/join-node.js'

const S_ID = '12D3KooWBqKHipu5hGGcPt2Hk8noxN38ABAstFMPAvo4ASq3dCVe'
const R_ID = '12D3KooWSV9Cxp3zns7Uvu7pHXgkPYgmM8KewyfCfy2XBM7nm2y7'
const A_ID = '12D3KooWHvgnZvU9WJ8fCPrbmTxAyhUVRBBW6Ske3DuMnhBkq9pM'
const S = `/dns4/tunnel.inspiringlab.com.np/tcp/443/wss/p2p/${S_ID}`
const R = `/ip4/192.168.10.20/tcp/4011/ws/p2p/${R_ID}`
// R (a member that relays) as a join hint: reached through S
const R_VIA_S = `${S}/p2p-circuit/p2p/${R_ID}`
// A (a member that does not relay) as a join hint: reached through R, and through S
const A_VIA_R = `${R}/p2p-circuit/p2p/${A_ID}`
const A_VIA_S = `${S}/p2p-circuit/p2p/${A_ID}`

describe('relay hints (T4 F-S4-3)', () => {
  it('RH-1 drops a circuit hint whose target is one of our relays, keeps every other hint in order', () => {
    expect(withoutRelayedHintsToRelays([S, R], [A_VIA_R, R_VIA_S, A_VIA_S])).to.deep.equal([A_VIA_R, A_VIA_S])
    // R is not one of our relays here: its hint stays
    expect(withoutRelayedHintsToRelays([S], [R_VIA_S, A_VIA_S])).to.deep.equal([R_VIA_S, A_VIA_S])
    // a direct hint to a relay is not relayed: kept (the Set in the builder dedupes it)
    expect(withoutRelayedHintsToRelays([S, R], [R])).to.deep.equal([R])
    expect(withoutRelayedHintsToRelays([], [R_VIA_S])).to.deep.equal([R_VIA_S])
  })

  it('RH-2 buildCadreNodeOptions: bootstrapNodes holds the relays and the surviving hints, never R through S', async () => {
    const key = await generateKeyPair('Ed25519')
    const input = {
      role: 'authority',
      partyId: 'p',
      privateKey: key,
      relay: [S, R],
      bootstrap: [R_VIA_S, A_VIA_S, A_VIA_R],
      storage: { open: async () => ({}) },
      transports: { webSockets: () => ({}), circuitRelayTransport: () => ({}) },
      edgeReader: { refusal: { hook: () => ({ refuses: () => false }), control: { refuses: () => false } } },
      strandDatabaseSetup: () => undefined,
    } as unknown as CadreNodeOptionsInput
    const opts = buildCadreNodeOptions(input)
    const nodes = opts.controlNetwork.bootstrapNodes
    expect(nodes).to.not.include(R_VIA_S)
    expect([...nodes].sort()).to.deep.equal([S, R, A_VIA_S, A_VIA_R].sort())
    expect(nodes.slice(2)).to.deep.equal([A_VIA_S, A_VIA_R])
  })
})
