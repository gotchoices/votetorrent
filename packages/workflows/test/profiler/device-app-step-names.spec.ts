// Every step name the apps hand to `profileStep` must survive the on-device profiler's name guard
// (STEP_RE in src/profiler/device.ts) as itself. A name the guard rejects is recorded as the generic
// `<role>.step` (or dropped inside an open step), so the trace silently loses it: "device sign:
// prompted" lost every iPhone Face ID prompt count that way. The guard stays strict (names only,
// never free text such as a digest or a key); the apps' names are what must fit it.
import { expect } from 'chai'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { installDeviceProfiler, type DeviceProfiler } from '../../src/profiler/index.js'
import { PACKAGE_ROOT } from '../guards/workflows-graph.js'

const APPS_ROOT = join(PACKAGE_ROOT, '..', '..', 'apps')
const APP_SRC = ['VoteTorrentAuthority', 'VoteTorrentVoter'].map((a) => join(APPS_ROOT, a, 'src'))

function listSources (dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === '__tests__' || entry === 'node_modules') continue
    const abs = join(dir, entry)
    if (statSync(abs).isDirectory()) listSources(abs, out)
    else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec)\.tsx?$/.test(entry)) out.push(abs)
  }
  return out
}

/** The text of the first argument of each `profileStep(` call (up to the first top-level comma). */
function firstArgs (src: string): string[] {
  const out: string[] = []
  const re = /\bprofileStep\s*\(/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src)) !== null) {
    let i = m.index + m[0].length
    let depth = 0
    let quote: string | null = null
    const start = i
    for (; i < src.length; i++) {
      const c = src[i]
      if (quote !== null) {
        if (c === '\\') i++
        else if (c === quote) quote = null
        continue
      }
      if (c === "'" || c === '"' || c === '`') quote = c
      else if (c === '(' || c === '[' || c === '{') depth++
      else if (c === ')' || c === ']' || c === '}') depth--
      else if (c === ',' && depth === 0) break
    }
    out.push(src.slice(start, i))
  }
  return out
}

/**
 * Every string literal in an argument that can be the name; a template's `${...}` becomes `x` (its
 * shape is what is checked). A literal compared against (`mode === 'session-reuse' ? ...`) is a
 * condition, not a name, and is skipped.
 */
function literals (arg: string): string[] {
  const out: string[] = []
  const re = /'([^'\\]*)'|"([^"\\]*)"|`([^`\\]*)`/g
  let m: RegExpExecArray | null
  while ((m = re.exec(arg)) !== null) {
    if (/[!=]==?\s*$/.test(arg.slice(0, m.index))) continue
    out.push((m[1] ?? m[2] ?? m[3] ?? '').replace(/\$\{[^}]*\}/g, 'x'))
  }
  return out
}

function appStepNames (): { names: string[], sites: Array<{ file: string, arg: string, names: string[] }> } {
  const sites: Array<{ file: string, arg: string, names: string[] }> = []
  for (const root of APP_SRC) {
    for (const file of listSources(root)) {
      const src = readFileSync(file, 'utf8')
      if (/export function profileStep\b/.test(src)) continue // the hook itself
      for (const arg of firstArgs(src)) sites.push({ file: file.slice(APPS_ROOT.length + 1), arg: arg.trim(), names: literals(arg) })
    }
  }
  return { names: [...new Set(sites.flatMap((s) => s.names))].sort(), sites }
}

function recordedRoots (role: string, names: readonly string[]): string[] {
  const lines: unknown[][] = []
  const prof: DeviceProfiler = installDeviceProfiler({
    label: 'iphone',
    role,
    sink: { write: (l) => lines.push(JSON.parse(l) as unknown[]), flush: () => {} },
    nowUs: () => Math.round(performance.now() * 1000),
    epochMs: () => Date.now(),
    sha256Hex: () => '00000000'
  })
  try {
    for (const n of names) prof.step(n, () => undefined)
    prof.flush()
  } finally {
    prof.stop()
  }
  const nameOf = new Map(lines.filter((l) => l[0] === 'n').map((l) => [l[1], l[2] as string]))
  return lines.filter((l) => l[0] === 'r').map((r) => nameOf.get(r[4]) as string)
}

describe('profiler: the apps\' step names fit the on-device name guard', () => {
  const g = globalThis as unknown as Record<string, unknown>
  afterEach(() => {
    delete g.__VT_PROFILER__
    ;(g[Symbol.for('vt.profiler.promiseContext') as unknown as string] as { uninstall?: () => void } | undefined)?.uninstall?.()
  })

  it('finds the apps\' profileStep call sites, each naming its step with literals only', () => {
    const { names, sites } = appStepNames()
    expect(sites.length, 'profileStep call sites found').to.be.greaterThan(10)
    for (const s of sites) expect(s.names, `${s.file}: profileStep(${s.arg}, ...) names its step with no string literal`).to.not.be.empty
    // the prompt markers this guard exists for are among them
    expect(names).to.include('device sign')
    expect(names.filter((n) => n.startsWith('device sign ') && /prompt/.test(n)).length).to.be.greaterThan(0)
  })

  it('every app step name is recorded as itself, never as the generic <role>.step', () => {
    const { names } = appStepNames()
    const roots = recordedRoots('authority', names)
    expect(roots).to.deep.equal(names.map((n) => `authority.${n}`))
    expect(roots).to.not.include('authority.step')
  })

  it('the guard still turns free text into the generic step (names only, never values)', () => {
    const roots = recordedRoots('voter', [
      'device sign: 3045022100ab',
      'digest=AbC+/=',
      'Sign',
      'a'.repeat(70),
      'device sign prompted'
    ])
    expect(roots).to.deep.equal(['voter.step', 'voter.step', 'voter.step', 'voter.step', 'voter.device sign prompted'])
  })
})
