// The on-device profiler installer, under Node with Babel-shaped async functions (see
// promise-context.spec.ts for why). Fake library and engine classes stand in for the bundle's.
import { expect } from 'chai'
import { createHash } from 'node:crypto'

import { installDeviceProfiler, type DeviceProfiler } from '../../src/profiler/index.js'

/* eslint-disable */
function step (gen: any, resolve: any, reject: any, _next: any, _throw: any, key: any, arg: any) {
  try {
    var info = gen[key](arg)
    var value = info.value
  } catch (error) {
    reject(error)
    return
  }
  if (info.done) resolve(value)
  else Promise.resolve(value).then(_next, _throw)
}
function babelAsync (fn: (...a: any[]) => Generator<unknown, any, any>): (...a: any[]) => Promise<any> {
  return function (this: unknown) {
    var self = this, args = arguments
    return new Promise(function (resolve, reject) {
      var gen = (fn as any).apply(self, args)
      function _next (value: unknown) { step(gen, resolve, reject, _next, _throw, 'next', value) }
      function _throw (err: unknown) { step(gen, resolve, reject, _next, _throw, 'throw', err) }
      _next(undefined)
    })
  } as any
}
/* eslint-enable */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('profiler: on-device installer', function () {
  this.timeout(10_000)
  let prof: DeviceProfiler | undefined
  const g = globalThis as unknown as Record<string, unknown>

  afterEach(() => {
    prof?.stop()
    delete g.__VT_PROFILER__
    ;(g[Symbol.for('vt.profiler.promiseContext') as unknown as string] as { uninstall?: () => void } | undefined)?.uninstall?.()
    prof = undefined
  })

  it('records a step root with library spans, crypto leaves split encrypt/decrypt, and runtime samples', async () => {
    const lines: unknown[][] = []
    let flushes = 0
    class RepoClient {
      pend = babelAsync(function * (this: unknown) { yield sleep(5); return 'ok' })
    }
    // prototype methods (what patchClass wraps)
    ;(RepoClient.prototype as any).get = babelAsync(function * () { yield sleep(5); return 'block' })
    class NetworksEngine {}
    ;(NetworksEngine.prototype as any).joinFromStrand = babelAsync(function * (this: any) {
      const repo = new RepoClient()
      yield (repo as any).get({ blockIds: ['b1'] })
      yield sleep(30)
      const cipher = this.cipher(new Uint8Array(32), new Uint8Array(12))
      cipher.encrypt(new Uint8Array(8))
      cipher.decrypt(new Uint8Array(8))
      return 'joined'
    })
    const libCipher = (_k: Uint8Array, _n: Uint8Array) => ({ encrypt: (x: Uint8Array) => x, decrypt: (x: Uint8Array) => x })
    prof = installDeviceProfiler({
      label: 'redmi',
      role: 'voter',
      sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]), flush: () => { flushes++ } },
      nowUs: () => Math.round(performance.now() * 1000),
      epochMs: () => Date.now(),
      sha256Hex: (t) => createHash('sha256').update(t, 'utf8').digest('hex'),
      modules: { 'db-p2p': { RepoClient } },
      steps: [{ module: 'engine', cls: 'NetworksEngine', method: 'joinFromStrand', step: 'join network' }],
      device: { model: 'Redmi 8', build: 'debug', bad$key: 'x', os: 'Android 10; <script>' },
      runtimeStats: () => ({ js_gcTime: 0.25, js_numGCs: 3, js_heapSize: 1e8 })
    })
    // the engine module loads after the profiler: the transformer's appended call hands it over
    prof.patchModule('engine', { NetworksEngine })
    prof.patchModule('engine', { NetworksEngine })
    const engine = new NetworksEngine() as any
    engine.cipher = prof.wrapCipher(libCipher, 'chacha20poly1305')
    expect(await engine.joinFromStrand()).to.equal('joined')
    await sleep(1150)
    prof.stop()

    const meta = lines.find((l) => l[0] === 'm' && (l[1] as any).label === 'redmi')?.[1] as any
    expect(meta.device).to.deep.equal({ model: 'Redmi 8', build: 'debug', os: 'Android 10_ _script_' })
    const names = new Map(lines.filter((l) => l[0] === 'n').map((l) => [l[1], [l[2], l[3]]]))
    const roots = lines.filter((l) => l[0] === 'r')
    expect(roots.map((r) => names.get(r[4])?.[0])).to.include('voter.join network')
    const rootId = roots.find((r) => names.get(r[4])?.[0] === 'voter.join network')?.[1]
    const spans = lines.filter((l) => l[0] === 's' && l[3] === rootId)
    expect(spans.map((s) => names.get(s[4])?.[0])).to.include.members(['RepoClient.get', 'timer.wait'])
    // the remote read carries a join key, never the block id
    const keyLine = lines.find((l) => l[0] === 'k')
    expect(keyLine?.[2]).to.match(/^[0-9a-f]{8}$/)
    expect(JSON.stringify(lines)).to.not.include('b1"')
    // crypto leaves are folded into the root with encrypt and decrypt apart
    const rootAgg = roots.find((r) => r[1] === rootId)?.[7] as Record<string, [number, number]>
    expect(rootAgg['crypto.encrypt']?.[0]).to.equal(1)
    expect(rootAgg['crypto.decrypt']?.[0]).to.equal(1)
    // a runtime sample landed
    const x = lines.find((l) => l[0] === 'x')
    expect(x).to.not.equal(undefined)
    expect((x?.[2] as any).heap).to.equal(1e8)
    expect(flushes).to.be.greaterThan(0)
    const end = lines.find((l) => l[0] === 'm' && (l[1] as any).end !== undefined)?.[1] as any
    expect(end.end.steps).to.equal(1)
  })

  it('a step called inside an open step is its span; one called from boot context is its own root', async () => {
    const lines: unknown[][] = []
    class PoolAgent {}
    ;(PoolAgent.prototype as any).run = babelAsync(function * () { yield sleep(2); return 1 })
    g[Symbol.for('x') as unknown as string] = undefined
    ;(g as any).__VT_PROFILER_PENDING__ = [['engine', { PoolAgent }]]
    prof = installDeviceProfiler({
      label: 'a08', role: 'voter', sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]), flush: () => {} },
      nowUs: () => Math.round(performance.now() * 1000), epochMs: () => Date.now(), sha256Hex: () => 'abcdef01',
      steps: [{ module: 'engine', cls: 'PoolAgent', method: 'run', step: 'vote pool' }]
    })
    expect((g as any).__VT_PROFILER_PENDING__).to.equal(undefined)
    await prof.step('send vote', () => (new PoolAgent() as any).run())
    await (new PoolAgent() as any).run()
    const names = new Map(lines.filter((l) => l[0] === 'n').map((l) => [l[1], l[2]]))
    const roots = lines.filter((l) => l[0] === 'r').map((r) => names.get(r[4]))
    expect(roots).to.deep.equal(['voter.send vote', 'voter.vote pool'])
    const spans = lines.filter((l) => l[0] === 's').map((x) => names.get(x[4]))
    expect(spans).to.include('voter.vote pool')
  })

  it('a missing step target is counted, not thrown, and installing twice returns the first profiler', () => {
    prof = installDeviceProfiler({
      label: 'BAD LABEL',
      role: 'voter',
      sink: { write: () => {}, flush: () => {} },
      nowUs: () => 0,
      epochMs: () => 0,
      sha256Hex: () => '00000000',
      steps: [{ module: 'engine', cls: 'X', method: 'y', step: 'gone' }]
    })
    prof.patchModule('engine', {})
    expect(prof.label).to.equal('device')
    expect(prof.summary().stepsMissing).to.equal(1)
    const again = installDeviceProfiler({ label: 'x', role: 'voter', sink: { write: () => {}, flush: () => {} }, nowUs: () => 0, epochMs: () => 0, sha256Hex: () => '' })
    expect(again).to.equal(prof)
  })
})
