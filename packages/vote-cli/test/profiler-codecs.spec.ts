// P4 host side: the codec files the phones time (metro.profile.js CODEC_TARGETS) are wrapped on the
// Mac daemons too, under the same names, so a phone and a Mac in the same role compare like for like.
import { expect } from 'chai'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { NOBLE_EXPORTS, matchRule, wrapperFor } from '../src/run/profiler/module-hooks.js'

// vote-cli's own copies (the daemons load these); some packages export no ./package.json
const here = fileURLToPath(new URL('..', import.meta.url))
const pkgDir = (name: string): string => {
  const d = join(here, 'node_modules', name)
  if (!existsSync(d)) throw new Error(`${name} is not installed under vote-cli`)
  return realpathSync(d)
}

describe('profiler: host codec leaves', () => {
  const cases: Array<[string, string, string, string[]]> = [
    ['cborg', 'cborg.js', 'codec.cborg', ['encode', 'decode', 'decodeFirst']],
    ['protons-runtime', 'dist/src/encode.js', 'codec.protons-runtime', ['encodeMessage']],
    ['protons-runtime', 'dist/src/decode.js', 'codec.protons-runtime', ['decodeMessage']],
    ['uint8arrays', 'esm/src/to-string.js', 'codec.uint8arrays', ['toString']],
    ['uint8arrays', 'esm/src/from-string.js', 'codec.uint8arrays', ['fromString']]
  ]
  for (const [pkg, rel, id, names] of cases) {
    it(`wraps ${pkg}/${rel} as ${id}`, () => {
      const url = pathToFileURL(join(pkgDir(pkg), rel)).href
      const rule = matchRule(url)
      expect(rule?.id).to.equal(id)
      const src = wrapperFor(url, rule!, (u) => readFileSync(new URL(u), 'utf8'))
      expect(src).to.be.a('string')
      for (const n of names) {
        const cat = NOBLE_EXPORTS[id]?.[n]
        expect(cat).to.match(/^codec\./)
        expect(src).to.include(`export const ${n} = __P.nobleFn(${JSON.stringify(id)}, ${JSON.stringify(n)}`)
      }
    })
  }
  it('leaves the package entries and unrelated files alone', () => {
    expect(matchRule(pathToFileURL(join(pkgDir('protons-runtime'), 'dist/src/index.js')).href)).to.equal(undefined)
    expect(matchRule(pathToFileURL(join(pkgDir('uint8arrays'), 'esm/src/concat.js')).href)).to.equal(undefined)
  })
})
