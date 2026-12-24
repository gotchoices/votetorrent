// phone-relay.spec.ts: the phone relay gate (phone-relay.ts), without libp2p.
import { expect } from 'chai'
import {
  createPhoneRelayGate,
  isUsableIpv4,
  PHONE_RELAY_LISTEN,
  PHONE_RELAY_SLOTS,
  PHONE_RELAY_UNAUTHORIZED_SLOTS,
  type PhoneRelayNetwork,
} from '../../src/common/phone-relay.js'
import { TRANSIENT_RELAY_MIN_MEMBERS } from '../../src/common/relay-policy.js'
import { buildCadreNodeOptions } from '../../src/common/cadre-node-options.js'

const LAN = '192.168.1.40'
const OTHER = '192.168.1.41'

function rig (start: { fg?: boolean, net?: PhoneRelayNetwork, members?: number | Error } = {}) {
  const state = {
    fg: start.fg ?? true,
    net: start.net ?? { unmetered: true, ipv4: LAN },
    members: start.members ?? 5 as number | Error,
  }
  const refusals: Array<string | null> = []
  const gate = createPhoneRelayGate({
    foreground: () => state.fg,
    network: () => state.net,
    readMembers: async () => {
      if (state.members instanceof Error) throw state.members
      return state.members
    },
    onRefusalChange: r => refusals.push(r),
  })
  let notified = 0
  const unsubscribe = gate.onAddressesChanged(() => { notified++ })
  return { state, gate, refusals, notifiedCount: () => notified, unsubscribe }
}

describe('phone-relay gate', () => {
  it('PR-1 the constants: a wildcard port-0 /ws listen, 8 slots of which 2 for non-members', () => {
    expect(PHONE_RELAY_LISTEN).to.equal('/ip4/0.0.0.0/tcp/0/ws')
    expect(PHONE_RELAY_SLOTS).to.equal(8)
    expect(PHONE_RELAY_UNAUTHORIZED_SLOTS).to.equal(2)
  })

  it('PR-2 before the first member read the phone advertises nothing, admits nothing and relays for nobody', async () => {
    const { gate } = rig()
    expect(gate.input().members).to.equal(0)
    expect(gate.hostAddresses()).to.deep.equal([])
    expect(gate.admit({ address: OTHER })).to.equal(false)
    expect(gate.refusal()).to.equal('no-direct-addr')
    expect(await gate.connectionGater.denyInboundRelayReservation()).to.equal(true)
    expect(await gate.connectionGater.denyOutboundRelayedConnection()).to.equal(true)
    expect(await gate.connectionGater.denyDialMultiaddr()).to.equal(false)
  })

  it('PR-3 with enough members it advertises and admits, but relays only after another machine dials it', async () => {
    const { gate, notifiedCount, refusals } = rig()
    await gate.refreshMembers()
    expect(notifiedCount()).to.equal(1)
    expect(gate.hostAddresses()).to.deep.equal([LAN])
    expect(gate.admit({ address: OTHER })).to.equal(true)
    expect(gate.refusal()).to.equal('no-direct-addr')
    gate.onInboundConnection({ address: '127.0.0.1' })
    gate.onInboundConnection({ address: '::1' })
    gate.onInboundConnection({ address: LAN })
    gate.onInboundConnection({ address: '' })
    expect(gate.refusal(), 'loopback, its own address and an unknown address do not confirm').to.equal('no-direct-addr')
    gate.onInboundConnection({ address: OTHER })
    expect(gate.refusal()).to.equal(null)
    expect(await gate.connectionGater.denyInboundRelayReservation()).to.equal(false)
    expect(await gate.connectionGater.denyOutboundRelayedConnection()).to.equal(false)
    expect(refusals).to.deep.equal(['no-direct-addr', null])
  })

  it('PR-4 each gate closes it on its own: background, metered, no address, too few members', async () => {
    const { gate, state } = rig()
    await gate.refreshMembers()
    gate.onInboundConnection({ address: OTHER })
    expect(gate.refusal()).to.equal(null)

    state.fg = false
    expect(gate.refusal()).to.equal('background')
    expect(gate.hostAddresses()).to.deep.equal([])
    expect(gate.admit({ address: OTHER })).to.equal(false)
    state.fg = true
    expect(gate.refusal()).to.equal(null)

    state.net = { unmetered: false, ipv4: LAN }
    expect(gate.refusal()).to.equal('metered')
    expect(gate.hostAddresses()).to.deep.equal([])
    state.net = { unmetered: true, ipv4: LAN }
    expect(gate.refusal()).to.equal(null)

    state.members = TRANSIENT_RELAY_MIN_MEMBERS - 1
    await gate.refreshMembers()
    expect(gate.refusal()).to.equal('few-members')
    expect(gate.hostAddresses()).to.deep.equal([])
    state.members = TRANSIENT_RELAY_MIN_MEMBERS
    await gate.refreshMembers()
    expect(gate.refusal()).to.equal(null)
  })

  it('PR-5 a new Wi-Fi address must be dialled again; returning to the old one does not restore the confirmation', async () => {
    const { gate, state, notifiedCount } = rig()
    await gate.refreshMembers()
    gate.onInboundConnection({ address: OTHER })
    expect(gate.refusal()).to.equal(null)
    const before = notifiedCount()
    state.net = { unmetered: true, ipv4: '10.0.0.7' }
    gate.changed()
    expect(notifiedCount(), 'the listeners are told the address changed').to.equal(before + 1)
    expect(gate.hostAddresses()).to.deep.equal(['10.0.0.7'])
    expect(gate.refusal()).to.equal('no-direct-addr')
    state.net = { unmetered: true, ipv4: LAN }
    expect(gate.refusal()).to.equal('no-direct-addr')
    gate.onInboundConnection({ address: OTHER })
    expect(gate.refusal()).to.equal(null)
  })

  it('PR-6 an unusable address counts as none; a failed member read keeps the last count; a throwing input closes the gate', async () => {
    for (const bad of ['127.0.0.1', '169.254.3.4', '0.0.0.0', '224.0.0.1', '300.1.1.1', 'fe80::1', '', null]) {
      expect(isUsableIpv4(bad), String(bad)).to.equal(false)
    }
    expect(isUsableIpv4('192.168.1.40')).to.equal(true)
    expect(isUsableIpv4('100.64.0.9')).to.equal(true)

    const { gate, state } = rig({ net: { unmetered: true, ipv4: '169.254.3.4' } })
    await gate.refreshMembers()
    expect(gate.hostAddresses()).to.deep.equal([])
    expect(gate.refusal()).to.equal('no-direct-addr')

    state.net = { unmetered: true, ipv4: LAN }
    state.members = new Error('control db not ready')
    await gate.refreshMembers()
    expect(gate.input().members).to.equal(5)

    const throwing = createPhoneRelayGate({
      foreground: () => { throw new Error('x') },
      network: () => { throw new Error('y') },
      readMembers: async () => 9,
    })
    await throwing.refreshMembers()
    expect(throwing.refusal()).to.equal('background')
    expect(throwing.hostAddresses()).to.deep.equal([])
  })

  it('PR-7 listeners are told only when the advertised address changes, and not after they unsubscribe', async () => {
    const { gate, state, notifiedCount, unsubscribe } = rig()
    gate.changed()
    expect(notifiedCount()).to.equal(0)
    await gate.refreshMembers()
    expect(notifiedCount()).to.equal(1)
    gate.changed()
    expect(notifiedCount()).to.equal(1)
    state.fg = false
    gate.changed()
    expect(notifiedCount()).to.equal(2)
    unsubscribe()
    state.fg = true
    gate.changed()
    expect(notifiedCount()).to.equal(2)
  })

  it('PR-8 the node options take the gate: relay server on the wildcard, the gate as the connection gater, three transports', () => {
    const { gate } = rig()
    const wsListener = () => () => ({})
    const opts = buildCadreNodeOptions({
      role: 'authority',
      partyId: 'p',
      privateKey: { raw: new Uint8Array(32) },
      relay: [],
      storage: { open: () => ({}) },
      transports: { webSockets: () => () => ({}), circuitRelayTransport: () => () => ({}), wsListener },
      edgeReader: { refusal: { hook: () => false, control: {} } },
      strandDatabaseSetup: () => undefined,
      connectionGater: gate.connectionGater,
      relayServer: { listen: [PHONE_RELAY_LISTEN], slots: PHONE_RELAY_SLOTS, unauthorizedSlots: PHONE_RELAY_UNAUTHORIZED_SLOTS },
    } as unknown as Parameters<typeof buildCadreNodeOptions>[0])
    const network = opts.network as unknown as Record<string, unknown>
    expect(network.listenAddrs).to.deep.equal([PHONE_RELAY_LISTEN])
    expect(network.enableRelay).to.equal(true)
    expect(network.connectionGater).to.equal(gate.connectionGater)
    expect((network.transports as unknown[]).length).to.equal(3)
    expect(network.unauthorizedRelayReservationCap).to.equal(PHONE_RELAY_UNAUTHORIZED_SLOTS)
  })

  it('PR-9 the member count is re-read only when over a minute old, on demand, one read at a time; a reservation waits for it', async () => {
    let t = 1_000_000
    let reads = 0
    let count = 3
    const gate = createPhoneRelayGate({
      foreground: () => true,
      network: () => ({ unmetered: true, ipv4: LAN }),
      readMembers: async () => { reads++; return count },
      now: () => t,
    })
    gate.input()
    gate.input()
    await gate.refreshMembers()
    expect(reads, 'two questions and an explicit refresh share one read').to.equal(1)
    expect(gate.input().members).to.equal(3)
    t += 59_000
    count = 6
    gate.hostAddresses()
    await Promise.resolve()
    expect(reads, 'not re-read inside a minute').to.equal(1)
    expect(gate.refusal()).to.equal('no-direct-addr')
    gate.onInboundConnection({ address: OTHER })
    expect(gate.refusal(), 'still 3 members').to.equal('few-members')
    t += 2_000
    expect(await gate.connectionGater.denyInboundRelayReservation(), 'the reservation waited for the fresh count').to.equal(false)
    expect(reads).to.equal(2)
    expect(gate.input().members).to.equal(6)
  })
})
