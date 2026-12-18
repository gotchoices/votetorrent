// P6 cold start (`vt profile device launch`) and P7 memory/battery/thermal sampling.
import { expect } from 'chai'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PullError, launchApp, parseAmStart, parseBattery, parseThermal, parseVmRss, samplerLoop, type Exec } from '../src/run/profiler/device-pull.js'

describe('profiler: device sampler and launch', () => {
  it('reads VmRSS, battery and thermal status from the phone dumps', () => {
    expect(parseVmRss('VmRSS:\t  412345 kB')).to.equal(412345)
    expect(parseVmRss('')).to.equal(undefined)
    const battery = '  AC powered: false;  USB powered: true;  Wireless powered: false;  level: 83;  temperature: 312;'
    expect(parseBattery(battery)).to.deep.equal({ level: 83, tempC: 31.2, plugged: 'usb' })
    expect(parseBattery('  AC powered: false;  level: 40;')).to.deep.equal({ level: 40, plugged: 'none' })
    expect(parseBattery('')).to.equal(undefined)
    expect(parseThermal('@@H Thermal Status: 2')).to.equal(2)
    expect(parseThermal('@@H ')).to.equal(undefined)
  })

  it('the loop checks the process by /proc, not kill -0, and samples battery every 5th second', () => {
    const loop = samplerLoop('4242')
    expect(loop).to.include('[ -d /proc/4242 ]')
    expect(loop).to.not.include('kill -0')
    expect(loop).to.include('grep VmRSS /proc/4242/status')
    expect(loop).to.include('$((i % 5))')
    expect(() => samplerLoop('42; rm -rf /')).to.throw(PullError)
  })

  it('parses am start -W and keeps only the launch state, times and status', () => {
    const out = 'Starting: Intent { cmp=org.votetorrent.voter/.MainActivity }\nStatus: ok\nLaunchState: COLD\nActivity: org.votetorrent.voter/.MainActivity\nTotalTime: 2345\nWaitTime: 2401\nComplete\n'
    expect(parseAmStart(out)).to.deep.equal({ launchState: 'COLD', totalMs: 2345, waitMs: 2401, status: 'ok' })
  })

  it('launch resolves the launcher activity, force-stops only with --cold, and appends the times', async () => {
    const state = mkdtempSync(join(tmpdir(), 'vt-launch-'))
    try {
      const calls: string[][] = []
      const exec: Exec = async (_cmd, args) => {
        calls.push([...args])
        if (args.includes('resolve-activity')) return { code: 0, stdout: 'priority=0 preferredOrder=0\norg.votetorrent.voter/.MainActivity\n', stderr: '' }
        return { code: 0, stdout: 'Status: ok\nLaunchState: COLD\nTotalTime: 1800\nWaitTime: 1850\n', stderr: '' }
      }
      const r = await launchApp({ state, app: 'voter', label: 'redmi-8', device: '192.168.1.5:5555', cold: true }, exec)
      expect(r.totalMs).to.equal(1800)
      expect(calls[1]).to.deep.equal(['-s', '192.168.1.5:5555', 'shell', 'am', 'start', '-W', '-S', '-n', 'org.votetorrent.voter/.MainActivity'])
      await launchApp({ state, app: 'voter', label: 'redmi-8' }, exec)
      expect(calls[3]).to.not.include('-S')
      const lines = readFileSync(join(state, 'ev', 'profile', 'redmi-8.startup.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
      expect(lines).to.have.length(2)
      expect(lines[0]).to.include({ cold: true, launchState: 'COLD', totalMs: 1800, waitMs: 1850, status: 'ok' })
      expect(lines[1]?.cold).to.equal(false)
    } finally {
      rmSync(state, { recursive: true, force: true })
    }
  })

  it('refuses an app that is not installed and a launch that reports no time', async () => {
    const state = mkdtempSync(join(tmpdir(), 'vt-launch-'))
    try {
      const none: Exec = async () => ({ code: 0, stdout: 'No activity found\n', stderr: '' })
      let err: unknown
      try { await launchApp({ state, app: 'voter', label: 'x' }, none) } catch (e) { err = e }
      expect((err as PullError).code).to.equal('app-not-installed')
      const bad: Exec = async (_c, args) => args.includes('resolve-activity')
        ? { code: 0, stdout: 'org.votetorrent.voter/.MainActivity\n', stderr: '' }
        : { code: 0, stdout: 'Error: Activity not started\n', stderr: '' }
      err = undefined
      try { await launchApp({ state, app: 'voter', label: 'x' }, bad) } catch (e) { err = e }
      expect((err as PullError).code).to.equal('launch-failed')
    } finally {
      rmSync(state, { recursive: true, force: true })
    }
  })
})
