// The relay records end to end on the host side: the Node loader routes libp2p's connection manager and
// circuit-relay reservation store to the patcher, and both reports turn the records (written by the real
// portable patchers over fake classes) into the "Relays and connection limits" section.
import { expect } from 'chai'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { patchConnectionAccept, patchConnectionOpen, patchRelayReservations, recordRelayOrder } from '@votetorrent/workflows/profiler'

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

describe('profiler: relay records in the reports', () => {
  it('the Node loader patches libp2p\'s connection manager and the relay reservation store, and only those files', () => {
    const base = 'file:///x/node_modules'
    expect(matchRule(`${base}/libp2p/dist/src/connection-manager/index.js`)?.id).to.equal('libp2p-connmgr')
    expect(matchRule(`${base}/@libp2p/circuit-relay-v2/dist/src/transport/reservation-store.js`)?.id).to.equal('relay-client')
    expect(matchRule(`${base}/@libp2p/circuit-relay-v2/dist/src/server/reservation-store.js`)).to.equal(undefined)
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
    expect(md).to.include('refused 1, ok 1')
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
