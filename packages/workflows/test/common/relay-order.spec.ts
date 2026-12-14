// relay-order.spec.ts: the rendezvous (HRW) relay order of src/common/relay-order.ts, checked against an
// independent node:crypto implementation (spike 113's hrwOrder) and against real libp2p keys.
import { expect } from 'chai'
import { createHash } from 'node:crypto'
import { generateKeyPair } from '@libp2p/crypto/keys'
import { peerIdFromPrivateKey } from '@libp2p/peer-id'

import {
  clientKeyFromPrivateKey,
  orderRelaysByRendezvous,
  orderRelaysForClient,
  relayKey,
  rendezvousScore,
} from '../../src/common/relay-order.js'
import { buildCadreNodeOptions, type CadreNodeOptionsInput } from '../../src/common/join-node.js'

const R = [
  '/dns4/tunnel.inspiringlab.com.np/tcp/443/wss/p2p/12D3KooWBqKHipu5hGGcPt2Hk8noxN38ABAstFMPAvo4ASq3dCVe',
  '/dns4/tunnel2.inspiringlab.com.np/tcp/443/wss/p2p/12D3KooWSV9Cxp3zns7Uvu7pHXgkPYgmM8KewyfCfy2XBM7nm2y7',
  '/ip4/192.168.10.20/tcp/4011/ws/p2p/12D3KooWHvgnZvU9WJ8fCPrbmTxAyhUVRBBW6Ske3DuMnhBkq9pM',
]

/** Spike 113's reference: sha256(client|relayPeerId), first 8 bytes BE, highest first. */
function reference(client: string, relays: readonly string[]): string[] {
  const score = (a: string) => createHash('sha256').update(`${client}|${relayKey(a)}`).digest().readBigUInt64BE(0)
  return [...relays].sort((a, b) => (score(b) > score(a) ? 1 : score(b) < score(a) ? -1 : 0))
}

describe('relay-order (rendezvous relay order)', () => {
  it('RO-1 relayKey reads the trailing /p2p/ id, else the whole address', () => {
    expect(relayKey(R[0]!)).to.equal('12D3KooWBqKHipu5hGGcPt2Hk8noxN38ABAstFMPAvo4ASq3dCVe')
    expect(relayKey('/ip4/10.0.0.1/tcp/1/ws')).to.equal('/ip4/10.0.0.1/tcp/1/ws')
  })

  it('RO-2 the score matches the node:crypto reference, and the order matches spike 113 for 200 clients', () => {
    for (let i = 0; i < 200; i++) {
      const client = `client-${i}`
      const ref = createHash('sha256').update(`${client}|${relayKey(R[1]!)}`).digest().readBigUInt64BE(0)
      expect(rendezvousScore(client, relayKey(R[1]!))).to.equal(ref)
      expect(orderRelaysByRendezvous(client, R)).to.deep.equal(reference(client, R))
    }
  })

  it('RO-3 spreads first choices over the relays (no relay starved, none takes more than half of 300)', () => {
    const counts = new Map<string, number>()
    for (let i = 0; i < 300; i++) {
      const first = orderRelaysByRendezvous(`c${i}`, R)[0]!
      counts.set(first, (counts.get(first) ?? 0) + 1)
    }
    expect(counts.size).to.equal(3)
    for (const n of counts.values()) expect(n).to.be.within(60, 150)
  })

  it('RO-4 removing a relay moves only the nodes whose first choice it was, each to its own second choice', () => {
    const gone = R[0]!
    const rest = R.filter((r) => r !== gone)
    for (let i = 0; i < 200; i++) {
      const full = orderRelaysByRendezvous(`c${i}`, R)
      const after = orderRelaysByRendezvous(`c${i}`, rest)
      expect(after).to.deep.equal(full.filter((r) => r !== gone))
    }
  })

  it('RO-5 the order does not depend on the input order', () => {
    const rev = [...R].reverse()
    for (let i = 0; i < 50; i++) expect(orderRelaysByRendezvous(`c${i}`, rev)).to.deep.equal(orderRelaysByRendezvous(`c${i}`, R))
  })

  it('RO-6 a real Ed25519 and secp256k1 libp2p key yield their peer id string', async () => {
    for (const type of ['Ed25519', 'secp256k1'] as const) {
      const key = await generateKeyPair(type)
      expect(clientKeyFromPrivateKey(key)).to.equal(peerIdFromPrivateKey(key).toString())
      expect(orderRelaysForClient(key, R)).to.deep.equal(reference(peerIdFromPrivateKey(key).toString(), R))
    }
  })

  it('RO-7 an unreadable key, or fewer than two relays, keeps the given order (a copy)', () => {
    for (const k of [undefined, null, {}, { type: 'Ed25519' }, { publicKey: {} }, { publicKey: { toString: () => '' } }]) {
      expect(clientKeyFromPrivateKey(k)).to.equal(undefined)
      const out = orderRelaysForClient(k, R)
      expect(out).to.deep.equal(R)
      expect(out).to.not.equal(R)
    }
    expect(orderRelaysForClient({ publicKey: { toString: () => 'x' } }, [R[0]!])).to.deep.equal([R[0]])
    expect(orderRelaysForClient({ publicKey: { toString: () => 'x' } }, [])).to.deep.equal([])
  })

  it('RO-8 buildCadreNodeOptions puts relayAddrs, and the relay part of bootstrapNodes, in the node\'s own order', async () => {
    const HINT = '/ip4/192.168.10.30/tcp/4100/ws/p2p/12D3KooWHvgnZvU9WJ8fCPrbmTxAyhUVRBBW6Ske3DuMnhBkq9pN'
    const seen = new Set<string>()
    for (let i = 0; i < 12; i++) {
      const key = await generateKeyPair('Ed25519')
      const input = {
        role: 'authority',
        partyId: 'p',
        privateKey: key,
        relay: [R[0]!, ' ', R[1]!, R[2]!],
        bootstrap: [HINT, R[1]!],
        storage: { open: async () => ({}) },
        transports: { webSockets: () => ({}), circuitRelayTransport: () => ({}) },
        edgeReader: { refusal: { hook: () => ({ refuses: () => false }), control: { refuses: () => false } } },
        strandDatabaseSetup: () => undefined,
      } as unknown as CadreNodeOptionsInput
      const opts = buildCadreNodeOptions(input)
      const expected = reference(peerIdFromPrivateKey(key).toString(), R)
      expect(opts.network.relayAddrs).to.deep.equal(expected)
      expect(opts.controlNetwork.bootstrapNodes).to.deep.equal([...expected, HINT])
      seen.add(expected[0]!)
    }
    expect(seen.size, '12 keys should not all pick the same first relay').to.be.greaterThan(1)
  })
})
