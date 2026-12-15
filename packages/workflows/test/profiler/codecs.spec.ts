// P4: the global encoders and decoders timed as codec leaves (installGlobalCodecs). A fake global
// object is patched, never the real one, so mocha's own JSON use is untouched.
import { expect } from 'chai'

import { Tracer, installGlobalCodecs, type Hist, type Span, type SpanStore } from '../../src/profiler/index.js'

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

function fakeGlobal () {
  class Enc {
    encode (s: string): Uint8Array {
      return new TextEncoder().encode(s)
    }
  }
  class Dec {
    decode (b: Uint8Array): string {
      return new TextDecoder().decode(b)
    }
  }
  const json = { parse: JSON.parse, stringify: JSON.stringify }
  return { JSON: json, TextEncoder: Enc, TextDecoder: Dec, structuredClone: (v: unknown) => structuredClone(v) } as Record<string, any>
}

describe('profiler: global codec leaves', () => {
  it('times JSON, structuredClone and UTF-8 calls as codec leaves with sizes, keeps results, and restores', () => {
    const lines: unknown[][] = []
    const tracer = new Tracer({ sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]) }, label: 't', nowUs: () => 1_000_000, store: syncStore(), foldUs: 50 })
    const g = fakeGlobal()
    const orig = { parse: g.JSON.parse, stringify: g.JSON.stringify, clone: g.structuredClone, enc: g.TextEncoder.prototype.encode, dec: g.TextDecoder.prototype.decode }
    const restore = installGlobalCodecs(tracer, g)
    expect(g.JSON.parse).to.not.equal(orig.parse)
    expect(g.TextEncoder.prototype.encode).to.not.equal(orig.enc)

    const step = tracer.nameId('step', 'verb')
    tracer.root('verb', 't', step, () => {
      expect(g.JSON.stringify({ a: 1 })).to.equal('{"a":1}')
      expect(g.JSON.parse('{"a":1}')).to.deep.equal({ a: 1 })
      expect(g.structuredClone({ b: [1] })).to.deep.equal({ b: [1] })
      const bytes = new g.TextEncoder().encode('héllo') as Uint8Array
      expect(bytes.byteLength).to.equal(6)
      expect(new g.TextDecoder().decode(bytes)).to.equal('héllo')
      expect(() => g.JSON.parse('{')).to.throw(SyntaxError)
    }, undefined, [])
    tracer.flushUnscoped(true)

    const names = new Map<number, string>()
    for (const l of lines) if (l[0] === 'n') names.set(Number(l[1]), String(l[2]))
    const h = lines.filter((l) => l[0] === 'h').pop() as [string, number, Record<string, Hist>] | undefined
    expect(h).to.not.equal(undefined)
    const byName: Record<string, Hist> = {}
    for (const [k, v] of Object.entries(h![2])) {
      const [root, cat, id] = k.split('|')
      expect(Number(root)).to.equal(step)
      byName[`${cat}:${names.get(Number(id)) ?? '?'}`] = v
    }
    expect(byName['codec.json:JSON.parse']!.n).to.equal(2)
    expect(byName['codec.json:JSON.parse']!.f).to.equal(1)
    expect(byName['codec.json:JSON.parse']!.bi).to.equal(8) // '{"a":1}' + '{'
    expect(byName['codec.json:JSON.stringify']!.bo).to.equal(7)
    expect(byName['codec.clone:structuredClone']!.n).to.equal(1)
    expect(byName['codec.utf8:TextEncoder.encode']!.bo).to.equal(6)
    expect(byName['codec.utf8:TextDecoder.decode']!.bi).to.equal(6)
    // no value or error text in the trace
    const text = lines.map((l) => JSON.stringify(l)).join('\n')
    expect(text).to.not.include('héllo')
    expect(text).to.not.include('Unexpected')

    restore()
    expect(g.JSON.parse).to.equal(orig.parse)
    expect(g.JSON.stringify).to.equal(orig.stringify)
    expect(g.structuredClone).to.equal(orig.clone)
    expect(g.TextEncoder.prototype.encode).to.equal(orig.enc)
    expect(g.TextDecoder.prototype.decode).to.equal(orig.dec)
  })

  it('leaves a read-only method alone and a missing global is skipped', () => {
    const tracer = new Tracer({ sink: { write: () => undefined }, label: 't', nowUs: () => 0, store: syncStore() })
    const json = {}
    Object.defineProperty(json, 'parse', { value: JSON.parse, writable: false, configurable: false, enumerable: false })
    const g: Record<string, unknown> = { JSON: json }
    const restore = installGlobalCodecs(tracer, g)
    expect((g.JSON as { parse: unknown }).parse).to.equal(JSON.parse)
    restore()
  })
})
