// The cross-device analysis side of the profiler over synthetic traces with known answers:
//   P9   request/handler matching across clock domains (a phone whose wall clock is 250 ms ahead),
//        the clock correction, the peer-suffix owner, waiting vs processing vs transit, the critical path
//   P10  statistics (n = 1 has no spread), histogram quantiles, the bench layout over two runs
//   P11  the derived trace id, span ids, parents and links of the OTLP export
//   P14  the eight-class verdicts with the measurements behind them
// plus the v2 record format being read (never counted as malformed) and the device report saying
// "not recorded" instead of a fake 0.
import { expect } from 'chai'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { applyRecord, emptyTrace } from '../src/run/profiler/analyze.js'
import { compareRuns, readCommandRun } from '../src/run/profiler/baseline.js'
import { runBench } from '../src/run/profiler/bench.js'
import { catTimesOf, classify, type ClassifyInput } from '../src/run/profiler/classify.js'
import { criticalPath } from '../src/run/profiler/critical-path.js'
import { matchRun, maxConsensus, peerWaitOf } from '../src/run/profiler/cross-device.js'
import { buildDeviceReport } from '../src/run/profiler/device-report.js'
import { runTraceId, spanIdOf, writeOtlp } from '../src/run/profiler/otel.js'
import { loadRun } from '../src/run/profiler/run-model.js'
import { summarizeRun } from '../src/run/profiler/run-summary.js'
import { histStats, stats } from '../src/run/profiler/stats.js'

const E = Date.UTC(2026, 11, 14, 7, 0, 0)
const SKEW_MS = 250
const line = (r: unknown[]): string => JSON.stringify(r)

interface Opts { reqMs?: number, srvMs?: number }

/**
 * A host keyholder (clock = truth) and a phone whose wall clock reads 250 ms ahead. The keyholder's
 * `key release` (4 s .. 14 s) makes five keyed remote reads to the phone (peer suffix PEERdev1); the
 * phone answers each one in 200 ms, at HANDLER_AT_MS into it. A host voter answers request 1 too (a decoy holder
 * of the same block, longer handler). The phone's `vote pool` (1 .. 3 s) and `open network`
 * (3.5 .. 3.6 s) come before; the keyholder's `certify` (15 .. 16 s) after.
 */
/** Where each handler starts inside its request (true time): the spread is what pins the clock. */
const HANDLER_AT_MS = [50, 750, 300, 100, 790]

function writeRun (dir: string, o: Opts = {}): void {
  const reqMs = o.reqMs ?? 1000
  const srvMs = o.srvMs ?? 200
  const hostUs = (T: number): number => 1_000_000 + T * 1000
  const devUs = (T: number): number => 5_000_000 + T * 1000
  const kh: string[] = [
    line(['m', { v: 2, label: 'kh', pid: 11, role: 'keyholder', startUs: hostUs(0), epochMs: E, foldUs: 50 }]),
    line(['n', 1, 'keyholder.key release', 'verb']),
    line(['n', 2, 'RepoClient.get', 'read.remote']),
    line(['n', 3, 'KeysEngine.combine', 'engine']),
    line(['n', 4, 'keyholder.certify', 'verb']),
    line(['c', { leafNs: 500, foldNs: 600, emitNs: 700, clockNs: 30 }]),
    line(['r', 1, 'verb', 'kh', 1, hostUs(4000), hostUs(14000), 0])
  ]
  for (let i = 0; i < 5; i++) {
    const t = 4100 + i * 1200
    kh.push(line(['s', 10 + i, 1, 1, 2, hostUs(t), reqMs * 1000, 0]), line(['k', 10 + i, `0000000${i + 1}`, 'PEERdev1']))
  }
  kh.push(line(['s', 20, 1, 1, 3, hostUs(10200), 3_000_000, { 'crypto.sign': [4, 400_000] }]))
  kh.push(line(['r', 2, 'verb', 'kh', 4, hostUs(15000), hostUs(16000), 0]))
  kh.push(line(['m', { end: { us: hostUs(17000), stats: {}, patchedMethods: 321 } }]))
  writeFileSync(join(dir, 'kh-11.trace.jsonl'), kh.join('\n') + '\n')

  const v1: string[] = [
    line(['m', { v: 2, label: 'v1', pid: 12, role: 'voter', startUs: hostUs(0), epochMs: E, foldUs: 50 }]),
    line(['n', 1, 'inbound:optimystic/repo', 'inbound']),
    line(['n', 2, 'CoordinatorRepo.get', 'repo.get']),
    line(['r', 1, 'inbound', 'v1', 1, hostUs(4150), hostUs(4900), 0]),
    line(['s', 2, 1, 1, 2, hostUs(4200), 500_000, 0]),
    line(['k', 2, '00000001', ''])
  ]
  writeFileSync(join(dir, 'v1-12.trace.jsonl'), v1.join('\n') + '\n')

  const ph: string[] = [
    line(['m', { v: 2, label: 'phone', pid: 0, role: 'voter', startUs: devUs(0), epochMs: E + SKEW_MS, foldUs: 50, platform: 'hermes', device: { model: 'Test 1', os: 'Android 10', build: 'release', engine: 'hermes' } }]),
    line(['m', { sink: { writes: 3, chars: 1000, writeUs: 5000, droppedChars: 0 } }]),
    line(['n', 1, 'inbound:optimystic/repo', 'inbound']),
    line(['n', 2, 'CoordinatorRepo.get', 'repo.get']),
    line(['n', 3, 'voter.vote pool', 'verb']),
    line(['n', 4, 'PoolAgent.pollLoop', 'pool']),
    line(['n', 5, 'voter.open network', 'verb']),
    line(['n', 6, 'noise.chaCha20Poly1305Encrypt', 'crypto.encrypt']),
    line(['c', { leafNs: 2000, foldNs: 2500, emitNs: 2600, clockNs: 200 }]),
    line(['c', { thenNs: 400 }]),
    line(['r', 1, 'verb', 'phone', 3, devUs(1000), devUs(3000), 0]),
    line(['s', 2, 1, 1, 4, devUs(1050), 1_900_000, 0]),
    line(['r', 3, 'verb', 'phone', 5, devUs(3500), devUs(3600), { 'crypto.encrypt': [3, 60_000] }])
  ]
  for (let i = 0; i < 5; i++) {
    const t = 4100 + i * 1200 + (HANDLER_AT_MS[i] as number) * reqMs / 1000
    ph.push(line(['r', 100 + i, 'inbound', 'phone', 1, devUs(t - 10), devUs(t + srvMs + 10), 0]), line(['s', 200 + i, 100 + i, 100 + i, 2, devUs(t), srvMs * 1000, 0, 1]), line(['k', 200 + i, `0000000${i + 1}`, '']))
  }
  ph.push(line(['x', devUs(3000), { p: 2_000_000, stall: 1_500_000, lag: 900_000, gc: 100_000, gcn: 2, heap: 50e6, conn: 4 }]))
  ph.push(line(['h', devUs(3600), { '5|crypto.encrypt|6': { n: 3, lo: 10_000, hi: 30_000, b: { 53: 1, 57: 1, 59: 1 }, bi: 300, bo: 348 } }, { 3: 12 }]))
  writeFileSync(join(dir, 'voter-phone-1.trace.jsonl'), ph.join('\n') + '\n')
  writeFileSync(join(dir, 'phone.threads.jsonl'), JSON.stringify({ t: E + 1000, threads: {}, rssKb: 1 }) + '\n')
}

/**
 * The phone's app restarted two minutes in: a second trace with the same label (its own clock anchor, a
 * `cast vote` of 2 s, an end record), and the operator re-ran the thread sampler as phone-2 and phone-3
 * after it stopped with the first process.
 */
function writeRestart (dir: string): void {
  const e2 = E + SKEW_MS + 120_000
  const ph2: string[] = [
    line(['m', { v: 2, label: 'phone', pid: 0, role: 'voter', startUs: 9_000_000, epochMs: e2, foldUs: 50, platform: 'hermes', device: { model: 'Test 1', os: 'Android 10', build: 'release', engine: 'hermes' } }]),
    line(['m', { sink: { writes: 1, chars: 200, writeUs: 1000, droppedChars: 0 } }]),
    line(['n', 1, 'voter.cast vote', 'verb']),
    line(['c', { leafNs: 2000, foldNs: 2500, emitNs: 2600, clockNs: 200 }]),
    line(['r', 1, 'verb', 'phone', 1, 9_500_000, 11_500_000, 0]),
    line(['x', 10_500_000, { p: 1_000_000, stall: 0, lag: 0, gc: 0, gcn: 0, heap: 40e6, conn: 6 }]),
    line(['m', { end: { us: 12_000_000, stats: {}, patchedMethods: 99 } }])
  ]
  writeFileSync(join(dir, 'voter-phone-2.trace.jsonl'), ph2.join('\n') + '\n')
  writeFileSync(join(dir, 'phone-2.threads.jsonl'), JSON.stringify({ t: e2 + 1000, threads: { mqt_v_js: 80 } }) + '\n')
  writeFileSync(join(dir, 'phone-3.threads.jsonl'), JSON.stringify({ t: e2 + 2000, threads: { mqt_v_js: 60 } }) + '\n')
}

describe('profiler: cross-device analysis', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'vt-analysis-')) })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  const runDir = (name: string, o?: Opts): string => {
    const d = join(root, name, 'ev', 'profile')
    mkdirSync(d, { recursive: true })
    writeRun(d, o)
    return join(root, name)
  }

  it('reads the v2 records (threw flags, histograms, calibration, sink) without counting them malformed', () => {
    const t = emptyTrace('x')
    expect(applyRecord(t, ['s', 1, 0, 0, 1, 10, 5, 0, 1])).to.equal(true)
    expect(applyRecord(t, ['r', 2, 'verb', 'l', 1, 0, null, 0, 1])).to.equal(true)
    expect(applyRecord(t, ['h', 9, { '0|crypto.hash|3': { n: 1, lo: 2, hi: 2, b: { 4: 1 } } }, { 1: 5 }])).to.equal(true)
    expect(applyRecord(t, ['c', { leafNs: 10 }])).to.equal(true)
    expect(applyRecord(t, ['c', { thenNs: 3 }])).to.equal(true)
    expect(applyRecord(t, ['m', { sink: { writeUs: 7, chars: 9 } }])).to.equal(true)
    expect(t.spans.get(1)?.threw).to.equal(true)
    expect(t.roots.get(2)?.threw).to.equal(true)
    expect(t.hists?.carried).to.deep.equal({ 1: 5 })
    expect(t.calibration).to.deep.equal({ leafNs: 10, thenNs: 3 })
    expect(t.sink).to.deep.equal({ writeUs: 7, chars: 9 })
  })

  it('finds the point inside the most intervals', () => {
    const m = maxConsensus([[0, 10], [5, 12], [6, 8], [100, 101]])
    expect(m?.cover).to.equal(3)
    expect(m?.lo).to.equal(6)
    expect(m?.hi).to.equal(8)
    expect(maxConsensus([])).to.equal(undefined)
  })

  it('estimates the phone clock correction and pairs each request with its handler', async () => {
    const model = await loadRun(join(runDir('r1'), 'ev', 'profile'))
    expect(model.badLines).to.equal(0)
    const x = matchRun(model)
    expect(x.reference).to.equal('host')
    const off = x.offsets.phone!
    expect(off.status).to.equal('estimated')
    // the phone reads 250 ms ahead: its correction is about -250 ms, inside the reported interval
    expect(off.offsetMs as number).to.be.closeTo(-SKEW_MS, 60)
    expect(off.loMs as number).to.be.at.most(-SKEW_MS + 1)
    expect(off.hiMs as number).to.be.at.least(-SKEW_MS - 1)
    // the peer suffix belongs to the phone, so request 1 goes to the phone, not the decoy host voter
    expect(x.peerOwners.PEERdev1?.label).to.equal('phone')
    expect(x.matches).to.have.length(5)
    for (const m of x.matches) {
      expect(model.procs[m.s.p]?.trace.label).to.equal('phone')
      expect(m.waitUs).to.equal(1_000_000)
      expect(m.peerUs).to.equal(200_000)
      expect(m.transitUs).to.equal(800_000)
      expect(m.sameDomain).to.equal(false)
    }
    const kh = model.procs.find((p) => p.trace.label === 'kh')!
    const w = peerWaitOf(x, model.procs, kh.i, 1)
    expect(w).to.include({ calls: 5, matched: 5, waitUs: 5_000_000, peerUs: 1_000_000, transitUs: 4_000_000, detached: 0 })
    expect(w.byServer.phone?.n).to.equal(5)
  })

  it('walks the critical path back through the lifecycle dependencies across devices', async () => {
    const model = await loadRun(join(runDir('r1'), 'ev', 'profile'))
    const cp = criticalPath(model, matchRun(model))
    expect(cp.terminal?.step).to.equal('certify')
    expect(cp.entries.map((e) => `${e.node.label}:${e.node.step}:${e.rule}`)).to.deep.equal([
      // the open network ended later than the pool, but a key release waits for the votes
      'phone:vote pool:dependency',
      'kh:key release:dependency',
      'kh:certify:terminal'
    ])
    // gaps on the corrected clock: pool ends at 3 s, release starts at 4 s, ends 14 s, certify at 15 s
    expect(cp.entries[1]!.gapBeforeMs).to.be.closeTo(1000, 60)
    expect(cp.entries[2]!.gapBeforeMs).to.be.closeTo(1000, 1)
    expect(cp.entries[1]!.peer?.byServer.phone?.peerUs).to.equal(1_000_000)
    expect(cp.stepMs).to.be.closeTo(2000 + 10000 + 1000, 1)
  })

  it('classifies steps into the eight classes with the measurements behind them', async () => {
    const model = await loadRun(join(runDir('r1'), 'ev', 'profile'))
    const x = matchRun(model)
    const kh = model.procs.find((p) => p.trace.label === 'kh')!
    const times = catTimesOf(kh, 1)
    // 5 remote reads of 1 s, a 3 s engine span holding 0.4 s of signing, the rest uncovered
    expect(times.us['read.remote']).to.equal(5_000_000)
    expect(times.us['crypto.sign']).to.equal(400_000)
    expect(times.us.engine).to.equal(2_600_000)
    const c = classify({ wallUs: 10_000_000, times, peer: peerWaitOf(x, model.procs, kh.i, 1) })
    expect(c.classUs.peer).to.equal(1_000_000)
    expect(c.classUs.network).to.equal(4_000_000)
    expect(c.classUs.cpu).to.equal(3_000_000)
    expect(c.classUs.memory).to.equal(null)
    expect(c.classUs.runtime).to.equal(null)
    expect(c.unclassifiedUs).to.equal(2_000_000)
    expect(c.verdict).to.equal('network')
    expect(c.unavailable.join(' ')).to.match(/host peer/)
    expect(c.evidence.join(' ')).to.match(/5 of 5 keyed requests/)

    // the phone's vote pool: a long-poll (peer-bound) on a phone stalled 75% of the time: runtime-bound
    const ph = model.procs.find((p) => p.trace.label === 'phone')!
    const win = ph.windows.get(1)!
    const pool = classify({ wallUs: win.end - win.t0, times: catTimesOf(ph, 1), runtime: { stallUs: 1_500_000, maxLagUs: 900_000, gcUs: 100_000, gcN: 2, heapStartBytes: 50e6, heapEndBytes: 50e6, heapMaxBytes: 50e6, samples: 1, hasGc: true, hasStall: true } })
    expect(pool.classUs.peer).to.equal(1_900_000)
    expect(pool.verdict).to.equal('runtime')
  })

  it('applies each class rule: storage, locks, setup repeated per use, GC, unclassified', () => {
    const base = (us: Record<string, number>, n: Record<string, number> = {}, extra: Partial<ClassifyInput> = {}): ReturnType<typeof classify> => classify({ wallUs: 1_000_000, times: { us, n }, ...extra })
    expect(base({ 'kv.get': 600_000, 'sql.exec': 400_000 }).verdict).to.equal('storage')
    expect(base({ 'sync.lock': 700_000, engine: 300_000 }).verdict).to.equal('synchronization')
    expect(base({ 'timer@cadre.strand': 600_000, 'timer@engine': 400_000 }).classUs.network).to.equal(600_000)
    expect(base({ unattributed: 800_000, engine: 200_000 }).verdict).to.equal('unclassified')
    const setup = base({ 'crypto.keygen': 600_000, 'crypto.encrypt': 400_000 }, { 'crypto.keygen': 40, 'crypto.encrypt': 40 })
    expect(setup.verdict).to.equal('initialization')
    expect(setup.evidence.join(' ')).to.match(/40 crypto.keygen calls for 40 uses/)
    // below the per-use rate the same keygen time is plain CPU
    expect(base({ 'crypto.keygen': 600_000, 'crypto.encrypt': 400_000 }, { 'crypto.keygen': 10, 'crypto.encrypt': 400 }).verdict).to.equal('cpu')
    const gc = base({ engine: 300_000, 'net.rpc': 200_000 }, {}, { runtime: { stallUs: 0, maxLagUs: 0, gcUs: 200_000, gcN: 9, heapStartBytes: 1e6, heapEndBytes: 9e6, heapMaxBytes: 9e6, samples: 1, hasGc: true, hasStall: true } })
    expect(gc.verdict).to.equal('memory')
  })

  it('statistics: exact order statistics, no spread for one run, histogram quantiles marked as estimates', () => {
    const s = stats([10, 20, 30, 40, 50])!
    expect(s).to.include({ n: 5, min: 10, max: 50, mean: 30, median: 30 })
    expect(s.p90).to.be.closeTo(46, 1e-9)
    expect(s.stddev).to.be.closeTo(15.811, 1e-3)
    expect(stats([7])!.stddev).to.equal(null)
    expect(stats([])).to.equal(undefined)
    const h = histStats({ n: 4, lo: 3, hi: 100, b: { '-1': 0, 8: 3, 26: 1 }, bi: 40, bo: 44 })
    expect(h.min).to.equal(3)
    expect(h.max).to.equal(100)
    expect(h.p50Est).to.be.closeTo(Math.pow(2, 8.5 / 4), 1e-9)
    expect(h.p99Est).to.be.closeTo(Math.pow(2, 26.5 / 4), 1e-9) // bucket 26's midpoint, inside [lo, hi]
    expect(h.bytesIn).to.equal(40)
  })

  it('exports OTLP JSON with the run trace id, derived span ids, parents and request→handler links', async () => {
    const model = await loadRun(join(runDir('r1'), 'ev', 'profile'))
    const x = matchRun(model)
    const id = runTraceId(model.procs)
    expect(id).to.match(/^[0-9a-f]{32}$/)
    expect(runTraceId([...model.procs].reverse())).to.equal(id)
    const kh = model.procs.find((p) => p.trace.label === 'kh')!
    expect(spanIdOf(kh, 10)).to.match(/^[0-9a-f]{16}$/)
    expect(spanIdOf(kh, 10)).to.not.equal(spanIdOf(kh, 11))
    const file = join(root, 'run.otlp.json')
    const r = writeOtlp(model, x, file, { minUs: 0 })
    expect(r.links).to.equal(5)
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { resourceSpans: Array<{ resource: { attributes: Array<{ key: string, value: Record<string, unknown> }> }, scopeSpans: Array<{ spans: Array<Record<string, any>> }> }> }
    const spans = doc.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans))
    expect(new Set(spans.map((s) => s.traceId))).to.deep.equal(new Set([id]))
    const ids = new Set(spans.map((s) => s.spanId))
    expect(ids.size).to.equal(spans.length)
    for (const s of spans) if (s.parentSpanId !== undefined) expect(ids.has(s.parentSpanId)).to.equal(true)
    const linked = spans.filter((s) => Array.isArray(s.links))
    expect(linked).to.have.length(5)
    const phone = model.procs.find((p) => p.trace.label === 'phone')!
    expect(linked.map((s) => s.links[0].spanId).sort()).to.deep.equal([200, 201, 202, 203, 204].map((n) => spanIdOf(phone, n)).sort())
    // a handler that threw carries vt.threw, never an error text
    const handler = spans.find((s) => s.spanId === spanIdOf(phone, 200))!
    expect(handler.attributes.some((a: { key: string }) => a.key === 'vt.threw')).to.equal(true)
    // phone times are corrected onto the host clock: the first handler starts 50 ms into request 1
    const req = spans.find((s) => s.spanId === spanIdOf(kh, 10))!
    const dNs = Number(BigInt(handler.startTimeUnixNano) - BigInt(req.startTimeUnixNano))
    expect(dNs / 1e6).to.be.closeTo(50, 60)
    const phoneRes = doc.resourceSpans.find((rs) => rs.resource.attributes.some((a) => a.key === 'vt.label' && a.value.stringValue === 'phone'))!
    expect(phoneRes.resource.attributes.some((a) => a.key === 'vt.clock.offset_ms')).to.equal(true)
  })

  it('bench writes the deliverables layout over two runs, with statistics, hashes and git-ignored copies', async () => {
    const a = runDir('a')
    const b = runDir('b', { reqMs: 1200, srvMs: 250 })
    const out = join(root, 'bench')
    const r = await runBench({ runs: [a, b, join(root, 'missing')], out, now: () => new Date(E) })
    expect(r.data.runs.map((x) => x.run)).to.deep.equal(['run-001', 'run-002'])
    expect(r.data.skipped).to.have.length(1)
    for (const f of ['reports/main-report.md', 'reports/device-comparison.md', 'reports/bottlenecks.md', 'reports/critical-path.md', 'reports/network.md', 'reports/crypto.md', 'reports/optimization.md',
      'metrics/device-comparison.json', 'metrics/bottlenecks.json', 'metrics/critical-path.json', 'metrics/benchmark-summary.json',
      'visualizations/timeline.html', 'visualizations/device-comparison.html', 'visualizations/operation-breakdown.html', 'visualizations/network-propagation.html',
      'raw-traces/.gitignore', 'execution-logs/.gitignore', 'raw-traces/phone/run-001.jsonl', 'raw-traces/kh/run-002.jsonl', 'execution-logs/phone/run-001.threads.jsonl']) {
      expect(existsSync(join(out, f)), f).to.equal(true)
    }
    // every raw file is listed with its size and SHA-256
    const src = readFileSync(join(a, 'ev', 'profile', 'voter-phone-1.trace.jsonl'))
    const raw = r.data.raw.find((f) => f.run === 'run-001' && f.label === 'phone' && f.kind === 'trace')!
    expect(raw.sha256).to.equal(createHash('sha256').update(src).digest('hex'))
    expect(raw.bytes).to.equal(src.length)
    expect(readFileSync(join(out, 'reports', 'main-report.md'), 'utf8')).to.contain(raw.sha256)
    // key release: one call per run, 10 s each
    const kr = r.data.steps.find((s) => s.device === 'kh' && s.step === 'key release')!
    expect(kr.perRunMs.n).to.equal(2)
    expect(kr.perRunMs.median).to.equal(10_000)
    expect(kr.perRunMs.stddev).to.equal(0)
    const summary = JSON.parse(readFileSync(join(out, 'metrics', 'benchmark-summary.json'), 'utf8')) as { n: number, runs: Array<{ run: string, traceId: string }> }
    expect(summary.n).to.equal(2)
    expect(summary.runs[0]!.traceId).to.match(/^[0-9a-f]{32}$/)
    // the pages are self-contained: no script, no external fetch
    for (const f of ['timeline', 'device-comparison', 'operation-breakdown', 'network-propagation']) {
      const html = readFileSync(join(out, 'visualizations', `${f}.html`), 'utf8')
      expect(html).to.not.match(/<script|<link|https?:\/\//)
    }
    // the trace holds no absolute home path: sources are relative to the out dir
    expect(readFileSync(join(out, 'metrics', 'benchmark-summary.json'), 'utf8')).to.not.contain(root)
  })

  it('a phone whose app restarted is one device: all its thread files, its processes summed, one row each', async () => {
    const dir = join(runDir('restart'), 'ev', 'profile')
    writeRestart(dir)
    const model = await loadRun(dir)
    expect(model.procs).to.have.length(4)
    expect(Object.keys(model.threads).sort()).to.deep.equal(['phone'])
    expect(model.threadFiles.phone).to.deep.equal(['phone-2.threads.jsonl', 'phone-3.threads.jsonl', 'phone.threads.jsonl'])
    expect(model.threads.phone!.map((t) => t.t)).to.deep.equal([E + 1000, E + SKEW_MS + 121_000, E + SKEW_MS + 122_000])

    const s = summarizeRun(model, 'run-001', 'x')
    expect(s.devices.map((d) => d.label)).to.deep.equal(['kh', 'v1', 'phone'])
    const phone = s.devices.find((d) => d.label === 'phone')!
    expect(phone.processes!.map((p) => [p.traceFile, p.traceMs, p.startEpochMs, p.endRecorded, p.patchedMethods])).to.deep.equal([
      ['voter-phone-1.trace.jsonl', 9900, E + SKEW_MS, false, null],
      ['voter-phone-2.trace.jsonl', 3000, E + SKEW_MS + 120_000, true, 99]
    ])
    expect(phone).to.include({ traceMs: 12_900, roots: 8, runtimeSamples: 2, threadSamples: 3, threadSamplesWithCpu: 2, endRecorded: false, patchedMethods: null })
    expect(s.devices.find((d) => d.label === 'kh')!.processes).to.equal(undefined)
    expect(s.network.map((n) => n.label)).to.deep.equal(['kh', 'v1', 'phone'])
    expect(s.network.find((n) => n.label === 'phone')!.connections).to.deep.equal({ samples: 2, min: 4, max: 6, mean: 5 })
    expect(s.overhead.map((o) => o.device)).to.deep.equal(['kh', 'v1', 'phone'])
    expect(s.overhead.find((o) => o.device === 'phone')).to.include({ roots: 8, sinkWriteUs: 6000, traceMs: 12_900 })
    // the steps of both processes, each once
    expect(s.steps.filter((x) => x.device === 'phone').map((x) => x.step)).to.deep.equal(['vote pool', 'open network', 'cast vote'])

    const out = join(root, 'bench-restart')
    const r = await runBench({ runs: [join(root, 'restart')], out, now: () => new Date(E) })
    // each process's trace keeps its own copy; the numbered thread files are filed under the device
    const traces = r.data.raw.filter((f) => f.kind === 'trace' && f.label === 'phone')
    expect(traces.map((f) => f.copy)).to.deep.equal([join('raw-traces', 'phone', 'run-001-process-1.jsonl'), join('raw-traces', 'phone', 'run-001-process-2.jsonl')])
    for (const f of traces) expect(createHash('sha256').update(readFileSync(join(out, f.copy!))).digest('hex')).to.equal(f.sha256)
    expect(r.data.raw.filter((f) => f.kind === 'threads').map((f) => [f.label, f.copy])).to.deep.equal([
      ['phone', join('execution-logs', 'phone', 'run-001-2.threads.jsonl')],
      ['phone', join('execution-logs', 'phone', 'run-001-3.threads.jsonl')],
      ['phone', join('execution-logs', 'phone', 'run-001.threads.jsonl')]
    ])
    expect(existsSync(join(out, 'execution-logs', 'phone-2'))).to.equal(false)
    expect(r.data.overhead.find((o) => o.device === 'phone')!.runs).to.equal(1)
    const main = readFileSync(join(out, 'reports', 'main-report.md'), 'utf8')
    expect(main.match(/^\| phone \| voter \|/gm)).to.have.length(1)
    expect(main).to.contain('| 12.9 s in 2 app processes | not recorded / 99 [m] | 2 | 3 (2) |')
    expect(main.match(/^\| run-001 \| phone \| \d+ \| /gm)).to.have.length(1) // overhead: one row
    expect(main.match(/^\| run-001 \| phone \| trace \| /gm)).to.have.length(2) // raw inputs: one per process
    const cmp = readFileSync(join(out, 'reports', 'device-comparison.md'), 'utf8')
    expect(cmp.match(/^\| run-001 \| phone \| /gm)).to.have.length(1) // startup: one row
    expect(main).to.match(/^\| run-001 \| `[^`]*` \| `[0-9a-f]{32}` \| 4 \| /m) // 4 trace processes
    const net = readFileSync(join(out, 'reports', 'network.md'), 'utf8')
    expect(net.match(/^\| phone \| \d+ \/ /gm)).to.have.length(1) // per device: one row, connections of both processes
    expect(net).to.contain('| phone | 4 / 5.0 / 6 |')
  })

  it('bench over one run says n=1 and gives no spread; unavailable values are named, never 0', async () => {
    const out = join(root, 'one')
    await runBench({ runs: [runDir('solo')], out, raw: false })
    const cmp = readFileSync(join(out, 'reports', 'device-comparison.md'), 'utf8')
    expect(cmp).to.contain('n/a (n=1)')
    const main = readFileSync(join(out, 'reports', 'main-report.md'), 'utf8')
    expect(main).to.contain('n = 1')
    expect(main).to.match(/phone: the end record .* is not recorded/)
    expect(main).to.match(/phone: per-thread CPU: 1 host-side samples were taken but none carries per-thread CPU/)
    expect(main).to.match(/\| kh \| .*\| unavailable \| unavailable \|/) // host: no GC or stall samples
    expect(existsSync(join(out, 'raw-traces', 'phone'))).to.equal(false)
  })

  it('bench --baseline: measured overhead from commands.log, both sides shown, failures counted, nothing subtracted', async () => {
    const log = (rows: Array<[string, string, string, boolean, number]>): string => rows.map(([iso, l, v, ok, ms]) => `${iso} ${l} ${v} ok=${ok} ms=${ms}`).join('\n') + '\n'
    const p1 = runDir('bp1')
    const p2 = runDir('bp2')
    writeFileSync(join(p1, 'ev', 'commands.log'), log([['2026-12-14T07:00:00.000Z', 'kh', 'join', true, 1200], ['2026-12-14T07:00:02.000Z', 'kh', 'dkg', true, 500]]))
    writeFileSync(join(p2, 'ev', 'commands.log'), log([['2026-12-14T07:00:00.000Z', 'kh', 'join', true, 1300], ['2026-12-14T07:00:02.000Z', 'kh', 'dkg', false, 400]]) + 'torn line with 12D3KooWsecret\n')
    const b1 = join(root, 'base1')
    const b2 = join(root, 'base2')
    for (const [d, j] of [[b1, 1000], [b2, 1020]] as const) {
      mkdirSync(join(d, 'ev'), { recursive: true })
      writeFileSync(join(d, 'ev', 'commands.log'), log([['2026-12-14T08:00:00.000Z', 'kh', 'join', true, j], ['2026-12-14T08:00:01.000Z', 'kh', 'dkg', true, 450], ['2026-12-14T08:00:02.000Z', 'kh', 'release', true, 90]]))
    }
    const out = join(root, 'baseline')
    const r = await runBench({ runs: [p1, p2], out, raw: false, baseline: [b1, b2, join(root, 'nope')] })
    const m = r.data.measuredOverhead
    expect(m.unavailable).to.equal(null)
    expect(m.profiledRuns.map((x) => x.commands)).to.deep.equal([2, 2])
    expect(m.profiledRuns[1]?.unreadable).to.equal(1)
    expect(r.data.skipped.some((s) => s.reason.startsWith('baseline: no commands.log'))).to.equal(true)
    const join_ = m.rows.find((x) => x.verb === 'join')!
    expect(join_.profiled?.median).to.equal(1250)
    expect(join_.baseline?.median).to.equal(1010)
    expect(join_.diffMs).to.equal(240)
    expect(join_.withinSpread, 'the difference is past both spreads').to.equal(false)
    const dkg = m.rows.find((x) => x.verb === 'dkg')!
    expect(dkg.failed).to.deep.equal({ profiled: 1, baseline: 0 })
    expect(dkg.profiled?.median, 'a failed command still counts').to.equal(450)
    expect(m.rows.find((x) => x.verb === 'release')?.profiled).to.equal(undefined)
    const main = readFileSync(join(out, 'reports', 'main-report.md'), 'utf8')
    expect(main).to.contain('### Measured: the same commands with and without the profiler [m]')
    expect(main).to.match(/\| kh \| join \| 1\.25 s \(n=2, sd [^)]+\) \| 1\.01 s \(n=2, sd [^)]+\) \| \+240 ms \| \+23\.8% \| 2 \/ 2 \| 0 \/ 0 \| slower profiled \|/)
    expect(main).to.match(/\| kh \| release \| not run \| .* \| n\/a \| n\/a \| 0 \/ 2 \| 0 \/ 0 \| only unprofiled \|/)
    expect(main).to.contain('Commands that returned ok=false: profiled 1, unprofiled 0')
    expect(main).to.contain('Lines that did not parse: 1 (not shown)')
    expect(main).to.not.contain('12D3Koo')
    const summary = JSON.parse(readFileSync(join(out, 'metrics', 'benchmark-summary.json'), 'utf8')) as { statistics: { measuredOverhead: { rows: unknown[] } } }
    expect(summary.statistics.measuredOverhead.rows).to.have.length(3)
  })

  it('bench without --baseline says the measured overhead is unavailable and why', async () => {
    const out = join(root, 'nobase')
    const r = await runBench({ runs: [runDir('nb')], out, raw: false })
    expect(r.data.measuredOverhead.unavailable).to.match(/no unprofiled run was given/)
    expect(readFileSync(join(out, 'reports', 'main-report.md'), 'utf8')).to.contain('Unavailable: no unprofiled run was given')
  })

  it('compareRuns: one run a side is within noise, never a finding', () => {
    const f = join(root, 'one.log')
    writeFileSync(f, '2026-12-14T07:00:00.000Z kh join ok=true ms=900\n')
    const g = join(root, 'two.log')
    writeFileSync(g, '2026-12-14T07:00:00.000Z kh join ok=true ms=100\n')
    const m = compareRuns([readCommandRun(f, 'p')], [readCommandRun(g, 'b')])
    expect(m.rows[0]?.diffMs).to.equal(800)
    expect(m.rows[0]?.withinSpread).to.equal(true)
  })

  it('device report: methods instrumented and thread CPU are "not recorded" when absent, not 0', async () => {
    const state = join(root, 'dev')
    const d = join(state, 'ev', 'profile')
    mkdirSync(d, { recursive: true })
    writeRun(d)
    const r = await buildDeviceReport(state)
    const phone = r.devices.find((x) => x.label === 'phone')!
    expect(phone.patched).to.equal(null)
    expect(phone.endRecorded).to.equal(false)
    expect(phone.threadSamples).to.equal(1)
    expect(phone.threadSamplesWithCpu).to.equal(0)
    const md = readFileSync(join(d, 'report', 'DEVICE-PROFILE.md'), 'utf8')
    expect(md).to.match(/\| phone \| voter \| Test 1 .*\| not recorded \| no \| 1 \(0 with thread CPU\) \|/)
    expect(md).to.contain('JS busy: not recorded for this device')
    expect(md).to.not.match(/\| 0 \| no \| 1 \|/)
  })
})
