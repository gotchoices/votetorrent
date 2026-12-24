// Relay reservations by outcome, connections turned away at the limits, and each node's relay order
// (profiler/relays.ts). Fake classes for the outcomes; the real libp2p classes for "is the method there".
import { expect } from 'chai'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { generateKeyPair } from '@libp2p/crypto/keys'

import { buildCadreNodeOptions, type CadreNodeOptionsInput } from '../../src/common/join-node.js'
import { RELAY_FANOUT } from '../../src/common/cadre-node-options.js'
import {
  RESERVE_OUTCOMES,
  Tracer,
  installDeviceProfiler,
  makeJoinKey,
  patchConnectionAccept,
  patchConnectionOpen,
  patchRelayReservations,
  recordRelayOrder,
  reserveOutcome,
  type DeviceProfiler,
  type Span
} from '../../src/profiler/index.js'

const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex')
const joinKey = makeJoinKey(sha)

const RELAY_A = '12D3KooWPuPVxFnowQT51cz7kPamk157iUXv2DeDUwdv4vUrQf5P'
const RELAY_B = '12D3KooWLWfC1JSpJ1pijRLPQHVDXmQi3H93phFHLyGBVmL8YRv1'
const RELAY_C = '12D3KooWGycmXA5UReHHxr19cyk3Jb4NfXJr7odkJKLy5nszqR6Y'
const ADDRS = [
  `/ip4/192.168.10.20/tcp/4011/ws/p2p/${RELAY_A}`,
  `/ip4/192.168.10.21/tcp/4012/ws/p2p/${RELAY_B}`,
  `/ip4/192.168.10.22/tcp/4013/ws/p2p/${RELAY_C}`
]

function harness () {
  const lines: unknown[][] = []
  const als = new AsyncLocalStorage<Span>()
  const tracer = new Tracer({
    sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]) },
    label: 't',
    nowUs: () => Math.round(performance.now() * 1000),
    store: { getStore: () => als.getStore(), run: (s, fn) => als.run(s, fn) },
    foldUs: 0
  })
  const names = (): Map<number, string> => new Map(lines.filter((l) => l[0] === 'n').map((l) => [l[1] as number, l[2] as string]))
  const rootsNamed = (prefix: string): unknown[][] => lines.filter((l) => l[0] === 'r' && (names().get(l[4] as number) ?? '').startsWith(prefix))
  const keysOf = (id: number): unknown[][] => lines.filter((l) => l[0] === 'k' && l[1] === id)
  return { tracer, lines, names, rootsNamed, keysOf }
}

const peer = (id: string) => ({ toString: () => id })
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

class NamedError extends Error {
  constructor (name: string, msg: string) {
    super(msg)
    this.name = name
  }
}

describe('profiler: relays and connection limits', () => {
  describe('reserveOutcome', () => {
    it('maps libp2p error classes and relay status words to the fixed list, anything else to threw', () => {
      expect(reserveOutcome(new NamedError('HadEnoughRelaysError', 'x'))).to.equal('had-enough')
      expect(reserveOutcome(new NamedError('DoubleRelayError', 'x'))).to.equal('double-relay')
      expect(reserveOutcome(new NamedError('RelayQueueFullError', 'x'))).to.equal('queue-full')
      expect(reserveOutcome(new NamedError('AbortError', 'x'))).to.equal('aborted')
      expect(reserveOutcome(new Error('reservation failed with status RESERVATION_REFUSED'))).to.equal('refused')
      expect(reserveOutcome(new Error('reservation failed with status RESOURCE_LIMIT_EXCEEDED'))).to.equal('limit')
      expect(reserveOutcome(new Error('reservation failed with status SOMETHING_NEW'))).to.equal('status-other')
      expect(reserveOutcome(new Error('dial to /ip4/1.2.3.4 failed'))).to.equal('threw')
      expect(reserveOutcome(undefined)).to.equal('threw')
      for (const o of ['ok', 'refused', 'limit', 'had-enough', 'threw']) expect(RESERVE_OUTCOMES).to.include(o)
    })
  })

  describe('patchRelayReservations', () => {
    it('names each attempt by its outcome, keys it by the relay, and passes values and errors through unchanged', async () => {
      const { tracer, lines, names, rootsNamed, keysOf } = harness()
      const reservation = { expiry: 1 }
      const hadEnough = new NamedError('HadEnoughRelaysError', 'Not making reservation')
      const refused = new Error('reservation failed with status RESERVATION_REFUSED')
      class ReservationStore {
        async addRelay (peerId: { toString (): string }, _type: string): Promise<unknown> {
          await sleep(2)
          const id = peerId.toString()
          if (id === RELAY_B) throw hadEnough
          if (id === RELAY_C) throw refused
          return reservation
        }
      }
      expect(patchRelayReservations(tracer, joinKey, ReservationStore)).to.equal(1)
      expect(patchRelayReservations(tracer, joinKey, ReservationStore), 'twice').to.equal(0)
      const store = new ReservationStore()
      expect(await store.addRelay(peer(RELAY_A), 'configured')).to.equal(reservation)
      let e1: unknown
      try { await store.addRelay(peer(RELAY_B), 'discovered') } catch (e) { e1 = e }
      expect(e1).to.equal(hadEnough)
      let e2: unknown
      try { await store.addRelay(peer(RELAY_C), 'configured') } catch (e) { e2 = e }
      expect(e2).to.equal(refused)

      const roots = rootsNamed('relay.reserve')
      expect(roots.map((r) => names().get(r[4] as number))).to.deep.equal(['relay.reserve:ok', 'relay.reserve:had-enough', 'relay.reserve:refused'])
      expect(roots.map((r) => r[8] ?? 0), 'threw flags').to.deep.equal([0, 1, 1])
      expect(roots[0]?.[6] as number).to.be.greaterThan(roots[0]?.[5] as number)
      const k = keysOf(roots[0]?.[1] as number)
      expect(k).to.deep.equal([['k', roots[0]?.[1], sha(RELAY_A).slice(0, 8), RELAY_A.slice(-8)]])
      const text = JSON.stringify(lines)
      for (const id of [RELAY_A, RELAY_B, RELAY_C]) expect(text).to.not.include(id)
      expect(text).to.not.include('Not making reservation')
      expect(text).to.not.include('RESERVATION_REFUSED')
    })

    it('inside an open step the attempt is that step\'s span, under its outcome name', async () => {
      const { tracer, lines, names } = harness()
      class ReservationStore {
        async addRelay (_p: unknown): Promise<string> { await sleep(1); return 'r' }
      }
      patchRelayReservations(tracer, joinKey, ReservationStore)
      const step = tracer.nameId('voter.join network', 'step')
      await tracer.root('verb', 't', step, async () => new ReservationStore().addRelay(peer(RELAY_A)), undefined, [])
      const span = lines.find((l) => l[0] === 's' && names().get(l[4] as number) === 'relay.reserve:ok')
      expect(span, 'a span, not a root').to.not.equal(undefined)
    })

    it('leaves a class without addRelay alone', () => {
      const { tracer } = harness()
      expect(patchRelayReservations(tracer, joinKey, class {})).to.equal(0)
      expect(patchRelayReservations(tracer, joinKey, undefined)).to.equal(0)
    })
  })

  describe('patchConnectionAccept', () => {
    it('records each refusal with its reason, records nothing for an accepted one, and returns the same answer', () => {
      const { tracer, names, rootsNamed } = harness()
      class DefaultConnectionManager {
        incomingPendingConnections = 0
        maxIncomingPendingConnections = 10
        maxConnections = 2
        open = 0
        deny = false
        getConnections (): unknown[] { return new Array(this.open) }
        acceptIncomingConnection (_maConn: unknown): boolean {
          if (this.deny) return false
          if (this.incomingPendingConnections === this.maxIncomingPendingConnections) return false
          return this.open < this.maxConnections
        }
      }
      expect(patchConnectionAccept(tracer, DefaultConnectionManager)).to.equal(1)
      expect(patchConnectionAccept(tracer, DefaultConnectionManager), 'twice').to.equal(0)
      const m = new DefaultConnectionManager()
      expect(m.acceptIncomingConnection({})).to.equal(true)
      m.open = 2
      expect(m.acceptIncomingConnection({})).to.equal(false)
      m.open = 0
      m.incomingPendingConnections = 10
      expect(m.acceptIncomingConnection({})).to.equal(false)
      m.incomingPendingConnections = 0
      m.deny = true
      expect(m.acceptIncomingConnection({})).to.equal(false)
      expect(rootsNamed('conn.').map((r) => names().get(r[4] as number))).to.deep.equal([
        'conn.refused:max-connections', 'conn.refused:pending', 'conn.refused:rate-or-deny'
      ])
    })
  })

  describe('patchConnectionOpen', () => {
    it('keys each outbound connection by its remote peer, names a failure by its error class only, and passes results through', async () => {
      const { tracer, lines, names, rootsNamed, keysOf } = harness()
      const conn = { id: 'c1' }
      const closed = new NamedError('ConnectionClosedError', 'closed by /ip4/192.168.10.21 at cap')
      class DefaultConnectionManager {
        async openConnection (target: unknown): Promise<unknown> {
          await sleep(1)
          if (String(target).includes(RELAY_B)) throw closed
          if (String(target).includes(RELAY_C)) throw new Error('weird failure text')
          return conn
        }
      }
      expect(patchConnectionOpen(tracer, joinKey, DefaultConnectionManager)).to.equal(1)
      expect(patchConnectionOpen(tracer, joinKey, DefaultConnectionManager), 'twice').to.equal(0)
      const m = new DefaultConnectionManager()
      expect(await m.openConnection(peer(RELAY_A))).to.equal(conn)
      let e1: unknown
      try { await m.openConnection([{ toString: () => ADDRS[1] }]) } catch (e) { e1 = e }
      expect(e1).to.equal(closed)
      await m.openConnection({ toString: () => ADDRS[2] }).catch(() => undefined)
      await m.openConnection({ toString: () => '/ip4/10.0.0.9/tcp/1/ws' })
      const roots = rootsNamed('conn.open')
      expect(roots.map((r) => names().get(r[4] as number))).to.deep.equal(['conn.open', 'conn.open:ConnectionClosedError', 'conn.open:Error', 'conn.open'])
      expect(keysOf(roots[1]?.[1] as number).map((k) => k[2])).to.deep.equal([sha(RELAY_B).slice(0, 8)])
      expect(keysOf(roots[3]?.[1] as number), 'no peer id, no key').to.deep.equal([])
      const text = JSON.stringify(lines)
      expect(text).to.not.include('192.168')
      expect(text).to.not.include('weird failure')
      expect(text).to.not.include(RELAY_B)
    })
  })

  describe('recordRelayOrder', () => {
    it('writes the relays as join keys, first choice first, with no address in the trace', () => {
      const { tracer, lines, rootsNamed, keysOf } = harness()
      recordRelayOrder(tracer, joinKey, [ADDRS[2], ADDRS[0], '/ip4/10.0.0.9/tcp/1/ws', ADDRS[1]])
      const [root] = rootsNamed('relay.order')
      expect(root).to.not.equal(undefined)
      expect(keysOf(root?.[1] as number).map((k) => [k[2], k[3]])).to.deep.equal([
        [sha(RELAY_C).slice(0, 8), RELAY_C.slice(-8)],
        [sha(RELAY_A).slice(0, 8), RELAY_A.slice(-8)],
        [sha('/ip4/10.0.0.9/tcp/1/ws').slice(0, 8), ''],
        [sha(RELAY_B).slice(0, 8), RELAY_B.slice(-8)]
      ])
      const text = JSON.stringify(lines)
      expect(text).to.not.include('192.168')
      expect(text).to.not.include('10.0.0.9')
    })

    it('names the root relay.order:<k> when told how many relays the node uses, and ignores a bad k', () => {
      const { tracer, rootsNamed, keysOf, names } = harness()
      recordRelayOrder(tracer, joinKey, [ADDRS[1], ADDRS[0], ADDRS[2]], 2)
      recordRelayOrder(tracer, joinKey, [ADDRS[0]], 1.5)
      const [root] = rootsNamed('relay.order:2')
      expect(keysOf(root?.[1] as number).map((k) => k[2])).to.deep.equal([sha(RELAY_B), sha(RELAY_A), sha(RELAY_C)].map((h) => h.slice(0, 8)))
      expect(rootsNamed('relay.order').map((r) => names().get(r[4] as number))).to.deep.equal(['relay.order:2', 'relay.order'])
    })
  })

  describe('wiring', () => {
    let prof: DeviceProfiler | undefined
    const g = globalThis as unknown as Record<string, unknown>
    afterEach(() => {
      prof?.stop()
      delete g.__VT_PROFILER__
      ;(g[Symbol.for('vt.profiler.promiseContext') as unknown as string] as { uninstall?: () => void } | undefined)?.uninstall?.()
      prof = undefined
    })

    it('the device profiler patches both modules by id and records the order buildCadreNodeOptions computes', async () => {
      const lines: unknown[][] = []
      class ReservationStore { async addRelay (_p: unknown): Promise<string> { return 'r' } }
      class DefaultConnectionManager { acceptIncomingConnection (): boolean { return true } async openConnection (): Promise<string> { return 'c' } }
      prof = installDeviceProfiler({
        label: 'redmi',
        role: 'voter',
        sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]), flush: () => {} },
        nowUs: () => Math.round(performance.now() * 1000),
        epochMs: () => Date.now(),
        sha256Hex: sha,
        calibrate: false
      })
      prof.patchModule('relay-client', { ReservationStore })
      prof.patchModule('libp2p-connmgr', { DefaultConnectionManager })
      expect(prof.summary().patchedMethods).to.equal(3)

      const key = await generateKeyPair('Ed25519')
      const opts = buildCadreNodeOptions({
        role: 'authority',
        partyId: 'p',
        privateKey: key,
        relay: ADDRS,
        storage: { open: async () => ({}) },
        transports: { webSockets: () => ({}), circuitRelayTransport: () => ({}) },
        edgeReader: { refusal: { hook: () => ({ refuses: () => false }), control: { refuses: () => false } } },
        strandDatabaseSetup: () => undefined
      } as unknown as CadreNodeOptionsInput)
      prof.flush()
      const names = new Map(lines.filter((l) => l[0] === 'n').map((l) => [l[1], l[2]]))
      // the whole pool in the node's own order, named with how many of it the node uses (RELAY_FANOUT)
      const root = lines.find((l) => l[0] === 'r' && names.get(l[4]) === `relay.order:${RELAY_FANOUT}`)
      expect(root, 'relay.order:k root').to.not.equal(undefined)
      const keys = lines.filter((l) => l[0] === 'k' && l[1] === root?.[1]).map((k) => k[2])
      const used = (opts.network.relayAddrs as string[]).map((a) => sha(a.split('/p2p/')[1] as string).slice(0, 8))
      expect(used).to.have.length(RELAY_FANOUT)
      expect(keys).to.have.length(ADDRS.length)
      expect(keys.slice(0, RELAY_FANOUT)).to.deep.equal(used)
      expect([...keys].sort()).to.deep.equal([RELAY_A, RELAY_B, RELAY_C].map((r) => sha(r).slice(0, 8)).sort())
    })

    it('buildCadreNodeOptions gives the same options when the profiler hook throws, or with no profiler', async () => {
      const key = await generateKeyPair('Ed25519')
      const input = {
        role: 'authority',
        partyId: 'p',
        privateKey: key,
        relay: ADDRS,
        storage: { open: async () => ({}) },
        transports: { webSockets: () => ({}), circuitRelayTransport: () => ({}) },
        edgeReader: { refusal: { hook: () => ({ refuses: () => false }), control: { refuses: () => false } } },
        strandDatabaseSetup: () => undefined
      } as unknown as CadreNodeOptionsInput
      const plain = buildCadreNodeOptions(input)
      g.__VT_PROFILER__ = { relayOrder: () => { throw new Error('boom') } }
      const withThrow = buildCadreNodeOptions(input)
      expect(withThrow.network.relayAddrs).to.deep.equal(plain.network.relayAddrs)
      expect(withThrow.controlNetwork.bootstrapNodes).to.deep.equal(plain.controlNetwork.bootstrapNodes)
    })
  })

  describe('the real libp2p classes', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const find = (rel: string): string => {
      for (const base of [join(here, '../../node_modules'), join(here, '../../../../node_modules')]) {
        const p = join(base, rel)
        if (existsSync(p)) return p
      }
      throw new Error(`not installed: ${rel}`)
    }

    it('circuit-relay-v2 ReservationStore.addRelay and libp2p DefaultConnectionManager.acceptIncomingConnection are patchable', async () => {
      const { tracer } = harness()
      const rs = await import(pathToFileURL(find('@libp2p/circuit-relay-v2/dist/src/transport/reservation-store.js')).href) as Record<string, unknown>
      const cm = await import(pathToFileURL(find('libp2p/dist/src/connection-manager/index.js')).href) as Record<string, unknown>
      // patch copies, so the installed classes stay untouched for other tests
      const copy = (C: unknown): unknown => {
        const proto = Object.create(null) as Record<string, unknown>
        for (const k of Object.getOwnPropertyNames((C as { prototype: object }).prototype)) {
          const d = Object.getOwnPropertyDescriptor((C as { prototype: object }).prototype, k)
          if (d !== undefined) Object.defineProperty(proto, k, d)
        }
        return { prototype: proto }
      }
      expect(patchRelayReservations(tracer, joinKey, copy(rs.ReservationStore)), 'ReservationStore.addRelay').to.equal(1)
      expect(patchConnectionAccept(tracer, copy(cm.DefaultConnectionManager)), 'DefaultConnectionManager.acceptIncomingConnection').to.equal(1)
      expect(patchConnectionOpen(tracer, joinKey, copy(cm.DefaultConnectionManager)), 'DefaultConnectionManager.openConnection').to.equal(1)
    })
  })
})
