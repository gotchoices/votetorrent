// `vt profile device pull` and the thread sampler's `top -H` parser, over a fake adb.
import { expect } from 'chai'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseTopThreads, pullDeviceTraces, relabelTrace, type Exec } from '../src/run/profiler/device-pull.js'

const META = JSON.stringify(['m', { v: 1, label: 'redmi-8', pid: 0, role: 'voter', startUs: 1, epochMs: 2, device: { model: 'Redmi 8' } }])
const TRACE = [META, JSON.stringify(['n', 1, 'join network', 'verb']), JSON.stringify(['r', 2, 'verb', 'redmi-8', 1, 10, 20, 0])].join('\n') + '\n'

/** adb with one profiler trace and one foreign file in the app's vt-profile folder. */
function fakeAdb (calls: string[][]): Exec {
  return async (cmd, args) => {
    calls.push([cmd, ...args])
    const a = args.slice(args[0] === '-s' ? 2 : 0)
    if (a[0] === 'shell' && a[1] === 'ls') return { code: 0, stdout: 'voter-redmi-8-1765690000000.trace.jsonl\r\nnotes.txt\r\n../evil.trace.jsonl\r\n', stderr: '' }
    if (a[0] === 'pull') {
      writeFileSync(a[2] as string, TRACE)
      return { code: 0, stdout: '1 file pulled', stderr: '' }
    }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
}

describe('profiler: device pull', () => {
  let state: string
  beforeEach(() => { state = mkdtempSync(join(tmpdir(), 'vt-devpull-')) })
  afterEach(() => { rmSync(state, { recursive: true, force: true }) })

  it('pulls only profiler trace files from the app folder into ev/profile', async () => {
    const calls: string[][] = []
    const r = await pullDeviceTraces({ state, app: 'voter', platform: 'android', device: 'emulator-5554' }, fakeAdb(calls))
    expect(r.files).to.deep.equal(['voter-redmi-8-1765690000000.trace.jsonl'])
    expect(calls[0]).to.deep.equal(['adb', '-s', 'emulator-5554', 'shell', 'ls', '-1', '/sdcard/Android/data/org.votetorrent.voter/files/vt-profile'])
    expect(calls.filter((c) => c.includes('pull'))).to.have.length(1)
    expect(readFileSync(join(state, 'ev', 'profile', r.files[0] as string), 'utf8')).to.equal(TRACE)
    // the scratch folder is gone
    expect(readdirSync(join(state, 'ev', 'profile')).filter((n) => n.startsWith('.pull-'))).to.deep.equal([])
  })

  it('relabels the trace and its file name with --label', async () => {
    const r = await pullDeviceTraces({ state, app: 'voter', platform: 'android', label: 'redmi-b' }, fakeAdb([]))
    expect(r.files).to.deep.equal(['voter-redmi-b-1765690000000.trace.jsonl'])
    const text = readFileSync(join(state, 'ev', 'profile', r.files[0] as string), 'utf8')
    expect(JSON.parse(text.split('\n')[0] as string)[1].label).to.equal('redmi-b')
    expect(text.split('\n').slice(1).join('\n')).to.equal(TRACE.split('\n').slice(1).join('\n'))
    expect(existsSync(join(state, 'ev', 'profile', 'voter-redmi-8-1765690000000.trace.jsonl'))).to.equal(false)
  })

  it('refuses a bad label or device id before touching the phone', async () => {
    const calls: string[][] = []
    for (const opts of [{ label: 'Redmi 8' }, { device: 'x; rm -rf /' }]) {
      let code = ''
      try { await pullDeviceTraces({ state, app: 'voter', platform: 'android', ...opts }, fakeAdb(calls)) } catch (e) { code = (e as { code: string }).code }
      expect(code).to.match(/-invalid$/)
    }
    expect(calls).to.deep.equal([])
    expect(() => relabelTrace(TRACE, '../x')).to.throw()
  })

  it('joins a parted trace p001..pN in order, keeps the raw parts, and says nothing is missing', async () => {
    const lines = TRACE.split('\n').filter((l) => l.length > 0)
    const partText = [lines[0] + '\n', lines[1] + '\n', lines[2] + '\n']
    const names = ['voter-redmi-8-1765690000000.p002.trace.jsonl', 'voter-redmi-8-1765690000000.p001.trace.jsonl', 'voter-redmi-8-1765690000000.p003.trace.jsonl']
    const exec: Exec = async (_cmd, args) => {
      const a = args.slice(args[0] === '-s' ? 2 : 0)
      if (a[0] === 'shell') return { code: 0, stdout: names.join('\n') + '\n', stderr: '' }
      const n = Number(/\.p(\d{3})\./.exec(a[1] as string)?.[1])
      writeFileSync(a[2] as string, partText[n - 1] as string)
      return { code: 0, stdout: '', stderr: '' }
    }
    const r = await pullDeviceTraces({ state, app: 'voter', platform: 'android', label: 'redmi-b' }, exec)
    expect(r.files).to.deep.equal(['voter-redmi-b-1765690000000.trace.jsonl'])
    expect(r.parts).to.equal(3)
    expect(r.incomplete).to.deep.equal([])
    const joined = readFileSync(join(state, 'ev', 'profile', 'voter-redmi-b-1765690000000.trace.jsonl'), 'utf8')
    expect(joined.split('\n').slice(1).join('\n')).to.equal(TRACE.split('\n').slice(1).join('\n'))
    expect(JSON.parse(joined.split('\n')[0] as string)[1].label).to.equal('redmi-b')
    // the raw parts are kept unchanged, out of the folder the report reads
    expect(readdirSync(join(state, 'ev', 'profile', 'parts')).sort()).to.deep.equal([...names].sort())
    expect(readFileSync(join(state, 'ev', 'profile', 'parts', names[1] as string), 'utf8')).to.equal(partText[0])
  })

  it('does not join a parted trace with a part missing, and says which', async () => {
    const names = ['authority-sm-a085f-1765690000000.p001.trace.jsonl', 'authority-sm-a085f-1765690000000.p003.trace.jsonl']
    const exec: Exec = async (_cmd, args) => {
      if (args[0] === 'shell') return { code: 0, stdout: names.join('\n'), stderr: '' }
      writeFileSync(args[2] as string, META + '\n')
      return { code: 0, stdout: '', stderr: '' }
    }
    const r = await pullDeviceTraces({ state, app: 'authority', platform: 'android' }, exec)
    expect(r.files).to.deep.equal([])
    expect(r.incomplete).to.deep.equal(['authority-sm-a085f-1765690000000.trace.jsonl not joined: missing p002'])
    expect(existsSync(join(state, 'ev', 'profile', 'authority-sm-a085f-1765690000000.trace.jsonl'))).to.equal(false)
    expect(readdirSync(join(state, 'ev', 'profile', 'parts'))).to.have.length(2)
  })

  it('iOS: copies file by file and reports a copy shorter than the phone file instead of passing it', async () => {
    const calls: string[][] = []
    const files = [
      { name: 'authority-iphone-1765690000000.p001.trace.jsonl', body: META + '\n' },
      { name: 'authority-iphone-1765690000000.p002.trace.jsonl', body: TRACE.split('\n')[1] + '\n' + TRACE.split('\n')[2] + '\n' },
      { name: 'notes.txt', body: 'x' }
    ]
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args])
      const i = args.indexOf('--json-output')
      if (args[2] === 'info') {
        writeFileSync(args[i + 1] as string, JSON.stringify({ result: { files: files.map((f) => ({ name: f.name, metadata: { size: Buffer.byteLength(f.body) }, resources: { isDirectory: false } })) } }))
        return { code: 0, stdout: '', stderr: '' }
      }
      const src = args[args.indexOf('--source') + 1] as string
      const f = files.find((x) => src.endsWith('/' + x.name)) as { name: string, body: string }
      // the live part (p002) is still being written: devicectl stops early with an error
      const cut = f.name.includes('.p002.')
      writeFileSync(args[args.indexOf('--destination') + 1] as string, cut ? f.body.slice(0, 10) : f.body)
      return { code: cut ? 1 : 0, stdout: '', stderr: '' }
    }
    const r = await pullDeviceTraces({ state, app: 'authority', platform: 'ios', device: '418DFD94-71B1-56E8-979F-4A93469B79D8' }, exec)
    expect(calls.filter((c) => c.includes('copy')).map((c) => c[c.indexOf('--source') + 1])).to.deep.equal([
      'Documents/vt-profile/authority-iphone-1765690000000.p001.trace.jsonl',
      'Documents/vt-profile/authority-iphone-1765690000000.p002.trace.jsonl'
    ])
    expect(r.files).to.deep.equal([])
    expect(r.incomplete).to.have.length(2)
    expect(r.incomplete[0]).to.match(/^authority-iphone-1765690000000\.p002\.trace\.jsonl copied 10 of \d+ bytes$/)
    expect(r.incomplete[1]).to.equal('authority-iphone-1765690000000.trace.jsonl not joined: missing p002')
    expect(readdirSync(join(state, 'ev', 'profile', 'parts')).sort()).to.deep.equal([
      'authority-iphone-1765690000000.p001.trace.jsonl',
      'authority-iphone-1765690000000.p002.trace.jsonl.short'
    ])
  })

  it('reads per-thread CPU from a toybox top -H frame, summing same-named threads', () => {
    const frame = [
      'Threads: 120 total,   2 running, 118 sleeping,   0 stopped,   0 zombie',
      '  Mem:  3.7G total,  3.5G used,  183M free,   20M buffers',
      '800%cpu 210%user   0%nice  60%sys 520%idle   0%iow  10%irq   0%sirq   0%host',
      '  TID [%CPU] CMD',
      ' 4101 92.3 mqt_v_js',
      ' 4102 11.0 mqt_v_native',
      ' 4120  3.5 binder:4090_2',
      ' 4121  2.5 binder:4090_2',
      ' 4130  0.0 HeapTaskDaemon'
    ].join('\n')
    expect(parseTopThreads(frame)).to.deep.equal({ mqt_v_js: 92.3, mqt_v_native: 11, 'binder:4090_2': 6, HeapTaskDaemon: 0 })
    expect(parseTopThreads('no header here\n 1 2 3')).to.deep.equal({})
    // the header both real phones print (SM-A085F, Redmi 8): the sort bracket touches CMD
    const real = ['Threads: 65 total,   0 running,  65 sleeping,   0 stopped,   0 zombie',
      '800%cpu  10%user   0%nice  23%sys 765%idle   0%iow   3%irq   0%sirq   0%host',
      '  TID %CPU[CMD]',
      ' 5787  0.0 tetorrent.voter',
      ' 5830 41.5 mqt_v_js',
      ' 5818  0.0 pool-1-thread-1'].join('\n')
    expect(parseTopThreads(real)).to.deep.equal({ 'tetorrent.voter': 0, mqt_v_js: 41.5, 'pool-1-thread-1': 0 })
  })
})
