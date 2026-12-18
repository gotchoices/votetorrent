// The device report over synthetic phone traces written by the real (portable) tracer: one step per
// phone, a long remote read inside it, Noise-link and data crypto leaves, an inbound root overlapping
// the step, leaf time outside any span, and runtime samples. Checks the numbers the report gives the
// reader (wall, own split, encrypt vs decrypt, stalls, GC) and that the files are written.
import { expect } from 'chai'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildDeviceReport, npt, threadFilesOf } from '../src/run/profiler/device-report.js'
import { Tracer } from '../src/run/profiler/tracer.js'

/** One phone's trace: a `join network` step of 10 s, mostly a 7 s remote read. */
function phoneTrace (label: string, model: string, readUs: number, epochMs = Date.UTC(2026, 11, 14, 6, 15, 0)): string[] {
  const lines: string[] = []
  const clock = { t: 5_000_000 }
  const tracer = new Tracer({ sink: { write: (l) => lines.push(l) }, label, foldUs: 0, nowUs: () => clock.t })
  tracer.meta({ v: 1, label, pid: 0, role: 'voter', startUs: clock.t, epochMs, foldUs: 0, platform: 'hermes', device: { model, os: 'Android 10', build: 'release' } })
  const step = tracer.nameId('join network', 'verb')
  const read = tracer.nameId('RepoClient.get', 'repo.get')
  const inbound = tracer.nameId('cadre/sync', 'inbound')

  const root = tracer.startRoot('verb', label, step)
  tracer.als.run(root, () => {
    clock.t += 1_000_000 // 1 s own code
    const r = tracer.startSpan(read)
    tracer.als.run(r, () => {
      // Noise link: 3 encrypts of 20 ms, 5 decrypts of 40 ms; data: 1 encrypt of 100 ms
      for (let i = 0; i < 3; i++) tracer.leaf('crypto.encrypt', () => { clock.t += 20_000 }, null, [])
      for (let i = 0; i < 5; i++) tracer.leaf('crypto.decrypt', () => { clock.t += 40_000 }, null, [])
      tracer.leaf('crypto.encrypt.data', () => { clock.t += 100_000 }, null, [])
      clock.t += readUs - 360_000
    })
    tracer.endSpan(r)
    // an inbound request overlapping the rest of the step
    const inb = tracer.startRoot('inbound', label, inbound)
    tracer.als.run(inb, () => { tracer.leaf('crypto.sign', () => { clock.t += 500_000 }, null, []) })
    tracer.endSpan(inb)
    clock.t += 10_000_000 - 1_000_000 - readUs - 500_000
  })
  tracer.endSpan(root)
  // a runtime sample covering the whole step: 2 s stalled, 0.6 s GC
  lines.push(JSON.stringify(['x', clock.t, { p: 10_000_000, stall: 2_000_000, lag: 900_000, gc: 600_000, gcn: 4, heap: 120e6 }]))
  return lines
}

describe('profiler: device report', () => {
  let state: string
  beforeEach(() => { state = mkdtempSync(join(tmpdir(), 'vt-devrep-')) })
  afterEach(() => { rmSync(state, { recursive: true, force: true }) })

  it('reports each phone\'s step: wall, own split, encrypt vs decrypt, stalls, GC, and a verdict', async () => {
    const dir = join(state, 'ev', 'profile')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'voter-redmi-8.trace.jsonl'), phoneTrace('redmi-8', 'Redmi 8', 7_000_000).join('\n') + '\n')
    writeFileSync(join(dir, 'voter-iphone-13.trace.jsonl'), phoneTrace('iphone-13', 'iPhone 13', 2_000_000).join('\n') + '\n')
    // a CLI host trace in the same folder is not a device and is skipped
    writeFileSync(join(dir, 'officer.trace.jsonl'), JSON.stringify(['m', { v: 1, label: 'officer', pid: 1, role: 'officer', startUs: 0, epochMs: 0 }]) + '\n')

    const r = await buildDeviceReport(state)
    expect(r.devices.map((d) => d.label).sort()).to.deep.equal(['iphone-13', 'redmi-8'])
    expect(r.steps).to.have.length(2)
    const redmi = r.steps.find((s) => s.device === 'redmi-8')!
    expect(redmi.step).to.equal('join network')
    expect(redmi.wallUs).to.equal(10_000_000)
    expect(redmi.ended).to.equal(true)
    // own: the remote read keeps its time minus the crypto leaves moved out of it
    expect(redmi.own.readremote).to.equal(7_000_000 - 360_000)
    expect(redmi.own.encrypt).to.equal(160_000)
    expect(redmi.own.decrypt).to.equal(200_000)
    // encrypt and decrypt counted apart, the Noise link apart from data
    expect(redmi.crypto['crypto.encrypt']).to.deep.equal({ n: 3, us: 60_000 })
    expect(redmi.crypto['crypto.encrypt.data']).to.deep.equal({ n: 1, us: 100_000 })
    expect(redmi.crypto['crypto.decrypt']).to.deep.equal({ n: 5, us: 200_000 })
    // the overlapping inbound request is "around", not own
    expect(redmi.own.sign ?? 0).to.equal(0)
    expect(redmi.around.sign).to.equal(500_000)
    expect(redmi.crypto['crypto.sign']).to.deep.equal({ n: 1, us: 500_000 })
    expect(redmi.stallUs).to.equal(2_000_000)
    expect(redmi.gcUs).to.equal(600_000)
    expect(redmi.maxLagUs).to.equal(900_000)
    const v = redmi.verdict.join('\n')
    expect(v).to.match(/stalled 2\.00 s \(20%\)/)
    expect(v).to.match(/Garbage collection took 600 ms/)
    expect(v).to.match(/Encryption 160 ms \(4 calls\) vs decryption 200 ms \(5 calls\): decryption is the larger cost/)
    expect(v).to.match(/Mostly WAITING/)
    expect(r.steps.find((s) => s.device === 'iphone-13')!.own.readremote).to.equal(2_000_000 - 360_000)

    const md = readFileSync(join(dir, 'report', 'DEVICE-PROFILE.md'), 'utf8')
    expect(md).to.contain('## Same step, each phone')
    expect(md).to.contain('| join network | 10.0 s | 10.0 s |')
    expect(md).to.contain('## redmi-8 (Redmi 8)')
    expect(md).to.contain(npt(Date.UTC(2026, 11, 14, 6, 15, 0)))
    const csv = readFileSync(join(dir, 'report', 'device-steps.csv'), 'utf8').trim().split('\n')
    expect(csv).to.have.length(3)
    expect(csv[0]).to.contain('encrypt_s,encrypt_n,decrypt_s,decrypt_n')
  })

  it('one phone whose app restarted: one column and one section, each process listed, steps once, later thread samples matched', async () => {
    const dir = join(state, 'ev', 'profile')
    mkdirSync(dir, { recursive: true })
    const e1 = Date.UTC(2026, 11, 14, 6, 15, 0) // 12:00:00 NPT
    const e2 = e1 + 3_600_000 // the app restarted: a second process an hour later, same label
    writeFileSync(join(dir, 'voter-redmi-1.trace.jsonl'), phoneTrace('redmi', 'Redmi 8', 7_000_000, e1).join('\n') + '\n')
    writeFileSync(join(dir, 'voter-redmi-2.trace.jsonl'), phoneTrace('redmi', 'Redmi 8', 3_000_000, e2).join('\n') + '\n')
    writeFileSync(join(dir, 'voter-iphone-13.trace.jsonl'), phoneTrace('iphone-13', 'iPhone 13', 2_000_000, e1).join('\n') + '\n')
    // the sampler stops with the app's process; it was run again as redmi-2 for the second process
    writeFileSync(join(dir, 'redmi.threads.jsonl'), JSON.stringify({ t: e1 + 5000, threads: { mqt_v_js: 40 } }) + '\n')
    writeFileSync(join(dir, 'redmi-2.threads.jsonl'), JSON.stringify({ t: e2 + 5000, threads: { mqt_v_js: 80 } }) + '\n')

    const r = await buildDeviceReport(state)
    expect(r.devices.map((d) => d.label)).to.deep.equal(['iphone-13', 'redmi'])
    const redmi = r.devices.find((d) => d.label === 'redmi')!
    expect(redmi.spanUs).to.equal(20_000_000)
    expect(redmi.roots).to.equal(4)
    expect(redmi.threadSamples).to.equal(2)
    expect(redmi.processes!.map((p) => [p.startEpochMs, p.spanUs, p.threadSamples])).to.deep.equal([[e1, 10_000_000, 1], [e2, 10_000_000, 1]])
    expect(r.devices.find((d) => d.label === 'iphone-13')!.processes).to.equal(undefined)

    // each process's step once, attributed to its process, with its own thread samples
    const mine = r.steps.filter((s) => s.device === 'redmi')
    expect(mine.map((s) => [s.process, s.startEpochMs, s.own.readremote])).to.deep.equal([[1, e1, 7_000_000 - 360_000], [2, e2, 3_000_000 - 360_000]])
    expect(mine.map((s) => s.threads)).to.deep.equal([{ mqt_v_js: 40 }, { mqt_v_js: 80 }])
    expect(r.steps).to.have.length(3)

    const md = readFileSync(join(dir, 'report', 'DEVICE-PROFILE.md'), 'utf8')
    expect(md.match(/^\| redmi \|/gm)).to.have.length(1)
    expect(md).to.contain('| redmi | voter | Redmi 8 | Android 10 | release | 20.0 s in 2 app processes | 2 | not recorded / not recorded | no | 2 (2 with thread CPU) |')
    expect(md).to.contain('| Step | iphone-13 | redmi |')
    expect(md).to.contain('| join network | 10.0 s | 20.0 s (2×) |')
    expect(md.match(/^## redmi \(/gm)).to.have.length(1)
    expect(md).to.contain('| 1 of 2 | 12:00:00 | 12:00:10 (no end record) | 10.0 s | — | 1 | 1 | voter-redmi-1.trace.jsonl |')
    expect(md).to.contain('| 2 of 2 | 13:00:00 | 13:00:10 (no end record) | 10.0 s | 59 m 50 s | 1 | 1 | voter-redmi-2.trace.jsonl |')
    expect(md).to.contain('**redmi process 2 of 2**, started 13:00:00 NPT (restart gap 59 m 50 s after the previous process\'s trace ended)')
    expect(md.match(/^### redmi step /gm)).to.have.length(2)
    expect(md).to.contain('### redmi step 2: join network, 10.0 s at 13:00:00 (process 2 of 2)')
    expect(md).to.contain('mqt_v_js 80%')
  })

  it('a device\'s thread files: its own and the sampler\'s numbered re-runs, never another device\'s', () => {
    const names = ['redmi.threads.jsonl', 'redmi-2.threads.jsonl', 'redmi-3.threads.jsonl', 'redmi-8.threads.jsonl', 'redmi-x.threads.jsonl', 'redmix.threads.jsonl', 'redmi.startup.jsonl', 'samsung.threads.jsonl']
    expect(threadFilesOf('redmi', names, new Set(['redmi', 'redmi-8', 'samsung']))).to.deep.equal(['redmi-2.threads.jsonl', 'redmi-3.threads.jsonl', 'redmi.threads.jsonl'])
    expect(threadFilesOf('redmi-8', names, new Set(['redmi', 'redmi-8']))).to.deep.equal(['redmi-8.threads.jsonl'])
  })

  it('writes nothing when no device trace is present', async () => {
    const r = await buildDeviceReport(state)
    expect(r.files).to.deep.equal([])
    expect(r.steps).to.deep.equal([])
  })

  it('shows Nepal time', () => {
    expect(npt(Date.UTC(2026, 11, 14, 6, 15, 0))).to.equal('12:00:00')
  })
})
