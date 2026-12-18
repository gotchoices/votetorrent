// run-workflows.loopback.spec.ts: `vt run workflows` end to end on the loopback relay: the built vt bin
// runs every app workflow on one network (officer, officer-b, two keyholders, three voters and one extra
// voter device). Gated by VT_HOST_TIER=1. The run must end SUMMARY PASS with every leg PASS, a clean
// secret scan and its own coverage leg proving every registered verb was called.
// VT_WF_SCENARIO=continuity runs `vt run continuity` instead (only the legs the continuity flow needs);
// VT_WF_LOG=<file> writes every orchestrator line there, per-check times included.

import { expect } from 'chai'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { daemonEnv, PACKAGE_ROOT, VT_DIST_BIN } from './support/daemon-fixture.js'
import { hostTierEnabled } from './support/host-tier.js'
import { startLoopbackRelay, type LoopbackRelay } from './support/loopback-relay.js'

const SCENARIO = process.env.VT_WF_SCENARIO === 'continuity' ? 'continuity' : 'workflows'
const LINE_LOG = process.env.VT_WF_LOG
const EXPECTED_LEGS = SCENARIO === 'continuity' ? ['network', 'w1-admin', 'w7-continuity'] : ['w1-admin', 'w7-continuity', 'w8-bridge', 'w9-keys', 'w10-coverage']

describe('run: workflows on the loopback relay', function () {
  this.timeout(7_200_000)
  let relay: LoopbackRelay | undefined
  let root = ''
  let failed = false

  before(async function () {
    if (!hostTierEnabled()) this.skip()
    root = mkdtempSync(join(tmpdir(), 'vt-wf-'))
    chmodSync(root, 0o700)
    relay = await startLoopbackRelay()
  })

  afterEach(function () {
    if (this.currentTest?.state === 'failed') failed = true
  })

  after(async function () {
    if (relay !== undefined) await relay.stop()
    if (relay !== undefined) rmSync(relay.dir, { recursive: true, force: true })
    if (!failed && root !== '') rmSync(root, { recursive: true, force: true })
    if (failed) console.log(`      run root kept: ${root}`)
  })

  it(`vt run ${SCENARIO} ends SUMMARY PASS with every leg passing${SCENARIO === 'workflows' ? ' and every verb called' : ''}`, async () => {
    const party = `vtwf-${randomBytes(3).toString('hex')}`
    const state = join(root, 'state')
    const lines: string[] = []
    const code = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [VT_DIST_BIN, 'run', SCENARIO, '--relay', relay!.relayEnvPath, '--state', state, '--party', party, '--lead-ms', '300000', '--window-ms', '480000', '--alarm-s', '6000'], { cwd: PACKAGE_ROOT, env: daemonEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
      let buf = ''
      child.stdout.on('data', (d: Buffer) => {
        buf += d.toString('utf8')
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          lines.push(line)
          if (LINE_LOG !== undefined) appendFileSync(LINE_LOG, line + '\n', { mode: 0o600 })
          if (/^\[.*\] (FAIL|LEG) /.test(line) || line.startsWith('SUMMARY') || line.startsWith('RESULT')) console.log(`      ${line.slice(0, 300)}`)
        }
      })
      child.stderr.on('data', () => undefined)
      child.on('exit', (c) => resolve(c))
    })
    const summary = lines.filter((l) => l.startsWith('SUMMARY')).pop()
    expect(summary, lines.slice(-30).join('\n')).to.equal('SUMMARY PASS')
    expect(code).to.equal(0)
    const resultsPath = join(state, 'ev', 'results.json')
    expect(existsSync(resultsPath)).to.equal(true)
    const results = JSON.parse(readFileSync(resultsPath, 'utf8')) as { legs: Array<{ leg: string, status: string }>, secretScan: { whole: number, windows: number } }
    for (const l of results.legs) expect(l.status, l.leg).to.equal('PASS')
    expect(results.legs.map((l) => l.leg)).to.include.members(EXPECTED_LEGS)
    expect(results.secretScan.whole).to.equal(0)
    expect(results.secretScan.windows).to.equal(0)
  })
})
