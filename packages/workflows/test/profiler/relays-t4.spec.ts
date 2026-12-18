// The relay records added after the T4 relay merge (15 Dec): renewals told apart from first asks, slots the
// node loses, this node as a relay server, and the homecoming loop's moves (profiler/relays.ts and its hook in
// common/relay-homecoming.ts). Fake classes for the outcomes; the real libp2p classes for "is the method there".
import { expect } from 'chai'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { multiaddr } from '@multiformats/multiaddr'

import { superviseRelayHomecoming, type RelayHomecomingPort } from '../../src/common/relay-homecoming.js'
import {
  Tracer,
  errorClassOf,
  makeJoinKey,
  patchRelayReservations,
  patchServerConnect,
  patchServerReservations,
  patchServerReserveGate,
  peerIdFromMultihashBytes,
  wrapHomecomingPort,
  type Span
} from '../../src/profiler/index.js'

const sha = (t: string): string => createHash('sha256').update(t, 'utf8').digest('hex')
const joinKey = makeJoinKey(sha)
const k8 = (id: string): string => sha(id).slice(0, 8)

// generated fake ids: none is a real relay
const RELAY_A = '12D3KooWPuPVxFnowQT51cz7kPamk157iUXv2DeDUwdv4vUrQf5P'
const RELAY_B = '12D3KooWLWfC1JSpJ1pijRLPQHVDXmQi3H93phFHLyGBVmL8YRv1'
const SELF = '12D3KooWGycmXA5UReHHxr19cyk3Jb4NfXJr7odkJKLy5nszqR6Y'
const ADDR_A = `/ip4/192.168.10.20/tcp/4011/ws/p2p/${RELAY_A}`
const ADDR_B = `/ip4/192.168.10.21/tcp/4012/ws/p2p/${RELAY_B}`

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
  const recs = (prefix: string): unknown[][] => lines.filter((l) => (l[0] === 'r' || l[0] === 's') && (names().get(l[4] as number) ?? '').startsWith(prefix))
  const named = (prefix: string): string[] => recs(prefix).map((r) => names().get(r[4] as number) as string)
  const keysOf = (id: number): string[] => lines.filter((l) => l[0] === 'k' && l[1] === id).map((k) => k[2] as string)
  return { tracer, lines, names, recs, named, keysOf }
}

const peer = (id: string) => ({ toString: () => id })

/** Keyed by peer id like libp2p's PeerMap: get/set/delete take a peer, or its id. */
class PeerMap<V> {
  private readonly m = new Map<string, V>()
  get size (): number { return this.m.size }
  get (p: unknown): V | undefined { return this.m.get(String(p)) }
  set (p: unknown, v: V): void { this.m.set(String(p), v) }
  delete (p: unknown): boolean { return this.m.delete(String(p)) }
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A store shaped like circuit-relay-v2's transport ReservationStore: a queue, a map, an event target. */
class ReservationStore extends EventTarget {
  peerId = peer(SELF)
  reservations = new PeerMap<{ id: number }>()
  queued = new Map<string, Promise<unknown>>()
  reserveQueue = { find: (p: { toString (): string }) => this.queued.get(p.toString()) }
  async addRelay (p: { toString (): string }, _type: string): Promise<unknown> {
    const id = p.toString()
    const job = this.queued.get(id)
    if (job !== undefined) return await job
    const existing = this.reservations.get(id)
    const run = (async () => {
      await sleep(2)
      if (existing !== undefined && id === RELAY_B) return { relay: p, details: existing }
      const r = { id: Math.random() }
      this.reservations.set(id, r)
      return { relay: p, details: r }
    })()
    this.queued.set(id, run)
    try {
      return await run
    } finally {
      this.queued.delete(id)
    }
  }

  drop (id: string): void {
    const r = this.reservations.get(id)
    this.reservations.delete(id)
    const ev = new Event('relay:removed') as Event & { detail?: unknown }
    ev.detail = { relay: peer(id), details: r }
    this.dispatchEvent(ev)
  }
}

describe('profiler: relay records after the T4 merge', () => {
  describe('patchRelayReservations: asks, renewals, joins and lost slots', () => {
    it('names a first ask, a renewal, a still-good slot and a joined call apart, keys relay then node, and records each loss', async () => {
      const { tracer, lines, recs, named, keysOf } = harness()
      expect(patchRelayReservations(tracer, joinKey, ReservationStore)).to.equal(1)
      const store = new ReservationStore()
      const a1 = await store.addRelay(peer(RELAY_A), 'configured')
      const a2 = await store.addRelay(peer(RELAY_A), 'configured') // renewal: a new reservation replaces it
      const b1 = await store.addRelay(peer(RELAY_B), 'configured')
      const b2 = await store.addRelay(peer(RELAY_B), 'configured') // still good: the same details come back
      expect((b2 as { details: unknown }).details, 'value passed through').to.equal((b1 as { details: unknown }).details)
      expect(a2).to.not.equal(a1)
      // two calls at once: the second joins the first
      const [j1, j2] = await Promise.all([store.addRelay(peer('12D3KooWJoinedPeerAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), 'configured'), store.addRelay(peer('12D3KooWJoinedPeerAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'), 'configured')])
      expect(j1).to.equal(j2)
      store.drop(RELAY_A)

      expect(named('relay.reserve')).to.deep.equal(['relay.reserve:ok', 'relay.reserve:ok', 'relay.reserve:ok'])
      expect(named('relay.renew')).to.deep.equal(['relay.renew:ok', 'relay.renew:held'])
      expect(named('relay.join')).to.deep.equal(['relay.join:ok'])
      const [lost] = recs('relay.lost')
      expect(lost, 'a lost slot').to.not.equal(undefined)
      expect(keysOf(lost?.[1] as number)).to.deep.equal([k8(RELAY_A), k8(SELF)])
      const [first] = recs('relay.reserve')
      expect(keysOf(first?.[1] as number), 'relay first, then the node').to.deep.equal([k8(RELAY_A), k8(SELF)])
      const text = JSON.stringify(lines)
      for (const id of [RELAY_A, RELAY_B, SELF]) expect(text).to.not.include(id)
    })
  })

  describe('patchServerReservations: this node as a relay server', () => {
    it('records new, renewed and refused reservations by client, and each slot ending as expired or removed', () => {
      const { tracer, lines, named, recs, keysOf } = harness()
      // shaped like circuit-relay-v2's server ReservationStore (reserve is synchronous)
      class ServerStore {
        reservations = new PeerMap<{ signal: AbortController['signal'], ctl: AbortController }>()
        maxReservations = 2
        reserve (p: { toString (): string }): { status: string } {
          const id = p.toString()
          const had = this.reservations.get(id)
          if (this.reservations.size >= this.maxReservations && had === undefined) return { status: 'RESERVATION_REFUSED' }
          if (had === undefined) {
            const ctl = new AbortController()
            ctl.signal.addEventListener('abort', () => this.reservations.delete(id))
            this.reservations.set(id, { signal: ctl.signal, ctl })
          }
          return { status: 'OK' }
        }

        removeReservation (p: { toString (): string }): void { this.reservations.delete(p.toString()) }
        get (p: { toString (): string }): unknown { return this.reservations.get(p.toString()) }
      }
      expect(patchServerReservations(tracer, joinKey, ServerStore)).to.equal(1)
      expect(patchServerReservations(tracer, joinKey, ServerStore), 'twice').to.equal(0)
      const s = new ServerStore()
      expect(s.reserve(peer(RELAY_A))).to.deep.equal({ status: 'OK' })
      expect(s.reserve(peer(RELAY_A))).to.deep.equal({ status: 'OK' })
      expect(s.reserve(peer(RELAY_B))).to.deep.equal({ status: 'OK' })
      expect(s.reserve(peer(SELF))).to.deep.equal({ status: 'RESERVATION_REFUSED' })
      s.reservations.get(RELAY_A)?.ctl.abort()
      s.removeReservation(peer(RELAY_B))
      s.removeReservation(peer(RELAY_B)) // nothing held: not recorded
      expect(named('relay.serve.reserve')).to.deep.equal(['relay.serve.reserve:new', 'relay.serve.reserve:renew', 'relay.serve.reserve:new', 'relay.serve.reserve:refused'])
      expect(named('relay.serve.end')).to.deep.equal(['relay.serve.end:expired', 'relay.serve.end:removed'])
      expect(keysOf(recs('relay.serve.end')[0]?.[1] as number)).to.deep.equal([k8(RELAY_A)])
      expect(JSON.stringify(lines)).to.not.include(RELAY_A)
    })
  })

  describe('patchServerConnect: circuits this node opens', () => {
    it('names each circuit ok, stop-failed, refused or threw, keyed by the asking peer, and passes answers through', async () => {
      const { tracer, named, recs, keysOf } = harness()
      class CircuitRelayServer {
        async handleConnect ({ connection, request }: { connection: { remotePeer: unknown }, request: string }): Promise<void> {
          void connection
          await sleep(1)
          if (request === 'no-reservation') return
          if (request === 'boom') throw new Error('x')
          const s = await this.stopHop(request)
          void s
        }

        async stopHop (request: string): Promise<unknown> {
          await sleep(1)
          return request === 'ok' ? { stream: 1 } : undefined
        }
      }
      expect(patchServerConnect(tracer, joinKey, CircuitRelayServer)).to.equal(1)
      const s = new CircuitRelayServer()
      await s.handleConnect({ connection: { remotePeer: peer(RELAY_A) }, request: 'ok' })
      await s.handleConnect({ connection: { remotePeer: peer(RELAY_A) }, request: 'stop-fails' })
      await s.handleConnect({ connection: { remotePeer: peer(RELAY_B) }, request: 'no-reservation' })
      let err: unknown
      try { await s.handleConnect({ connection: { remotePeer: peer(RELAY_B) }, request: 'boom' }) } catch (e) { err = e }
      expect(err).to.be.instanceOf(Error)
      // concurrent circuits keep their own answers
      await Promise.all([
        s.handleConnect({ connection: { remotePeer: peer(RELAY_A) }, request: 'ok' }),
        s.handleConnect({ connection: { remotePeer: peer(RELAY_B) }, request: 'stop-fails' })
      ])
      expect(named('relay.serve.connect')).to.deep.equal([
        'relay.serve.connect:ok', 'relay.serve.connect:stop-failed', 'relay.serve.connect:refused', 'relay.serve.connect:threw',
        'relay.serve.connect:ok', 'relay.serve.connect:stop-failed'
      ])
      expect(keysOf(recs('relay.serve.connect')[2]?.[1] as number)).to.deep.equal([k8(RELAY_B)])
    })
  })

  describe('patchServerReserveGate: reservations turned away before the store', () => {
    // shaped like circuit-relay-v2's CircuitRelayServer.handleReserve: one STATUS write per request
    class Hop {
      readonly #out: unknown[]
      constructor (out: unknown[]) { this.#out = out }
      async write (m: unknown, _o?: unknown): Promise<void> { await sleep(1); this.#out.push(m) }
    }
    class PbStream {
      readonly #out: unknown[]
      constructor (out: unknown[]) { this.#out = out }
      pb (_proto: unknown): Hop { return new Hop(this.#out) }
    }
    class CircuitRelayServer {
      deny = new Set<string>()
      full = false
      async handleReserve ({ stream, connection }: { stream: PbStream, connection: { remotePeer: unknown, remoteAddr: string } }, options?: unknown): Promise<void> {
        const hop = stream.pb('HopMessage')
        if (connection.remoteAddr.includes('/p2p-circuit')) { await hop.write({ type: 'STATUS', status: 'PERMISSION_DENIED' }, options); return }
        await sleep(1)
        if (this.deny.has(String(connection.remotePeer))) { await hop.write({ type: 'STATUS', status: 'PERMISSION_DENIED' }, options); return }
        if (connection.remoteAddr === 'boom') throw new Error('x')
        await hop.write({ type: 'STATUS', status: this.full ? 'RESERVATION_REFUSED' : 'OK' }, options)
      }
    }
    const DIRECT = '/ip4/192.168.10.20/tcp/1/ws'

    it('records gater and relayed-connection denials keyed by the client, leaves store answers alone, and writes every status unchanged', async () => {
      const { tracer, lines, named, recs, keysOf } = harness()
      expect(patchServerReserveGate(tracer, joinKey, CircuitRelayServer)).to.equal(1)
      expect(patchServerReserveGate(tracer, joinKey, CircuitRelayServer), 'twice').to.equal(0)
      const s = new CircuitRelayServer()
      s.deny.add(RELAY_B)
      const out: unknown[] = []
      const ask = (id: string, addr = DIRECT): Promise<void> => s.handleReserve({ stream: new PbStream(out), connection: { remotePeer: peer(id), remoteAddr: addr } }, { o: 1 })
      await ask(RELAY_A)
      await ask(RELAY_B)
      await ask(SELF, `${DIRECT}/p2p/${RELAY_A}/p2p-circuit`)
      s.full = true
      await ask(RELAY_A)
      s.full = false
      // concurrent requests keep their own answers
      await Promise.all([ask(RELAY_B), ask(RELAY_A)])
      let err: unknown
      try { await ask(RELAY_A, 'boom') } catch (e) { err = e }
      expect((err as Error).message, 'an error passes through').to.equal('x')
      expect(named('relay.serve.reserve')).to.deep.equal(['relay.serve.reserve:denied', 'relay.serve.reserve:denied-relayed', 'relay.serve.reserve:denied'])
      const r = recs('relay.serve.reserve')
      expect(keysOf(r[0]?.[1] as number)).to.deep.equal([k8(RELAY_B)])
      expect(keysOf(r[1]?.[1] as number)).to.deep.equal([k8(SELF)])
      expect(keysOf(r[2]?.[1] as number)).to.deep.equal([k8(RELAY_B)])
      expect(out.map((m) => (m as { status: string }).status)).to.have.members(['OK', 'PERMISSION_DENIED', 'PERMISSION_DENIED', 'RESERVATION_REFUSED', 'PERMISSION_DENIED', 'OK'])
      expect(out).to.have.length(6)
      expect(JSON.stringify(lines)).to.not.include(RELAY_B)
    })

    it('a request without a usable stream runs unpatched and is not recorded', async () => {
      const { tracer, named } = harness()
      class Bare {
        async handleReserve (a: unknown): Promise<unknown> { return a }
      }
      expect(patchServerReserveGate(tracer, joinKey, Bare)).to.equal(1)
      const arg = { stream: 1, connection: { remotePeer: peer(RELAY_A) } }
      expect(await new Bare().handleReserve(arg), 'the same argument').to.equal(arg)
      expect(named('relay.serve.reserve')).to.deep.equal([])
    })
  })

  describe('errorClassOf: the class of a failed connection, never its message', () => {
    const coded = (name: string, code: string, msg = 'connect ECONNREFUSED 198.51.100.7:4011'): Error => Object.assign(new Error(msg), { name, code })
    class TimeoutError extends Error { override name = 'TimeoutError' }

    it('names the class, a plain Error and a code', () => {
      expect(errorClassOf(new TimeoutError('took 5000 ms'))).to.equal('TimeoutError')
      expect(errorClassOf(new Error('weird failure text'))).to.equal('Error')
      expect(errorClassOf(coded('Error', 'ECONNREFUSED'))).to.equal('Error.ECONNREFUSED')
      expect(errorClassOf(coded('Error', 'ERR_UNSUPPORTED_PROTOCOL'))).to.equal('Error.ERR_UNSUPPORTED_PROTOCOL')
    })

    it('lists the distinct inner classes of a wrapper, sorted, at most three', () => {
      const agg = new AggregateError([coded('Error', 'ECONNREFUSED'), new TimeoutError('t'), coded('Error', 'ECONNREFUSED')], 'all multiaddr dials failed')
      expect(errorClassOf(agg)).to.equal('AggregateError/Error.ECONNREFUSED/TimeoutError')
      const many = new AggregateError([coded('Error', 'ECONNRESET'), coded('Error', 'ETIMEDOUT'), coded('Error', 'EHOSTUNREACH'), new TimeoutError('t')], 'x')
      expect(errorClassOf(many)).to.equal('AggregateError/Error.ECONNRESET/Error.EHOSTUNREACH/Error.ETIMEDOUT/more')
      expect(errorClassOf(new Error('wrapped', { cause: coded('Error', 'ENETUNREACH') }))).to.equal('Error/Error.ENETUNREACH')
      expect(errorClassOf(new AggregateError([], 'none'))).to.equal('AggregateError')
    })

    it('never takes text that is not a class or a code', () => {
      expect(errorClassOf(coded('connect to 198.51.100.7 failed', 'not a code 198.51'))).to.equal('threw')
      expect(errorClassOf(coded('Error', 'ECONNREFUSED 198.51.100.7'))).to.equal('Error')
      expect(errorClassOf(`string with ${RELAY_A}`)).to.equal('threw')
      expect(errorClassOf(undefined)).to.equal('threw')
      expect(errorClassOf({ message: RELAY_A })).to.equal('threw')
      class ErrorEvent { readonly message = RELAY_A }
      expect(errorClassOf(new ErrorEvent())).to.equal('ErrorEvent')
      const throwing = new Proxy({}, { get () { throw new Error('boom') } })
      expect(errorClassOf(throwing)).to.equal('threw')
      const deep = new AggregateError([new AggregateError([new AggregateError([coded('Error', 'EPIPE')], 'c')], 'b')], 'a')
      expect(errorClassOf(deep)).to.equal('AggregateError/AggregateError')
    })
  })

  describe('relay homecoming', () => {
    const g = globalThis as unknown as Record<string, unknown>
    afterEach(() => { delete g.__VT_PROFILER__ })

    // a node held on B, its second choice, with A back: one tick moves it home
    const node = () => {
      const held = new Set<string>([ADDR_B])
      const calls: string[] = []
      const port: RelayHomecomingPort = {
        settled: () => true,
        heldRelays: () => [...held],
        probe: async (a) => { calls.push(`probe ${a === ADDR_A ? 'A' : 'B'}`); await sleep(1); return true },
        release: async (a) => { calls.push(`release ${a === ADDR_A ? 'A' : 'B'}`); await sleep(1); held.delete(a) },
        reserve: async (addrs) => {
          calls.push(`reserve ${addrs.length}`)
          await sleep(2)
          if (addrs.length === 1) held.add(addrs[0] as string)
          return true
        }
      }
      return { port, calls, held }
    }

    it('wrapHomecomingPort times probes, releases and reserves, records an acting tick and its target, and nothing for an idle one', async () => {
      const { tracer, lines, named, recs, keysOf } = harness()
      const { port } = node()
      const prof = wrapHomecomingPort(tracer, joinKey, port, [ADDR_A, ADDR_B], 2)
      expect(await prof.port.probe(ADDR_A)).to.equal(true)
      await prof.port.release(ADDR_B)
      expect(await prof.port.reserve([ADDR_A])).to.equal(true)
      expect(prof.port.heldRelays()).to.deep.equal([ADDR_A])
      expect(await prof.tick(async () => ({ kind: 'idle', reason: 'home' }))).to.deep.equal({ kind: 'idle', reason: 'home' })
      expect(await prof.tick(async () => { await sleep(3); return { kind: 'moved', to: 0, released: [1] } })).to.deep.equal({ kind: 'moved', to: 0, released: [1] })
      await sleep(0)
      expect(named('relay.home.start')).to.deep.equal(['relay.home.start:2'])
      expect(named('relay.home.probe')).to.deep.equal(['relay.home.probe:yes'])
      expect(named('relay.home.release')).to.deep.equal(['relay.home.release'])
      expect(named('relay.home.reserve')).to.deep.equal(['relay.home.reserve:ok'])
      const [tick] = recs('relay.home:')
      expect(named('relay.home:')).to.deep.equal(['relay.home:moved'])
      expect((tick?.[6] as number) - (tick?.[5] as number), 'the tick is timed from its start').to.be.greaterThan(2000)
      expect(keysOf(tick?.[1] as number)).to.deep.equal([k8(RELAY_A)])
      expect(JSON.stringify(lines)).to.not.include('192.168')
    })

    it('the loop uses the profiler\'s port when one is installed, and acts the same with a throwing hook or none', async () => {
      const { tracer, named } = harness()
      const run = async (): Promise<{ outcome: unknown, calls: string[] }> => {
        const n = node()
        const h = superviseRelayHomecoming([ADDR_A, ADDR_B], n.port, { checkMs: 3_600_000 })
        try {
          return { outcome: await h.tick(), calls: n.calls }
        } finally {
          h.stop()
        }
      }
      const plain = await run()
      expect(plain.outcome).to.deep.equal({ kind: 'moved', to: 0, released: [1] })
      g.__VT_PROFILER__ = { relayHomecoming: () => { throw new Error('boom') } }
      expect(await run(), 'a throwing hook').to.deep.equal(plain)
      g.__VT_PROFILER__ = { relayHomecoming: () => ({ port: {}, tick: 1 }) }
      expect(await run(), 'a malformed hook').to.deep.equal(plain)
      g.__VT_PROFILER__ = { relayHomecoming: (p: RelayHomecomingPort, relays: readonly string[], k: number) => wrapHomecomingPort(tracer, joinKey, p, relays, k) }
      const profiled = await run()
      expect(profiled, 'profiled').to.deep.equal(plain)
      await sleep(0)
      expect(named('relay.home:')).to.deep.equal(['relay.home:moved'])
      expect(named('relay.home.probe')).to.deep.equal(['relay.home.probe:yes'])
      expect(named('relay.home.release')).to.have.length(1)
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
    // patch copies, so the installed classes stay untouched for other tests
    const copy = (C: unknown): unknown => {
      const proto = Object.create(null) as Record<string, unknown>
      for (const k of Object.getOwnPropertyNames((C as { prototype: object }).prototype)) {
        const d = Object.getOwnPropertyDescriptor((C as { prototype: object }).prototype, k)
        if (d !== undefined) Object.defineProperty(proto, k, d)
      }
      return { prototype: proto }
    }

    it('circuit-relay-v2 server ReservationStore.reserve and CircuitRelayServer.handleConnect/stopHop are patchable', async () => {
      const { tracer } = harness()
      const store = await import(pathToFileURL(find('@libp2p/circuit-relay-v2/dist/src/server/reservation-store.js')).href) as Record<string, unknown>
      const server = await import(pathToFileURL(find('@libp2p/circuit-relay-v2/dist/src/server/index.js')).href) as Record<string, unknown>
      expect(patchServerReservations(tracer, joinKey, copy(store.ReservationStore)), 'server ReservationStore.reserve').to.equal(1)
      expect(patchServerConnect(tracer, joinKey, copy(server.CircuitRelayServer)), 'CircuitRelayServer.handleConnect').to.equal(1)
      expect(patchServerReserveGate(tracer, joinKey, copy(server.CircuitRelayServer)), 'CircuitRelayServer.handleReserve').to.equal(1)
    })

    it('peerIdFromMultihashBytes gives libp2p\'s own peer id string, and nothing for what is not a multihash', async () => {
      const pid = await import(pathToFileURL(find('@libp2p/peer-id/dist/src/index.js')).href) as { peerIdFromString (s: string): { toMultihash (): { bytes: Uint8Array } } }
      for (const id of [RELAY_A, RELAY_B, SELF]) expect(peerIdFromMultihashBytes(pid.peerIdFromString(id).toMultihash().bytes)).to.equal(id)
      expect(peerIdFromMultihashBytes(new Uint8Array([0, 0, 1]))).to.equal('112')
      expect(peerIdFromMultihashBytes(new Uint8Array([0, 0]))).to.equal('11')
      expect(peerIdFromMultihashBytes(new Uint8Array([1]))).to.equal(undefined)
      expect(peerIdFromMultihashBytes(new Uint8Array(129))).to.equal(undefined)
      expect(peerIdFromMultihashBytes('12D3Koo')).to.equal(undefined)
      expect(peerIdFromMultihashBytes(undefined)).to.equal(undefined)
    })

    it('the real CircuitRelayServer.handleConnect: a circuit is keyed by the asker then its target, and the answer is unchanged', async () => {
      const { tracer, named, recs, keysOf, lines } = harness()
      const server = await import(pathToFileURL(find('@libp2p/circuit-relay-v2/dist/src/server/index.js')).href) as Record<string, unknown>
      const pid = await import(pathToFileURL(find('@libp2p/peer-id/dist/src/index.js')).href) as { peerIdFromString (s: string): { toMultihash (): { bytes: Uint8Array } } }
      const C = copy(server.CircuitRelayServer) as { prototype: Record<string, unknown> }
      expect(patchServerConnect(tracer, joinKey, C)).to.equal(1)
      const writes: unknown[] = []
      const asked: string[] = []
      const srv = Object.create(C.prototype) as { handleConnect (a: unknown, o: unknown): Promise<void> }
      Object.assign(srv, {
        log: Object.assign(() => undefined, { error: () => undefined, trace: () => undefined }),
        reservationStore: { get: (p: unknown) => { asked.push(String(p)); return undefined } }
      })
      const stream = { pb: () => ({ write: async (m: unknown) => { writes.push(m) } }) }
      const request = { type: 'CONNECT', peer: { id: pid.peerIdFromString(RELAY_B).toMultihash().bytes, addrs: [] } }
      await srv.handleConnect({ stream, request, connection: { remotePeer: peer(RELAY_A), remoteAddr: multiaddr('/ip4/192.168.10.20/tcp/1/ws') } }, {})
      // a request with no target: keyed by the asker only
      await srv.handleConnect({ stream, request: { type: 'CONNECT' }, connection: { remotePeer: peer(RELAY_A), remoteAddr: multiaddr('/ip4/192.168.10.20/tcp/1/ws') } }, {})
      expect(asked, 'the server looked up the same target').to.deep.equal([RELAY_B])
      expect(writes).to.deep.equal([{ type: 'STATUS', status: 'NO_RESERVATION' }, { type: 'STATUS', status: 'MALFORMED_MESSAGE' }])
      expect(named('relay.serve.connect')).to.deep.equal(['relay.serve.connect:refused', 'relay.serve.connect:refused'])
      expect(keysOf(recs('relay.serve.connect')[0]?.[1] as number)).to.deep.equal([k8(RELAY_A), k8(RELAY_B)])
      expect(keysOf(recs('relay.serve.connect')[1]?.[1] as number)).to.deep.equal([k8(RELAY_A)])
      expect(JSON.stringify(lines)).to.not.include(RELAY_B)
    })

    it('the real CircuitRelayServer.handleReserve: a gater denial is recorded, written unchanged, and never reaches the store', async () => {
      const { tracer, named, recs, keysOf } = harness()
      const server = await import(pathToFileURL(find('@libp2p/circuit-relay-v2/dist/src/server/index.js')).href) as Record<string, unknown>
      const C = copy(server.CircuitRelayServer) as { prototype: Record<string, unknown> }
      expect(patchServerReserveGate(tracer, joinKey, C)).to.equal(1)
      const writes: unknown[] = []
      let storeCalls = 0
      let denyAsks = 0
      const srv = Object.create(C.prototype) as { handleReserve (a: unknown, o: unknown): Promise<void> }
      Object.assign(srv, {
        log: Object.assign(() => undefined, { error: () => undefined, trace: () => undefined }),
        components: { connectionGater: { denyInboundRelayReservation: async () => { denyAsks++; return true } } },
        reservationStore: { reserve: () => { storeCalls++; return { status: 'OK' } } }
      })
      const stream = { pb: () => ({ write: async (m: unknown) => { writes.push(m) } }) }
      await srv.handleReserve({ stream, connection: { remotePeer: peer(RELAY_A), remoteAddr: multiaddr('/ip4/192.168.10.20/tcp/1/ws') } }, {})
      await srv.handleReserve({ stream, connection: { remotePeer: peer(RELAY_B), remoteAddr: multiaddr(`/ip4/192.168.10.20/tcp/1/ws/p2p/${RELAY_A}/p2p-circuit`) } }, {})
      expect(denyAsks, 'the gater is asked once, for the direct request only').to.equal(1)
      expect(storeCalls).to.equal(0)
      expect(writes).to.deep.equal([{ type: 'STATUS', status: 'PERMISSION_DENIED' }, { type: 'STATUS', status: 'PERMISSION_DENIED' }])
      expect(named('relay.serve.reserve')).to.deep.equal(['relay.serve.reserve:denied', 'relay.serve.reserve:denied-relayed'])
      expect(keysOf(recs('relay.serve.reserve')[0]?.[1] as number)).to.deep.equal([k8(RELAY_A)])
    })
  })
})
