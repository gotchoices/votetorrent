// Trace format v2 (mobile profiling plan P1, P2, P3, P5, P8): the threw flag on spans and agg
// cells, per-call histograms with byte lengths, async crypto time-to-settle, the per-step
// context-carry counts, calibration, and the open-connection count in the runtime sample.
import { expect } from 'chai'
import { createHash } from 'node:crypto'

import {
  HIST_FLUSH_US,
  Tracer,
  bucketMid,
  byteLengthOf,
  calibrateSync,
  calibrateThen,
  histBucket,
  installDeviceProfiler,
  installPromiseContext,
  wrapFunction,
  type DeviceProfiler,
  type Hist,
  type Span,
  type SpanStore
} from '../../src/profiler/index.js'

function syncStore (): SpanStore {
  let cur: Span | undefined
  return {
    getStore: () => cur,
    run<R> (span: Span, fn: () => R): R {
      const prev = cur
      cur = span
      try {
        return fn()
      } finally {
        cur = prev
      }
    }
  }
}

function harness (foldUs = 50) {
  const lines: unknown[][] = []
  let now = 1_000_000
  const tracer = new Tracer({
    sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]) },
    label: 't',
    nowUs: () => now,
    store: syncStore(),
    foldUs
  })
  return { tracer, lines, advance: (us: number) => { now += us }, at: () => now }
}

const lastH = (lines: unknown[][]): [string, number, Record<string, Hist>, Record<string, number>] | undefined =>
  lines.filter((l) => l[0] === 'h').pop() as [string, number, Record<string, Hist>, Record<string, number>] | undefined

describe('profiler: trace format v2', () => {
  it('flags a span whose call threw or rejected, and never one that succeeded', async () => {
    const { tracer, lines, advance } = harness(0)
    const ok = tracer.nameId('ok', 'engine')
    const bad = tracer.nameId('bad', 'engine')
    const rej = tracer.nameId('rej', 'engine')
    const root = tracer.startRoot('verb', 't', tracer.nameId('step', 'verb'))
    tracer.als.run(root, () => {
      tracer.span(ok, () => { advance(10) }, undefined, [])
      expect(() => tracer.span(bad, () => { advance(10); throw new Error('secret text') }, undefined, [])).to.throw('secret text')
    })
    const p = tracer.als.run(root, () => tracer.span(rej, () => Promise.reject(new Error('nope')), undefined, []))
    await p.then(() => expect.fail('resolved'), (e: Error) => expect(e.message).to.equal('nope'))
    tracer.endSpan(root)
    const spans = lines.filter((l) => l[0] === 's')
    const byName = (id: number) => spans.find((s) => s[4] === id) as unknown[]
    expect(byName(ok)).to.have.length(8)
    expect(byName(bad)).to.have.length(9)
    expect(byName(bad)[8]).to.equal(1)
    expect(byName(rej)[8]).to.equal(1)
    // no error text anywhere
    expect(JSON.stringify(lines)).to.not.include('secret')
    expect(JSON.stringify(lines)).to.not.include('nope')
  })

  it('counts folded and leaf calls that threw in the agg cell and the histogram', () => {
    const { tracer, lines, advance } = harness()
    const root = tracer.startRoot('verb', 't', tracer.nameId('step', 'verb'))
    const verify = wrapFunction(tracer, (x: Uint8Array) => { advance(7); if (x.length === 0) throw new Error('bad sig'); return true }, { name: 'ed.verify', cat: 'crypto.verify', mode: 'leaf' })
    tracer.als.run(root, () => {
      verify(new Uint8Array(64))
      expect(() => verify(new Uint8Array(0))).to.throw('bad sig')
      verify(new Uint8Array(64))
    })
    tracer.endSpan(root)
    tracer.flushUnscoped(true)
    const r = lines.find((l) => l[0] === 'r') as unknown[]
    expect((r[7] as Record<string, number[]>)['crypto.verify']).to.deep.equal([3, 21, 1])
    const h = lastH(lines)
    expect(h).to.not.equal(undefined)
    const verifyId = tracer.nameId('ed.verify', 'crypto.verify')
    const rootId = r[4] as number
    const cell = (h as NonNullable<typeof h>)[2][`${rootId}|crypto.verify|${verifyId}`] as Hist
    expect(cell.n).to.equal(3)
    expect(cell.f).to.equal(1)
    expect(cell.lo).to.equal(7)
    expect(cell.hi).to.equal(7)
    // sized category: input bytes of all three calls; output of the two that returned (a boolean: no bytes)
    expect(cell.bi).to.equal(128)
    expect(cell.bo).to.equal(undefined)
  })

  it('histograms keep exact min/max, bucket counts and input/output bytes per step and call name', () => {
    const { tracer, lines, advance } = harness()
    const root = tracer.startRoot('verb', 't', tracer.nameId('join network', 'verb'))
    const enc = wrapFunction(tracer, (x: Uint8Array) => { advance(x.length); return new Uint8Array(x.length + 16) }, { name: 'noise.encrypt', cat: 'crypto.encrypt', mode: 'leaf' })
    const sql = wrapFunction(tracer, () => { advance(3) }, { name: 'udf:x', cat: 'sql.udf', mode: 'leaf' })
    tracer.als.run(root, () => {
      enc(new Uint8Array(100))
      enc(new Uint8Array(1000))
      enc(new Uint8Array(10))
      sql()
    })
    tracer.endSpan(root)
    tracer.flushUnscoped(true)
    const h = lastH(lines) as NonNullable<ReturnType<typeof lastH>>
    const rootId = tracer.nameId('join network', 'verb')
    const e = h[2][`${rootId}|crypto.encrypt|${tracer.nameId('noise.encrypt', 'crypto.encrypt')}`] as Hist
    expect(e.n).to.equal(3)
    expect(e.lo).to.equal(10)
    expect(e.hi).to.equal(1000)
    expect(Object.values(e.b).reduce((a, b) => a + b, 0)).to.equal(3)
    expect(e.bi).to.equal(1110)
    expect(e.bo).to.equal(1110 + 48)
    expect(Object.values(e.sb ?? {}).reduce((a, b) => a + b, 0)).to.equal(3)
    // an unsized category records time only
    const s = h[2][`${rootId}|sql.udf|${tracer.nameId('udf:x', 'sql.udf')}`] as Hist
    expect(s.n).to.equal(1)
    expect(s.bi).to.equal(undefined)
  })

  it('bucket maths: midpoints are within ±10% of any value in the bucket; zero has its own bucket', () => {
    expect(histBucket(0)).to.equal(-1)
    expect(bucketMid(-1)).to.equal(0)
    for (const v of [1, 2, 3, 7, 50, 999, 12345, 1e6]) {
      const mid = bucketMid(histBucket(v))
      expect(Math.abs(mid - v) / v).to.be.below(0.1)
    }
    expect(byteLengthOf('abc')).to.equal(3)
    expect(byteLengthOf(new Uint8Array(5))).to.equal(5)
    expect(byteLengthOf(new ArrayBuffer(6))).to.equal(6)
    expect(byteLengthOf({ byteLength: 9, subarray () {} })).to.equal(9)
    expect(byteLengthOf({ byteLength: 9 })).to.equal(undefined)
    expect(byteLengthOf(42)).to.equal(undefined)
  })

  it('writes the histogram line at most every 10 s unless forced', () => {
    const { tracer, lines, advance } = harness()
    const leaf = wrapFunction(tracer, () => 1, { name: 'h', cat: 'crypto.hash', mode: 'leaf' })
    leaf()
    tracer.flushUnscoped()
    leaf()
    tracer.flushUnscoped()
    expect(lines.filter((l) => l[0] === 'h')).to.have.length(1)
    advance(HIST_FLUSH_US)
    tracer.flushUnscoped()
    expect(lines.filter((l) => l[0] === 'h')).to.have.length(2)
    leaf()
    tracer.flushUnscoped(true)
    expect(lines.filter((l) => l[0] === 'h')).to.have.length(3)
    // nothing new: nothing written, even forced
    tracer.flushUnscoped(true)
    expect(lines.filter((l) => l[0] === 'h')).to.have.length(3)
  })

  it('an async crypto leaf keeps its value and rejection, and records its time to settle apart', async () => {
    const { tracer, lines, advance } = harness()
    const root = tracer.startRoot('verb', 't', tracer.nameId('step', 'verb'))
    const digest = wrapFunction(tracer, (x: Uint8Array) => { advance(2); return Promise.resolve(new Uint8Array(32 + x.length * 0)) }, { name: 'subtle.digest', cat: 'crypto.hash', mode: 'leaf' })
    const failing = wrapFunction(tracer, () => Promise.reject(new Error('x')), { name: 'subtle.sign', cat: 'crypto.sign', mode: 'leaf' })
    const notCrypto = wrapFunction(tracer, () => Promise.resolve(5), { name: 'q', cat: 'sql.udf', mode: 'leaf' })
    const out = await tracer.als.run(root, () => digest(new Uint8Array(4)))
    expect(out).to.be.instanceOf(Uint8Array)
    expect((out as Uint8Array).length).to.equal(32)
    await tracer.als.run(root, () => failing()).then(() => expect.fail('resolved'), (e: Error) => expect(e.message).to.equal('x'))
    expect(await tracer.als.run(root, () => notCrypto())).to.equal(5)
    tracer.endSpan(root)
    tracer.flushUnscoped(true)
    const h = (lastH(lines) as NonNullable<ReturnType<typeof lastH>>)[2]
    const rootId = tracer.nameId('step', 'verb')
    expect(h[`${rootId}|crypto.hash|${tracer.nameId('subtle.digest', 'crypto.hash')}|a`]?.n).to.equal(1)
    expect(h[`${rootId}|crypto.sign|${tracer.nameId('subtle.sign', 'crypto.sign')}|a`]?.f).to.equal(1)
    expect(Object.keys(h).filter((k) => k.includes('sql.udf') && k.endsWith('|a'))).to.have.length(0)
  })

  it('calibration measures each wrapper cost as a non-negative integer and writes nothing to the real trace', () => {
    const { tracer, lines } = harness()
    const c = calibrateSync({ nowUs: () => Math.round(performance.now() * 1000), iterations: 500, rounds: 2 })
    for (const k of ['clockNs', 'bareNs', 'leafNs', 'sizedLeafNs', 'foldNs', 'emitNs', 'calUs']) {
      expect(c[k], k).to.be.a('number')
      expect(Number.isInteger(c[k]), k).to.equal(true)
      expect(c[k], k).to.be.at.least(0)
    }
    expect(c.calLines).to.be.above(0)
    expect(lines).to.have.length(0)
    tracer.calibration({ ...c, 'bad key': 1, inf: Infinity })
    const rec = lines[0] as [string, Record<string, number>]
    expect(rec[0]).to.equal('c')
    expect(rec[1]).to.not.have.property('bad key')
    expect(rec[1]).to.not.have.property('inf')
    expect(rec[1].leafNs).to.equal(c.leafNs)
  })

  it('counts context-carrying callbacks per step; calibrating the then cost never counts', async () => {
    const g = {
      Promise,
      setTimeout,
      setInterval,
      queueMicrotask
    } as unknown as Record<string, unknown>
    // a private global: the store patches g.Promise.prototype, which is the real one, so uninstall after
    const store = installPromiseContext(g)
    try {
      const lines: unknown[][] = []
      const tracer = new Tracer({ sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]) }, label: 't', nowUs: () => Math.round(performance.now() * 1000), store })
      store.onCarry = (ctx) => tracer.carry(ctx)
      const root = tracer.startRoot('verb', 't', tracer.nameId('step', 'verb'))
      await store.run(root, () => Promise.resolve(1).then((x) => x + 1).then((x) => x + 1))
      const t = await calibrateThen(store, () => Math.round(performance.now() * 1000), 200, 1)
      expect(t.thenNs).to.be.a('number')
      expect(t.thenNs).to.be.at.least(0)
      tracer.endSpan(root)
      tracer.flushUnscoped(true)
      const carried = (lastH(lines) as NonNullable<ReturnType<typeof lastH>>)[3]
      expect(carried[String(tracer.nameId('step', 'verb'))]).to.equal(2)
      expect(Object.keys(carried)).to.deep.equal([String(tracer.nameId('step', 'verb'))])
      expect(store.onCarry).to.not.equal(undefined)
    } finally {
      store.uninstall()
    }
  })
})

describe('profiler: device v2 additions', function () {
  this.timeout(10_000)
  let prof: DeviceProfiler | undefined
  const g = globalThis as unknown as Record<string, unknown>
  afterEach(() => {
    prof?.stop()
    delete g.__VT_PROFILER__
    ;(g[Symbol.for('vt.profiler.promiseContext') as unknown as string] as { uninstall?: () => void } | undefined)?.uninstall?.()
    prof = undefined
  })

  it('writes meta v2 and a calibration record, and samples open connections of started libp2p nodes', async () => {
    const lines: unknown[][] = []
    class Libp2p {
      status = 'stopped'
      conns: unknown[] = [{}, {}, {}]
      async start (): Promise<void> { this.status = 'started' }
      getConnections (): unknown[] { return this.conns }
    }
    prof = installDeviceProfiler({
      label: 'a08',
      role: 'authority',
      sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]), flush: () => {} },
      nowUs: () => Math.round(performance.now() * 1000),
      epochMs: () => Date.now(),
      sha256Hex: (t) => createHash('sha256').update(t, 'utf8').digest('hex'),
      modules: { 'libp2p-node': { Libp2p } }
    })
    const node = new Libp2p()
    await node.start()
    await new Promise((resolve) => setTimeout(resolve, 1250))
    const meta = lines.find((l) => l[0] === 'm') as [string, Record<string, unknown>]
    expect(meta[1].v).to.equal(2)
    const cal = lines.filter((l) => l[0] === 'c') as Array<[string, Record<string, number>]>
    expect(cal.some((c) => typeof c[1].leafNs === 'number')).to.equal(true)
    expect(cal.some((c) => typeof c[1].thenNs === 'number')).to.equal(true)
    const x = lines.filter((l) => l[0] === 'x') as Array<[string, number, Record<string, number>]>
    expect(x.length).to.be.above(0)
    expect((x[x.length - 1] as [string, number, Record<string, number>])[2].conn).to.equal(3)
  })

  it('calibrate: false writes no calibration record', () => {
    const lines: unknown[][] = []
    prof = installDeviceProfiler({
      label: 'a08',
      role: 'authority',
      sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]), flush: () => {} },
      nowUs: () => Math.round(performance.now() * 1000),
      epochMs: () => Date.now(),
      sha256Hex: (t) => createHash('sha256').update(t, 'utf8').digest('hex'),
      calibrate: false
    })
    expect(lines.filter((l) => l[0] === 'c')).to.have.length(0)
  })
})
