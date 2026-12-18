// `vt profile device cpu` offline: the source-map decode that gives device frames their package, the
// map URL, and the choice of the app's runtime among Metro's CDP targets.
import { expect } from 'chai'

import { frameCat } from '../src/run/profiler/analyze.js'
import { decodeMappings, mapUrlOf, pickTarget, sourceAt, symbolicate } from '../src/run/profiler/device-cpu.js'

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
function vlq (n: number): string {
  let v = n < 0 ? ((-n) << 1) | 1 : n << 1
  let out = ''
  do {
    let d = v & 31
    v >>>= 5
    if (v > 0) d |= 32
    out += B64[d]
  } while (v > 0)
  return out
}
/** lines of [genCol, src] (absolute) -> a mappings string (source line/col fields 0). */
function encode (lines: Array<Array<[number, number]>>): string {
  let src = 0
  return lines.map((segs) => {
    let col = 0
    return segs.map(([c, s]) => {
      const out = vlq(c - col) + vlq(s - src) + vlq(0) + vlq(0)
      col = c
      src = s
      return out
    }).join(',')
  }).join(';')
}

describe('profiler: device cpu', () => {
  const sources = [
    '/repo/node_modules/@noble/ciphers/chacha.js',
    '/repo/node_modules/@quereus/quereus/dist/runtime.js',
    '/repo/packages/vote-engine/dist/election.js'
  ]
  const mappings = encode([[[0, 0], [500, 1]], [], [[10, 2], [2000, 0]]])

  it('decodes VLQ mappings and finds the source at a generated position', () => {
    const lines = decodeMappings(mappings)
    expect(lines).to.have.length(3)
    expect(sourceAt(lines, 0, 0)).to.equal(0)
    expect(sourceAt(lines, 0, 499)).to.equal(0)
    expect(sourceAt(lines, 0, 500)).to.equal(1)
    expect(sourceAt(lines, 1, 5)).to.equal(-1)
    expect(sourceAt(lines, 2, 5)).to.equal(-1)
    expect(sourceAt(lines, 2, 1999)).to.equal(2)
    expect(sourceAt(lines, 2, 99999)).to.equal(0)
    expect(sourceAt(lines, 9, 0)).to.equal(-1)
    expect(vlq(-17) + vlq(1234)).to.equal('jB' + 'ktC')
    expect(Array.from(decodeMappings('jBktCAA')[0] as Int32Array)).to.deep.equal([-17, 1234])
  })

  it('maps frames to their package so CPU time splits by crypto, SQL and engine', () => {
    const bundle = 'http://localhost:8081/index.bundle?platform=android&dev=true'
    const profile = {
      startTime: 0,
      endTime: 3,
      samples: [2, 3, 4],
      timeDeltas: [1, 1, 1],
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '' }, children: [2, 3, 4] },
        { id: 2, callFrame: { functionName: 'chacha', url: bundle, lineNumber: 0, columnNumber: 20 } },
        { id: 3, callFrame: { functionName: 'step', url: bundle, lineNumber: 0, columnNumber: 900 } },
        { id: 4, callFrame: { functionName: 'certify', url: bundle, lineNumber: 2, columnNumber: 15 } }
      ]
    }
    expect(symbolicate(profile, { sources, mappings })).to.deep.equal({ mapped: 3, frames: 3 })
    expect(profile.nodes.slice(1).map((n) => frameCat(n.callFrame.url, n.callFrame.functionName))).to.deep.equal(['crypto', 'sql', 'engine'])
    expect(mapUrlOf(bundle)).to.equal('http://localhost:8081/index.map?platform=android&dev=true')
    expect(mapUrlOf('http://localhost:8081/other.js')).to.equal(undefined)
  })

  it('picks the app\'s runtime among the CDP targets, newest first, and refuses when there is none', () => {
    const targets = [
      { title: 'org.votetorrent.authority (sdk_gphone64)', webSocketDebuggerUrl: 'ws://a' },
      { title: 'org.votetorrent.voter (Redmi 8)', webSocketDebuggerUrl: 'ws://b' },
      { title: 'org.votetorrent.voter (Redmi 8)', webSocketDebuggerUrl: 'ws://c' },
      { title: 'org.votetorrent.voter (no socket)' }
    ]
    expect(pickTarget(targets, 'org.votetorrent.voter').webSocketDebuggerUrl).to.equal('ws://c')
    expect(pickTarget(targets, 'org.votetorrent.voter', 'sdk_gphone').webSocketDebuggerUrl).to.equal('ws://a')
    expect(() => pickTarget(targets, 'org.example')).to.throw('no-target')
  })
})
