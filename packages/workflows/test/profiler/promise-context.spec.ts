// The Hermes async-context store, under Node. Native `await` bypasses Promise.prototype.then, so the
// async functions here are driven the way Metro's Babel preset compiles them for Hermes: generators
// under Babel's own asyncToGenerator helper (copied verbatim below from @babel/helpers), whose every
// resume is `Promise.resolve(value).then(_next, _throw)`.
import { expect } from 'chai'

import { Tracer, installPromiseContext, type PromiseContextStore } from '../../src/profiler/index.js'

/* eslint-disable */
function asyncGeneratorStep (gen: any, resolve: any, reject: any, _next: any, _throw: any, key: any, arg: any) {
  try {
    var info = gen[key](arg)
    var value = info.value
  } catch (error) {
    reject(error)
    return
  }
  if (info.done) {
    resolve(value)
  } else {
    Promise.resolve(value).then(_next, _throw)
  }
}
function babelAsync<A extends unknown[], R> (fn: (...a: A) => Generator<unknown, R, any>): (...a: A) => Promise<R> {
  return function (this: unknown) {
    var self = this,
      args = arguments
    return new Promise(function (resolve, reject) {
      var gen = (fn as any).apply(self, args)
      function _next (value: unknown) {
        asyncGeneratorStep(gen, resolve, reject, _next, _throw, 'next', value)
      }
      function _throw (err: unknown) {
        asyncGeneratorStep(gen, resolve, reject, _next, _throw, 'throw', err)
      }
      _next(undefined)
    })
  } as any
}
/* eslint-enable */

function sinkLines (): { lines: unknown[][], write (l: string): void } {
  const lines: unknown[][] = []
  return { lines, write: (l) => lines.push(JSON.parse(l) as unknown[]) }
}

describe('profiler: Promise-chain context store (Hermes)', () => {
  let store: PromiseContextStore
  const g = globalThis as unknown as Record<string, unknown>

  beforeEach(() => {
    store = installPromiseContext(g)
  })
  afterEach(() => {
    store.uninstall()
  })

  it('carries the span across Babel-compiled awaits, timers and microtasks, and restores after', async () => {
    const clock = { t: 1000 }
    const sink = sinkLines()
    const tracer = new Tracer({ sink, label: 'redmi', nowUs: () => clock.t, store, foldUs: 0 })
    const seen: Array<string | undefined> = []
    const nameOf = (): string | undefined => {
      const s = store.getStore()
      return s === undefined ? undefined : String(s.nameId)
    }
    const inner = babelAsync(function * () {
      seen.push(nameOf())
      yield new Promise((resolve) => setTimeout(resolve, 1))
      seen.push(nameOf())
      yield new Promise<void>((resolve) => queueMicrotask(resolve))
      seen.push(nameOf())
      return 7
    })
    const rootName = tracer.nameId('voter.join', 'verb')
    const childName = tracer.nameId('Child.work', 'engine')
    const out = await tracer.root('verb', 'redmi', rootName, babelAsync(function * () {
      seen.push(nameOf())
      const v = (yield tracer.span(childName, inner, null, [])) as number
      seen.push(nameOf())
      return v + 1
    }), null, [])
    expect(out).to.equal(8)
    expect(seen).to.deep.equal([String(rootName), String(childName), String(childName), String(childName), String(rootName)])
    expect(store.getStore()).to.equal(undefined)
    const spans = sink.lines.filter((l) => l[0] === 's')
    expect(spans).to.have.length(1)
    expect(spans[0]?.[4]).to.equal(childName)
    expect(sink.lines.filter((l) => l[0] === 'r')).to.have.length(1)
    expect(store.stats.thens).to.be.greaterThan(0)
    expect(store.stats.timers).to.be.greaterThan(0)
  })

  it('never leaks a span into work scheduled outside it, and two concurrent roots keep their own', async () => {
    const sink = sinkLines()
    let t = 0
    const tracer = new Tracer({ sink, label: 'p', nowUs: () => ++t, store, foldUs: 0 })
    const a = tracer.nameId('a', 'verb')
    const b = tracer.nameId('b', 'verb')
    const trail: Array<[string, number | undefined]> = []
    const step = (tag: string) => babelAsync(function * () {
      for (let i = 0; i < 3; i++) {
        trail.push([tag, store.getStore()?.nameId])
        yield new Promise((resolve) => setTimeout(resolve, 0))
      }
    })
    const outside: Array<number | undefined> = []
    setTimeout(() => outside.push(store.getStore()?.nameId), 0)
    await Promise.all([
      tracer.root('verb', 'p', a, step('a'), null, []),
      tracer.root('verb', 'p', b, step('b'), null, [])
    ])
    expect(outside).to.deep.equal([undefined])
    for (const [tag, id] of trail) expect(id).to.equal(tag === 'a' ? a : b)
  })

  it('changes no result, rejection or receiver, and uninstall restores the originals', async () => {
    const patched = Promise.prototype.then
    store.uninstall()
    const original = Promise.prototype.then
    expect(original).to.not.equal(patched)
    expect(original.toString()).to.include('[native code]')
    store = installPromiseContext(g)
    expect(Promise.prototype.then).to.not.equal(original)
    expect(installPromiseContext(g)).to.equal(store)
    const tracer = new Tracer({ sink: sinkLines(), label: 'p', nowUs: () => 0, store })
    const r = tracer.nameId('r', 'verb')
    const err = new Error('boom')
    let caught: unknown
    await tracer.root('verb', 'p', r, () => Promise.reject(err).then(() => 1), null, []).catch((e: unknown) => { caught = e })
    expect(caught).to.equal(err)
    const obj = { k: 3, f (this: { k: number }) { return Promise.resolve(this.k) } }
    expect(await tracer.root('verb', 'p', r, obj.f, obj, [])).to.equal(3)
  })
})
