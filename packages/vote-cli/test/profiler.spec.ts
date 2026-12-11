import { expect } from 'chai'
import { applyRecord, breakdownOf, emptyTrace, frameCat, indexCpu, indexTrace, rootWindow, sweepRoot, UNATTRIBUTED, type ProcessTrace } from '../src/run/profiler/analyze.js'
import { joinKey, protocolShort } from '../src/run/profiler/catalog.js'
import { functionsWrapperSource, matchRule, nobleWrapperSource, scanExports } from '../src/run/profiler/module-hooks.js'
import { familyOf } from '../src/run/profiler/report.js'
import { Tracer } from '../src/run/profiler/tracer.js'
import { patchClass, wrapFunction, wrapObjectMethods } from '../src/run/profiler/wrap.js'

/** A tracer over a fake clock that writes into an array, and a parser back into a ProcessTrace. */
function harness (foldUs = 0): { tracer: Tracer, clock: { t: number }, trace: () => ProcessTrace } {
  const lines: string[] = []
  const clock = { t: 1000 }
  const tracer = new Tracer({ sink: { write: (l) => lines.push(l) }, label: 'test', foldUs, nowUs: () => clock.t })
  return {
    tracer,
    clock,
    trace: () => {
      const t = emptyTrace('mem')
      for (const l of lines) applyRecord(t, JSON.parse(l) as unknown[])
      return t
    }
  }
}

function analyse (t: ProcessTrace, rootId: number): { wall: number, us: Record<string, number>, n: Record<string, number> } {
  const idx = indexTrace(t)
  const root = t.roots.get(rootId)!
  const spans = idx.byRoot.get(rootId) ?? []
  const win = rootWindow(root, spans)
  const excl = sweepRoot(t, idx, root, spans, win)
  const b = breakdownOf(t, root, spans, excl, idx)
  return { wall: win.end - win.t0, ...b }
}

describe('profiler', () => {
  it('splits a step into categories that sum to its wall time, leaves moved out of their host span', () => {
    const { tracer, clock, trace } = harness()
    const sql = tracer.nameId('sql.exec', 'sql.exec')
    const engine = tracer.nameId('Engine.m', 'engine')
    const verbName = tracer.nameId('officer.x', 'verb')
    const root = tracer.startRoot('verb', 'officer', verbName)
    tracer.als.run(root, () => {
      clock.t += 100 // root's own: 100
      const e = tracer.startSpan(engine)
      tracer.als.run(e, () => {
        clock.t += 50 // engine own
        const s = tracer.startSpan(sql)
        tracer.als.run(s, () => {
          clock.t += 200
          tracer.leaf('crypto.verify', () => { clock.t += 30 }, null, [])
        })
        tracer.endSpan(s) // sql 230 incl, verify 30
        clock.t += 20
      })
      tracer.endSpan(e)
      clock.t += 10
    })
    tracer.endSpan(root)
    const r = analyse(trace(), root.id)
    expect(r.wall).to.equal(410)
    expect(r.us[UNATTRIBUTED]).to.equal(110)
    expect(r.us.engine).to.equal(70)
    expect(r.us['sql.exec']).to.equal(200)
    expect(r.us['crypto.verify']).to.equal(30)
    expect(Object.values(r.us).reduce((a, b) => a + b, 0)).to.equal(410)
    expect(r.n['crypto.verify']).to.equal(1)
  })

  it('shares an instant between concurrent children and gives a timer only time nothing else covers', () => {
    const { tracer, clock, trace } = harness()
    const a = tracer.nameId('A', 'read.remote')
    const b = tracer.nameId('B', 'rpc.pend')
    const tm = tracer.nameId('timer.wait', 'timer')
    const root = tracer.startRoot('verb', 'v1', tracer.nameId('voter.send', 'verb'))
    const sa = tracer.childAt(root, a, 1000)
    const sb = tracer.childAt(root, b, 1000)
    const st = tracer.childAt(root, tm, 1000)
    clock.t = 1100
    tracer.endSpan(sa) // A and B overlap 0-100, timer too
    clock.t = 1200
    tracer.endSpan(sb) // B alone (with timer) 100-200
    clock.t = 1500
    tracer.endSpan(st) // timer alone 200-500
    tracer.endSpan(root)
    const r = analyse(trace(), root.id)
    expect(r.us['read.remote']).to.equal(50)
    expect(r.us['rpc.pend']).to.equal(150)
    expect(r.us.timer).to.equal(300)
  })

  it('folds short spans into the parent and resolves orphans through aliases', () => {
    const { tracer, clock, trace } = harness(50)
    const outer = tracer.nameId('outer', 'engine')
    const inner = tracer.nameId('inner', 'sql.exec')
    const deep = tracer.nameId('deep', 'read.remote')
    const root = tracer.startRoot('verb', 'x', tracer.nameId('officer.y', 'verb'))
    let innerSpan!: ReturnType<Tracer['startSpan']>
    tracer.als.run(root, () => {
      const o = tracer.startSpan(outer)
      tracer.als.run(o, () => {
        innerSpan = tracer.startSpan(inner)
        clock.t += 10
      })
      tracer.endSpan(innerSpan) // 10 µs: folds into outer
      clock.t += 100
      tracer.endSpan(o)
    })
    tracer.endSpan(root)
    const t = trace()
    expect([...t.spans.values()].map((s) => s.name)).to.deep.equal([outer])
    expect(t.spans.get(2)!.agg).to.deep.equal({ 'sql.exec': [1, 10] })
    // a long child of a folded parent: alias written, depth resolves through it
    const h2 = harness(50)
    const r2 = h2.tracer.startRoot('verb', 'x', h2.tracer.nameId('officer.z', 'verb'))
    const p = h2.tracer.childAt(r2, h2.tracer.nameId('short', 'engine'), 1000)
    const c = h2.tracer.childAt(p, h2.tracer.nameId('long', 'read.remote'), 1000)
    h2.clock.t = 1010
    h2.tracer.endSpan(p) // short: folds... but its child is still open
    h2.clock.t = 1200
    h2.tracer.endSpan(c)
    h2.tracer.endSpan(r2)
    const t2 = h2.trace()
    expect(t2.aliases.get(p.id)).to.equal(r2.id)
    expect(analyse(t2, r2.id).us['read.remote']).to.equal(200)
    void deep
  })

  it('times only the busy part of an async iterator and keeps the original values', async () => {
    const { tracer, clock, trace } = harness()
    async function * gen (): AsyncGenerator<number> {
      clock.t += 40
      yield 1
      clock.t += 40
      yield 2
    }
    const root = tracer.startRoot('verb', 'x', tracer.nameId('officer.q', 'verb'))
    const out: number[] = []
    await tracer.als.run(root, async () => {
      const it = tracer.span(tracer.nameId('sql.eval', 'sql.exec'), () => gen(), null, [])
      for await (const v of it) {
        out.push(v)
        clock.t += 1000 // consumer time: not SQL
      }
    })
    tracer.endSpan(root)
    expect(out).to.deep.equal([1, 2])
    const r = analyse(trace(), root.id)
    expect(r.us['sql.exec']).to.equal(80)
  })

  it('wraps functions, classes and frozen objects without changing results, this or errors', async () => {
    const { tracer } = harness()
    const f = wrapFunction(tracer, function (this: { k: number }, x: number) { return this.k + x }, { name: 'f', cat: 'engine' })
    expect(f.call({ k: 2 }, 3)).to.equal(5)
    class C { v = 1; async m (): Promise<number> { return this.v } boom (): never { throw new TypeError('x') } }
    expect(patchClass(tracer, C, { prefix: 'C', cat: 'engine', methods: '*' })).to.equal(2)
    expect(await new C().m()).to.equal(1)
    expect(() => new C().boom()).to.throw(TypeError)
    const frozen = Object.freeze({ sign: (n: number) => n * 2, Point: { x: 1 } })
    const w = wrapObjectMethods(tracer, frozen, 'curve', { sign: 'crypto.sign' })
    expect(w.sign(4)).to.equal(8)
    expect(w.Point).to.equal(frozen.Point)
    const rejected = wrapFunction(tracer, async () => { throw new RangeError('r') }, { name: 'g', cat: 'engine' })
    let caught: unknown
    await rejected().catch((e: unknown) => { caught = e })
    expect(caught).to.be.instanceOf(RangeError)
  })

  it('generates wrapper modules: lazy function wrappers, class patch, noble overrides', () => {
    const src = 'export async function castVote(a) {}\nexport function* gen() {}\nexport const f = (x) => x\nexport const K = 3\nexport class Engine {}\n'
    const scan = scanExports(src)
    expect(scan.functions).to.deep.equal(['castVote', 'f'])
    expect(scan.classes).to.deep.equal(['Engine'])
    const w = functionsWrapperSource('file:///x/packages/workflows/dist/a.js', scan, 'workflow', 'a')
    expect(w).to.include('export * from "file:///x/packages/workflows/dist/a.js"')
    expect(w).to.include('export function castVote(...a)')
    expect(w).to.include('patchOwnClasses')
    expect(w).to.not.include('export function gen')
    const n = nobleWrapperSource('file:///n/node_modules/@noble/curves/secp256k1.js', 'curves/secp256k1', ['secp256k1'])
    expect(n).to.include('export const secp256k1 = __P.nobleObj(')
    expect(n).to.not.include('schnorr')
    expect(matchRule('file:///r/packages/vote-engine/dist/pool/pool-agent.js')?.id).to.equal('engine')
    expect(matchRule('file:///r/packages/vote-engine/dist/pool/pool-agent.js?vtprof=1')).to.equal(undefined)
    expect(matchRule('file:///r/node_modules/@noble/hashes/sha2.js')?.kind).to.equal('noble')
  })

  it('never lets an id or a protocol network name into the trace', () => {
    expect(joinKey('some-action-id')).to.match(/^[0-9a-f]{8}$/)
    expect(joinKey('')).to.equal(undefined)
    expect(protocolShort('/optimystic/abc123def/repo/1.0.0')).to.equal('optimystic/repo')
    expect(protocolShort('/ipfs/id/1.0.0')).to.equal('ipfs/id')
    const { tracer, trace } = harness()
    const root = tracer.startRoot('verb', 'x', tracer.nameId('officer.k', 'verb'))
    tracer.key(root, 'not-hex-key')
    tracer.key(root, 'deadbeef', 'peer/../x')
    tracer.endSpan(root)
    const keys = trace().keys.get(root.id)!
    expect(keys).to.deep.equal([{ key: 'deadbeef', peer8: '' }])
  })

  it('classifies CPU frames by package and aligns the profile clock on the anchor spin', () => {
    expect(frameCat('file:///a/node_modules/@noble/curves/abstract/weierstrass.js', 'mul')).to.equal('crypto')
    expect(frameCat('file:///a/node_modules/@quereus/quereus/dist/src/x.js', 'f')).to.equal('sql')
    expect(frameCat('', '(garbage collector)')).to.equal('gc')
    const cpu = indexCpu({
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '' }, children: [2, 3] },
        { id: 2, callFrame: { functionName: '__vtprof_anchor_spin', url: 'file:///p/preload.js' } },
        { id: 3, callFrame: { functionName: 'verify', url: 'file:///n/node_modules/@noble/curves/x.js' } }
      ],
      startTime: 0,
      endTime: 100,
      samples: [2, 2, 2, 3],
      timeDeltas: [10, 10, 10, 10]
    }, { t0: 5010, t1: 5030 })
    expect(cpu.anchorFound).to.equal(true)
    expect(cpu.offset).to.equal(5000)
    expect([...cpu.crypto]).to.deep.equal([0, 0, 0, 1])
    expect(familyOf('crypto.verify')).to.equal('verify')
    expect(familyOf('storage.flush')).to.equal('flush')
    // a package nested under vote-cli's own node_modules is that package, not vote-cli
    expect(frameCat('file:///r/packages/vote-cli/node_modules/@libp2p/utils/dist/src/a.js', 'f')).to.equal('net')
    expect(frameCat('file:///r/packages/vote-cli/dist/daemon/main.js', 'f')).to.equal('cli')
    expect(frameCat('file:///r/packages/vote-cli/dist/run/profiler/tracer.js', 'f')).to.equal('profiler')
  })

  it('keeps leaf and folded time that lands after its span ended', () => {
    const { tracer, clock, trace } = harness(50)
    const root = tracer.startRoot('verb', 'x', tracer.nameId('officer.y', 'verb'))
    const mid = tracer.childAt(root, tracer.nameId('mid', 'engine'), 1000)
    clock.t = 1200
    tracer.endSpan(mid) // written: a later leaf in its context must climb to the open root
    tracer.als.run(mid, () => tracer.leaf('crypto.verify', () => { clock.t += 30 }, null, []))
    const late = tracer.childAt(mid, tracer.nameId('late', 'sql.exec'), clock.t)
    clock.t += 10
    tracer.endSpan(late) // folds: its ended parent's record is written, so the root takes it
    clock.t += 10
    tracer.endSpan(root)
    // the root is written too: now the time goes to the no-open-span bucket
    tracer.als.run(mid, () => tracer.leaf('crypto.hash', () => { clock.t += 7 }, null, []))
    tracer.flushUnscoped()
    const t = trace()
    expect(t.roots.get(root.id)!.agg).to.deep.equal({ 'crypto.verify': [1, 30], 'sql.exec': [1, 10] })
    expect(t.unscoped).to.deep.equal({ 'crypto.hash': [1, 7] })
  })

  it('gives a detached call no time after its parent returned', () => {
    const { tracer, clock, trace } = harness()
    const root = tracer.startRoot('verb', 'o', tracer.nameId('officer.create-election', 'verb'))
    const apply = tracer.childAt(root, tracer.nameId('ClusterMember.apply', 'cluster.member'), 1000)
    const wait = tracer.childAt(apply, tracer.nameId('KvRawStorage.whenDurable', 'storage.flush'), 1050)
    clock.t = 1100
    tracer.endSpan(apply) // returns without awaiting the durability wait
    const next = tracer.childAt(root, tracer.nameId('sql.eval', 'sql.exec'), 1100)
    clock.t = 1600
    tracer.endSpan(next)
    clock.t = 1900
    tracer.endSpan(wait) // the wait outlives its caller by 800 µs
    clock.t = 2000
    tracer.endSpan(root)
    const r = analyse(trace(), root.id)
    expect(r.us['storage.flush']).to.equal(50)
    expect(r.us['sql.exec']).to.equal(500)
    expect(r.us['cluster.member']).to.equal(50)
    expect(r.us[UNATTRIBUTED]).to.equal(400)
  })

  it('counts the vote pool long-poll and its sleeps as pool waiting, never halving concurrent work', () => {
    const { tracer, clock, trace } = harness()
    const root = tracer.startRoot('verb', 'v1', tracer.nameId('voter.send', 'verb'))
    const run = tracer.childAt(root, tracer.nameId('PoolAgent.run', 'pool'), 1000)
    const poll = tracer.childAt(run, tracer.nameId('PoolAgent.pollLoop', 'pool'), 1000)
    const tick = tracer.childAt(run, tracer.nameId('PoolAgent.tick', 'pool'), 1000)
    clock.t = 1100
    tracer.endSpan(tick) // tick works 0-100 alongside the long-poll: all of it is work
    const nap = tracer.childAt(run, tracer.nameId('timer.wait', 'timer'), 1100)
    clock.t = 1300
    tracer.endSpan(nap)
    clock.t = 1400
    tracer.endSpan(poll)
    tracer.endSpan(run)
    tracer.endSpan(root)
    const r = analyse(trace(), root.id)
    expect(r.us.pool).to.equal(100)
    expect(r.us['pool.wait']).to.equal(300)
    expect(familyOf('pool.wait')).to.equal('poolwait')
  })
})
