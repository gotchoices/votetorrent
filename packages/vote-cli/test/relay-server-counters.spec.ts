// relay-server-counters.spec.ts: the T4 relay counters wrap without changing answers, count per node, and
// report peerId8s only.

import { expect } from 'chai'
import { instrumentRelayServer } from '../src/node/relay-server-counters.js'

const OK = 'OK'
const REFUSED = 'RESERVATION_REFUSED'
const PEER_A = '12D3KooWAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaPEERAAAA'
const PEER_B = '12D3KooWBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbPEERBBBB'

function fakeRelayNode(max: number, streams: Array<{ protocol: string, status?: string }> = []) {
  const reservations = new Map<string, { limit?: { data?: number } }>()
  const relay = {
    reservationStore: {
      reservations,
      maxReservations: max,
      reservationTtl: 600_000,
      applyDefaultLimit: false,
      reserve(peer: string) {
        if (reservations.size >= max && !reservations.has(peer)) return { status: REFUSED }
        reservations.set(peer, {})
        return { status: OK }
      }
    },
    connects: 0,
    async handleConnect() {
      this.connects++
      return 'connected'
    }
  }
  return { services: { relay }, getConnections: () => [{ streams }], relay }
}

describe('relay-server counters (T4)', function () {
  it('counts reservations, refusals, circuits and admissions without changing an answer', async function () {
    const control = fakeRelayNode(1, [{ protocol: '/libp2p/circuit/relay/0.2.0/stop', status: 'open' }, { protocol: '/other' }, { protocol: '/libp2p/circuit/relay/0.2.0/stop', status: 'closed' }])
    const strand = fakeRelayNode(4)
    const node = {
      getControlNode: () => control,
      getStrands: () => new Map([['s1', { libp2pNode: strand }], ['s2', {}]]),
      admitControlRelayReservation: async (p: unknown) => p === PEER_A,
      listAuthorizedMembers: async () => [{ peerId: PEER_A }, { peerId: PEER_B }]
    }
    const counters = instrumentRelayServer(node)
    try {
      expect(control.relay.reservationStore.reserve(PEER_A)).to.deep.equal({ status: OK })
      expect(control.relay.reservationStore.reserve(PEER_B)).to.deep.equal({ status: REFUSED })
      expect(strand.relay.reservationStore.reserve(PEER_B)).to.deep.equal({ status: OK })
      expect(await control.relay.handleConnect()).to.equal('connected')
      expect(control.relay.connects).to.equal(1)
      expect(await node.admitControlRelayReservation(PEER_A)).to.equal(true)
      expect(await node.admitControlRelayReservation(PEER_B)).to.equal(false)
      const v = await counters.read()
      expect(v.control).to.deep.equal({ reservations: 1, limitedReservations: 0, holders: ['PEERAAAA'], maxReservations: 1, reservationTtlMs: 600_000, applyDefaultLimit: false, reserveOk: 1, reserveRefused: 1, circuitsOpened: 1, circuitsOpen: 1 })
      expect(v.strands).to.have.length(1)
      expect(v.strands[0]).to.include({ reservations: 1, reserveOk: 1, reserveRefused: 0, maxReservations: 4 })
      expect(v.strands[0]?.holders).to.deep.equal(['PEERBBBB'])
      expect(v).to.include({ admissionAdmitted: 1, admissionRefused: 1, admissionInstrument: 'wrapped', authorizedMembers: 2 })
      expect(JSON.stringify(v)).to.not.include(PEER_A.slice(0, 20))
    } finally {
      counters.stop()
    }
  })

  it('wraps each relay service once, however often it is read', async function () {
    const control = fakeRelayNode(2)
    const node = { getControlNode: () => control }
    const counters = instrumentRelayServer(node)
    try {
      await counters.read()
      await counters.read()
      control.relay.reservationStore.reserve(PEER_A)
      const v = await counters.read()
      expect(v.control?.reserveOk).to.equal(1)
      expect(v.admissionInstrument).to.equal('unavailable')
      expect(v.authorizedMembers).to.equal(null)
    } finally {
      counters.stop()
    }
  })
})
