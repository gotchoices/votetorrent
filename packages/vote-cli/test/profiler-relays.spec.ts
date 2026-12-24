// The relay records end to end on the host side: the Node loader routes libp2p's connection manager and
// circuit-relay reservation store to the patcher, and both reports turn the records (written by the real
// portable patchers over fake classes) into the "Relays and connection limits" section.
import { expect } from 'chai'
import { peerIdFromString } from '@libp2p/peer-id'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { patchConnectionAccept, patchConnectionOpen, patchRelayReservations, patchServerConnect, patchServerReservations, patchServerReserveGate, recordRelayOrder, wrapHomecomingPort } from '@votetorrent/workflows/profiler'

import { applyRecord, emptyTrace } from '../src/run/profiler/analyze.js'
import { buildDeviceReport } from '../src/run/profiler/device-report.js'
import { matchRule, wrapperFor } from '../src/run/profiler/module-hooks.js'
import { relayFacts, renderRelaySection } from '../src/run/profiler/relay-report.js'
import { joinKey } from '../src/run/profiler/catalog.js'
import { Tracer } from '../src/run/profiler/tracer.js'

const A = '12D3KooWPuPVxFnowQT51cz7kPamk157iUXv2DeDUwdv4vUrQf5P'
const B = '12D3KooWLWfC1JSpJ1pijRLPQHVDXmQi3H93phFHLyGBVmL8YRv1'
const k8 = (id: string): string => createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 8)
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** A node that orders [B, A] and uses only B (k = 1), is refused by B, gets a slot on A, and turns one connection away at its cap. */
async function nodeTrace (label: string, device: boolean): Promise<string[]> {
  const lines: string[] = []
  const tracer = new Tracer({ sink: { write: (l) => lines.push(l) }, label, foldUs: 0 })
  tracer.meta({ v: 2, label, pid: 7, role: 'voter', startUs: tracer.nowUs(), epochMs: Date.UTC(2026, 11, 14, 12, 0, 0), foldUs: 0, ...(device ? { platform: 'hermes', device: { model: 'Redmi 8' } } : {}) })
  class ReservationStore {
    async addRelay (p: { toString (): string }): Promise<string> {
      await sleep(3)
      if (p.toString() === B) throw new Error('reservation failed with status RESERVATION_REFUSED')
      return 'slot'
    }
  }
  class DefaultConnectionManager {
    maxConnections = 1
    getConnections (): unknown[] { return [1] }
    acceptIncomingConnection (): boolean { return false }
    async openConnection (p: { toString (): string }): Promise<string> {
      if (p.toString() === B) throw Object.assign(new Error('x'), { name: 'ConnectionClosedError' })
      return 'c'
    }
  }
  patchRelayReservations(tracer, joinKey, ReservationStore)
  patchConnectionAccept(tracer, DefaultConnectionManager)
  patchConnectionOpen(tracer, joinKey, DefaultConnectionManager)
  recordRelayOrder(tracer, joinKey, [`/ip4/192.168.10.21/tcp/1/ws/p2p/${B}`, `/ip4/192.168.10.20/tcp/1/ws/p2p/${A}`], 1)
  const store = new ReservationStore()
  const mgr = new DefaultConnectionManager()
  await mgr.openConnection({ toString: () => B }).catch(() => undefined)
  await mgr.openConnection({ toString: () => A })
  await mgr.openConnection({ toString: () => A })
  await store.addRelay({ toString: () => B }).catch(() => undefined)
  await store.addRelay({ toString: () => A })
  new DefaultConnectionManager().acceptIncomingConnection()
  tracer.flushHists(true)
  return lines
}

const SELF = '12D3KooWGycmXA5UReHHxr19cyk3Jb4NfXJr7odkJKLy5nszqR6Y'
const lab = (id: string): string => `${k8(id)} (…${id.slice(-8)})`

/** Keyed by peer id like libp2p's PeerMap. */
class PeerMap<V> {
  private readonly m = new Map<string, V>()
  get size (): number { return this.m.size }
  get (p: unknown): V | undefined { return this.m.get(String(p)) }
  set (p: unknown, v: V): void { this.m.set(String(p), v) }
  delete (p: unknown): boolean { return this.m.delete(String(p)) }
}

/**
 * A vt peer after the T4 merge: a slot on A, a renewal, a still-good renewal, the slot lost and regained after
 * ~30 ms, a homecoming move, and the same process relaying for others (2 new + 1 refused + 1 denied reservations, one
 * expiry, one ok circuit and one refused).
 */
async function t4Trace (): Promise<string[]> {
  const lines: string[] = []
  const tracer = new Tracer({ sink: { write: (l) => lines.push(l) }, label: 'kh-a', foldUs: 0 })
  tracer.meta({ v: 2, label: 'kh-a', pid: 9, role: 'keyholder', startUs: tracer.nowUs(), epochMs: Date.UTC(2026, 11, 15, 6, 0, 0), foldUs: 0 })
  class ReservationStore extends EventTarget {
    peerId = { toString: () => SELF }
    reservations = new PeerMap<{ id: number }>()
    reserveQueue = { find: () => undefined }
    async addRelay (p: { toString (): string }): Promise<unknown> {
      await sleep(2)
      const had = this.reservations.get(p)
      if (had !== undefined && (this as { keep?: boolean }).keep === true) return { relay: p, details: had }
      const r = { id: Math.random() }
      this.reservations.set(p, r)
      return { relay: p, details: r }
    }

    drop (id: string): void {
      this.reservations.delete(id)
      this.dispatchEvent(Object.assign(new Event('relay:removed'), { detail: { relay: { toString: () => id } } }))
    }
  }
  class ServerStore {
    reservations = new PeerMap<{ signal: AbortSignal, ctl: AbortController }>()
    reserve (p: { toString (): string }): { status: string } {
      if (this.reservations.size >= 2 && this.reservations.get(p) === undefined) return { status: 'RESERVATION_REFUSED' }
      const ctl = new AbortController()
      this.reservations.set(p, { signal: ctl.signal, ctl })
      return { status: 'OK' }
    }

    removeReservation (p: unknown): void { this.reservations.delete(p) }
  }
  class CircuitRelayServer {
    async handleConnect (a: { connection: { remotePeer: unknown }, request: { kind: string, peer?: { id: Uint8Array } } }): Promise<void> {
      await sleep(1)
      if (a.request.kind === 'ok') await this.stopHop()
    }

    async stopHop (): Promise<unknown> { await sleep(1); return {} }

    // the gater said no: one PERMISSION_DENIED written, the store never asked
    async handleReserve (a: { stream: { pb (p: unknown): { write (m: unknown): Promise<void> } }, connection: { remotePeer: unknown, remoteAddr: string } }): Promise<void> {
      await sleep(1)
      await a.stream.pb('HopMessage').write({ type: 'STATUS', status: 'PERMISSION_DENIED' })
    }
  }
  patchRelayReservations(tracer, joinKey, ReservationStore)
  patchServerReservations(tracer, joinKey, ServerStore)
  patchServerConnect(tracer, joinKey, CircuitRelayServer)
  patchServerReserveGate(tracer, joinKey, CircuitRelayServer)
  const A_ADDR = `/ip4/192.168.10.20/tcp/1/ws/p2p/${A}`
  const B_ADDR = `/ip4/192.168.10.21/tcp/1/ws/p2p/${B}`
  recordRelayOrder(tracer, joinKey, [A_ADDR, B_ADDR], 2)
  const store = new ReservationStore()
  const a = { toString: () => A }
  await store.addRelay(a)
  await store.addRelay(a)
  ;(store as { keep?: boolean }).keep = true
  await store.addRelay(a)
  store.drop(A)
  await sleep(30)
  await store.addRelay(a)
  // the homecoming loop's port, profiled
  let held = [B_ADDR]
  const prof = wrapHomecomingPort(tracer, joinKey, {
    settled: () => true,
    heldRelays: () => held,
    probe: async (_addr: string) => { await sleep(1); return true },
    release: async (_addr: string) => { await sleep(1); held = [] },
    reserve: async (addrs: string[]) => { await sleep(5); if (addrs.length === 1) held = [addrs[0] as string]; return true }
  }, [A_ADDR, B_ADDR], 2)
  await prof.tick(async () => {
    await prof.port.probe(A_ADDR)
    await prof.port.release(B_ADDR)
    await prof.port.reserve([A_ADDR])
    await prof.port.reserve([A_ADDR, B_ADDR])
    return { kind: 'moved', to: 0, released: [1] }
  })
  await sleep(0)
  // relaying for others
  const srv = new ServerStore()
  srv.reserve({ toString: () => A })
  srv.reserve({ toString: () => B })
  srv.reserve({ toString: () => SELF })
  srv.reservations.get(A)?.ctl.abort()
  const relay = new CircuitRelayServer()
  await relay.handleConnect({ connection: { remotePeer: { toString: () => A } }, request: { kind: 'ok', peer: { id: peerIdFromString(SELF).toMultihash().bytes } } })
  await relay.handleConnect({ connection: { remotePeer: { toString: () => B } }, request: { kind: 'no' } })
  await relay.handleReserve({ stream: { pb: () => ({ write: async () => undefined }) }, connection: { remotePeer: { toString: () => B }, remoteAddr: '/ip4/192.168.10.21/tcp/1/ws' } })
  tracer.flushHists(true)
  return lines
}

describe('profiler: relay records in the reports', () => {
  it('reads renewals, lost slots, the time without a slot, homecoming moves and relay-server records (15 Dec)', async () => {
    const t = emptyTrace('x')
    for (const l of await t4Trace()) applyRecord(t, JSON.parse(l) as unknown[])
    const f = relayFacts(t)
    expect(f.attempts.map((x) => `${x.kind} ${x.outcome}`)).to.deep.equal(['reserve ok', 'renew ok', 'renew held', 'lost lost', 'reserve ok'])
    expect(f.attempts.every((x) => x.node === lab(SELF)), 'each record names the node').to.equal(true)
    expect(f.gaps).to.have.length(1)
    expect(f.gaps[0]!.toUs! - f.gaps[0]!.fromUs, 'about the 30 ms sleep plus the ask').to.be.greaterThan(25_000)
    expect(f.home.started).to.equal(true)
    expect(f.home.k).to.equal(2)
    expect(f.home.ticks.map((x) => x.kind)).to.deep.equal(['moved'])
    expect(f.home.ticks[0]!.to).to.equal(lab(A))
    expect(f.home.ticks[0]!.unreachableUs, 'release to the granted slot').to.be.greaterThan(4_000)
    expect(f.home.probes).to.deep.equal({ yes: 1, no: 0 })
    expect(f.serve?.reserve).to.deep.equal({ new: 2, refused: 1, denied: 1 })
    expect(f.serve?.ended).to.deep.equal({ expired: 1 })
    expect(f.serve?.connect).to.deep.equal({ ok: 1, refused: 1 })
    const md = renderRelaySection([{ label: 'kh-a (9)', trace: t }]).join('\n')
    expect(md).to.include('| ok 2 | ok 1, held 1 | 1 |')
    expect(md).to.include('### Relay homecoming and fallback')
    expect(md).to.include('| kh-a (9) | 2 | 1 | 0 | 0 | 1/0 | 1 |')
    expect(md).to.include('### This process as a relay server')
    expect(md).to.include('| kh-a (9) | 2 / 0 / 1 / 1 | expired 1 | 3 | ok 1, refused 1 |')
    expect(Object.values(f.serve?.pairs ?? {}).map((p) => `${p.asker} ${p.target} ${JSON.stringify(p.outcomes)}`)).to.deep.equal([
      `${k8(A)} ${k8(SELF)} {"ok":1}`, `${k8(B)} not recorded {"refused":1}`
    ])
    expect(md).to.include('| Process | Asked by | To | Circuits by outcome | Setup max (ms) |')
    expect(md).to.include(`| kh-a (9) | ${k8(A)} | ${k8(SELF)} | ok 1 |`)
    expect(md).to.include(`| kh-a (9) | ${k8(B)} | not recorded | refused 1 |`)
    expect(md).to.include('| lost | lost | — |')
    expect(md).to.not.include('predate the 15 Dec')
    expect(md).to.not.include('192.168')
    for (const id of [A, B, SELF]) expect(md).to.not.include(id)
  })


  it('the Node loader patches libp2p\'s connection manager, the relay reservation store and the relay server, and only those files', () => {
    const base = 'file:///x/node_modules'
    expect(matchRule(`${base}/libp2p/dist/src/connection-manager/index.js`)?.id).to.equal('libp2p-connmgr')
    expect(matchRule(`${base}/@libp2p/circuit-relay-v2/dist/src/transport/reservation-store.js`)?.id).to.equal('relay-client')
    expect(matchRule(`${base}/@libp2p/circuit-relay-v2/dist/src/server/reservation-store.js`)?.id).to.equal('relay-server-store')
    expect(matchRule(`${base}/@libp2p/circuit-relay-v2/dist/src/server/index.js`)?.id).to.equal('relay-server')
    expect(matchRule(`${base}/@libp2p/circuit-relay-v2/dist/src/server/reservation-voucher.js`)).to.equal(undefined)
    expect(matchRule(`${base}/libp2p/dist/src/connection-manager/connection-pruner.js`)).to.equal(undefined)
    const src = wrapperFor(`${base}/libp2p/dist/src/connection-manager/index.js`, matchRule(`${base}/libp2p/dist/src/connection-manager/index.js`)!, () => 'export class DefaultConnectionManager {}')
    expect(src).to.include('__P.patchModule("libp2p-connmgr", __o)')
  })

  it('relayFacts reads the order, each attempt by outcome, the first slot and the refusals', async () => {
    const t = emptyTrace('x')
    for (const l of await nodeTrace('mac-v1', false)) applyRecord(t, JSON.parse(l) as unknown[])
    const f = relayFacts(t)
    expect(f.order).to.deep.equal([`${k8(B)} (…${B.slice(-8)})`, `${k8(A)} (…${A.slice(-8)})`])
    expect(f.used).to.equal(1)
    expect(f.attempts.map((a) => [a.relay, a.outcome])).to.deep.equal([[f.order[0], 'refused'], [f.order[1], 'ok']])
    expect(f.attempts[1]!.durUs).to.be.greaterThan(1000)
    expect(f.refusals['max-connections']?.n).to.equal(1)
    const md = renderRelaySection([{ label: 'mac-v1 (7)', trace: t }]).join('\n')
    expect(md).to.include('## Relays and connection limits')
    // no node key and no renewal: read as a trace from before the 15 Dec records, so nothing is shown as zero
    expect(md).to.include('| refused 1, ok 1 | none | not recorded | not recorded |')
    expect(md).to.include('predate the 15 Dec records')
    expect(md).to.include('no (choice 2)')
    expect(md).to.include(`${k8(B)} (…${B.slice(-8)})* → ${k8(A)} (…${A.slice(-8)}) |`)
    expect(md).to.include('max-connections 1')
    expect(md).to.include(`${k8(B)}: 1/1 (ConnectionClosedError 1); ${k8(A)}: 0/2`)
    expect(md).to.not.include('192.168')
    expect(md).to.not.include(A)
  })

  it('says the records are missing, never zero, for traces without them', () => {
    const md = renderRelaySection([{ label: 'old', trace: emptyTrace('old') }]).join('\n')
    expect(md).to.include('No relay records in these traces')
    expect(md).to.include('Not measured, not zero')
  })

  it('the device report carries the section for phone traces', async () => {
    const state = mkdtempSync(join(tmpdir(), 'vt-relay-report-'))
    try {
      const dir = join(state, 'ev', 'profile')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'voter-redmi.trace.jsonl'), (await nodeTrace('redmi', true)).join('\n') + '\n')
      const r = await buildDeviceReport(state)
      const md = readFileSync(r.files.find((f) => f.endsWith('DEVICE-PROFILE.md'))!, 'utf8')
      expect(md).to.include('## Relays and connection limits')
      expect(md).to.include('| redmi |')
      expect(md).to.not.include(B)
    } finally {
      rmSync(state, { recursive: true, force: true })
    }
  })
})
