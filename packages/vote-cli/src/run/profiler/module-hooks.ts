// Module redirect for the profiler. A resolve hook (node:module registerHooks, synchronous and
// in-thread) sends every import of a matched module to a generated wrapper module, which imports the
// original, re-exports all of it, and either overrides chosen exports with wrapped versions (noble's
// frozen curve and hash objects, every exported function of our own packages) or patches the classes
// the original exports in place (optimystic, cadre-core, quereus, libp2p). The wrapper's own import of
// the original is never redirected, so each original still loads exactly once.

import { readFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { fileURLToPath } from 'node:url'

export const WRAP_QUERY = 'vtprof=1'

export type ModuleRuleKind = 'functions' | 'noble' | 'patch'

export interface ModuleRule {
  /** Matched against the resolved file URL. */
  test: RegExp
  kind: ModuleRuleKind
  /** functions: the span category and name prefix; patch: the patch-set id; noble: the module id. */
  id: string
  cat?: string
}

/** Wrapped noble exports per module id: export -> {method -> category} (objects) or a category (functions). */
export const NOBLE_EXPORTS: Record<string, Record<string, Record<string, string> | string>> = {
  'curves/secp256k1': {
    secp256k1: { sign: 'crypto.sign', verify: 'crypto.verify', getSharedSecret: 'crypto.ecdh', getPublicKey: 'crypto.keygen', recoverPublicKey: 'crypto.verify', keygen: 'crypto.keygen' },
    schnorr: { sign: 'crypto.sign', verify: 'crypto.verify', getPublicKey: 'crypto.keygen', keygen: 'crypto.keygen' }
  },
  'curves/nist': {
    p256: { sign: 'crypto.sign', verify: 'crypto.verify', getSharedSecret: 'crypto.ecdh', getPublicKey: 'crypto.keygen', keygen: 'crypto.keygen' }
  },
  'curves/ed25519': {
    ed25519: { sign: 'crypto.sign', verify: 'crypto.verify', getPublicKey: 'crypto.keygen', keygen: 'crypto.keygen' },
    x25519: { getSharedSecret: 'crypto.ecdh', scalarMult: 'crypto.ecdh', getPublicKey: 'crypto.keygen', keygen: 'crypto.keygen' }
  },
  'hashes/sha2': { sha256: 'crypto.hash', sha512: 'crypto.hash', sha384: 'crypto.hash', sha224: 'crypto.hash' },
  'hashes/sha3': { sha3_256: 'crypto.hash', sha3_512: 'crypto.hash', keccak_256: 'crypto.hash' },
  'hashes/blake3': { blake3: 'crypto.hash' },
  'hashes/hmac': { hmac: 'crypto.hash' },
  'hashes/hkdf': { hkdf: 'crypto.kdf', extract: 'crypto.kdf', expand: 'crypto.kdf' },
  'hashes/scrypt': { scrypt: 'crypto.kdf', scryptAsync: 'crypto.kdf' },
  'ciphers/aes': { gcm: 'cipher', gcmsiv: 'cipher', ctr: 'cipher', cbc: 'cipher' },
  'ciphers/chacha': { chacha20poly1305: 'cipher', xchacha20poly1305: 'cipher' },
  // codecs (P4), named as the phones name them (metro.profile.js CODEC_TARGETS: `codec.<package>.<export>`)
  'codec.cborg': { encode: 'codec.cbor', decode: 'codec.cbor', decodeFirst: 'codec.cbor', encodeInto: 'codec.cbor' },
  'codec.protons-runtime': { encodeMessage: 'codec.protobuf', decodeMessage: 'codec.protobuf' },
  'codec.uint8arrays': { toString: 'codec.base', fromString: 'codec.base' }
}

export const MODULE_RULES: readonly ModuleRule[] = Object.freeze([
  // our own packages: every exported function (real paths: workspace symlinks are resolved)
  { test: /\/packages\/vote-engine\/dist\/(?!.*(?:browser-entry|rn-entry)\.js$).+\.js$/, kind: 'functions', id: 'engine', cat: 'engine' },
  // workflows minus its profiler/ (the tracer itself: wrapping it would trace the tracer)
  { test: /\/packages\/workflows\/dist\/(?!profiler\/).+\.js$/, kind: 'functions', id: 'workflows', cat: 'workflow' },
  { test: /\/packages\/vote-core\/dist\/src\/.+\.js$/, kind: 'functions', id: 'core', cat: 'core' },
  // noble (frozen objects: wrapped copies)
  { test: /\/node_modules\/@noble\/curves\/secp256k1\.js$/, kind: 'noble', id: 'curves/secp256k1' },
  { test: /\/node_modules\/@noble\/curves\/nist\.js$/, kind: 'noble', id: 'curves/nist' },
  { test: /\/node_modules\/@noble\/curves\/ed25519\.js$/, kind: 'noble', id: 'curves/ed25519' },
  { test: /\/node_modules\/@noble\/hashes\/sha2\.js$/, kind: 'noble', id: 'hashes/sha2' },
  { test: /\/node_modules\/@noble\/hashes\/sha3\.js$/, kind: 'noble', id: 'hashes/sha3' },
  { test: /\/node_modules\/@noble\/hashes\/blake3\.js$/, kind: 'noble', id: 'hashes/blake3' },
  { test: /\/node_modules\/@noble\/hashes\/hmac\.js$/, kind: 'noble', id: 'hashes/hmac' },
  { test: /\/node_modules\/@noble\/hashes\/hkdf\.js$/, kind: 'noble', id: 'hashes/hkdf' },
  { test: /\/node_modules\/@noble\/hashes\/scrypt\.js$/, kind: 'noble', id: 'hashes/scrypt' },
  { test: /\/node_modules\/@noble\/ciphers\/aes\.js$/, kind: 'noble', id: 'ciphers/aes' },
  { test: /\/node_modules\/@noble\/ciphers\/chacha\.js$/, kind: 'noble', id: 'ciphers/chacha' },
  // codecs: the files that define the timed exports, so every importer (the package entry too) gets the wrapper
  { test: /\/node_modules\/cborg\/cborg\.js$/, kind: 'noble', id: 'codec.cborg' },
  { test: /\/node_modules\/protons-runtime\/dist\/src\/(?:encode|decode)\.js$/, kind: 'noble', id: 'codec.protons-runtime' },
  { test: /\/node_modules\/uint8arrays\/(?:esm|dist)\/src\/(?:to|from)-string\.js$/, kind: 'noble', id: 'codec.uint8arrays' },
  // library classes, patched in place through the package entry (every copy that loads)
  { test: /\/node_modules\/@optimystic\/db-core\/dist\/src\/index\.js$/, kind: 'patch', id: 'db-core' },
  { test: /\/node_modules\/@optimystic\/db-p2p\/dist\/src\/index\.js$/, kind: 'patch', id: 'db-p2p' },
  { test: /\/node_modules\/@optimystic\/quereus-plugin-optimystic\/dist\/index\.js$/, kind: 'patch', id: 'quereus-plugin-optimystic' },
  { test: /\/node_modules\/@serfab\/cadre-core\/dist\/index\.js$/, kind: 'patch', id: 'cadre-core' },
  { test: /\/node_modules\/@quereus\/quereus\/dist\/src\/index\.js$/, kind: 'patch', id: 'quereus' },
  { test: /\/node_modules\/libp2p\/dist\/src\/registrar\.js$/, kind: 'patch', id: 'libp2p-registrar' },
  { test: /\/node_modules\/libp2p\/dist\/src\/libp2p\.js$/, kind: 'patch', id: 'libp2p-node' },
  // relays and connection limits (relays.ts): reservations by outcome, connections turned away
  { test: /\/node_modules\/libp2p\/dist\/src\/connection-manager\/index\.js$/, kind: 'patch', id: 'libp2p-connmgr' },
  { test: /\/node_modules\/@libp2p\/circuit-relay-v2\/dist\/src\/transport\/reservation-store\.js$/, kind: 'patch', id: 'relay-client' },
  // this node as a relay server (vt --relay-server): reservations it grants or refuses, circuits it opens
  { test: /\/node_modules\/@libp2p\/circuit-relay-v2\/dist\/src\/server\/reservation-store\.js$/, kind: 'patch', id: 'relay-server-store' },
  { test: /\/node_modules\/@libp2p\/circuit-relay-v2\/dist\/src\/server\/index\.js$/, kind: 'patch', id: 'relay-server' }
])

export function matchRule (url: string, rules: readonly ModuleRule[] = MODULE_RULES): ModuleRule | undefined {
  if (!url.startsWith('file:') || url.includes('?')) return undefined
  for (const r of rules) if (r.test.test(url)) return r
  return undefined
}

const IDENT = '[A-Za-z_$][\\w$]*'
const FN_DECL_RE = new RegExp(`^export (?:async )?function (${IDENT})\\s*\\(`, 'gm')
const ARROW_RE = new RegExp(`^export const (${IDENT})\\s*=\\s*(?:async\\s*)?(?:function\\b(?!\\s*\\*)|\\([^)]*\\)\\s*=>|${IDENT}\\s*=>)`, 'gm')
const CLASS_RE = new RegExp(`^export (?:abstract )?class (${IDENT})\\b`, 'gm')
const DEFAULT_RE = /^export default /m

export interface ExportScan {
  functions: string[]
  classes: string[]
  hasDefault: boolean
}

/** The directly declared exported functions (no generators) and classes of a tsc-emitted ES module. */
export function scanExports (source: string): ExportScan {
  const functions = new Set<string>()
  const classes = new Set<string>()
  for (const m of source.matchAll(FN_DECL_RE)) functions.add(m[1] as string)
  for (const m of source.matchAll(ARROW_RE)) functions.add(m[1] as string)
  for (const m of source.matchAll(CLASS_RE)) classes.add(m[1] as string)
  return { functions: [...functions], classes: [...classes], hasDefault: DEFAULT_RE.test(source) }
}

const q = (s: string): string => JSON.stringify(s)

function header (url: string, hasDefault: boolean): string {
  return [
    `import * as __o from ${q(url)};`,
    `export * from ${q(url)};`,
    ...(hasDefault ? [`export { default } from ${q(url)};`] : []),
    'const __P = globalThis.__VT_PROFILER__;'
  ].join('\n')
}

/** Lazy function wrappers (safe in import cycles) plus an in-place class patch of the module's classes. */
export function functionsWrapperSource (url: string, scan: ExportScan, cat: string, file: string): string {
  const lines = [header(url, scan.hasDefault)]
  for (const name of scan.functions) {
    lines.push(`export function ${name}(...a) { return globalThis.__VT_PROFILER__.call(${q(cat)}, ${q(name)}, __o.${name}, this, a); }`)
  }
  if (scan.classes.length > 0) {
    lines.push(`__P.patchOwnClasses(${q(cat)}, ${q(file)}, __o, ${q(scan.classes.join(','))});`)
  }
  return lines.join('\n') + '\n'
}

export function nobleWrapperSource (url: string, id: string, available: readonly string[]): string {
  const spec = NOBLE_EXPORTS[id] ?? {}
  const lines = [header(url, false)]
  for (const [name, what] of Object.entries(spec)) {
    if (!available.includes(name)) continue
    if (typeof what === 'string') lines.push(`export const ${name} = __P.nobleFn(${q(id)}, ${q(name)}, __o.${name}, ${q(what)});`)
    else lines.push(`export const ${name} = __P.nobleObj(${q(id)}, ${q(name)}, __o.${name}, ${q(JSON.stringify(what))});`)
  }
  return lines.join('\n') + '\n'
}

export function patchWrapperSource (url: string, id: string, hasDefault: boolean): string {
  return header(url, hasDefault) + `\n__P.patchModule(${q(id)}, __o);\n`
}

/** A rough list of a module's export names, for the noble modules (`export { a, b as c }` and declarations). */
export function scanNames (source: string): string[] {
  const out = new Set<string>()
  for (const m of source.matchAll(new RegExp(`^export (?:const|let|var|function\\*?|async function|class) (${IDENT})`, 'gm'))) out.add(m[1] as string)
  for (const m of source.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of (m[1] as string).split(',')) {
      const bits = part.trim().split(/\s+as\s+/)
      const name = (bits[1] ?? bits[0] ?? '').trim()
      if (name.length > 0) out.add(name)
    }
  }
  return [...out]
}

/** The wrapper module source for a resolved original URL, or undefined when it should not be wrapped. */
export function wrapperFor (url: string, rule: ModuleRule, readSource: (u: string) => string = (u) => readFileSync(fileURLToPath(u), 'utf8')): string | undefined {
  let source: string
  try {
    source = readSource(url)
  } catch {
    return undefined
  }
  if (rule.kind === 'noble') return nobleWrapperSource(url, rule.id, scanNames(source))
  if (rule.kind === 'patch') return patchWrapperSource(url, rule.id, DEFAULT_RE.test(source))
  const scan = scanExports(source)
  if (scan.functions.length === 0 && scan.classes.length === 0) return undefined
  const file = url.replace(/^.*\/dist\//, '').replace(/\.js$/, '')
  return functionsWrapperSource(url, scan, rule.cat ?? rule.id, file)
}

export interface HookStats {
  redirected: number
  skipped: number
}

/** Installs the redirect; returns live counters. */
export function installModuleHooks (rules: readonly ModuleRule[] = MODULE_RULES): HookStats {
  const mod = nodeModule as unknown as {
    registerHooks?: (hooks: {
      resolve: (specifier: string, context: { parentURL?: string }, next: (s: string, c: unknown) => { url: string, format?: string | null }) => unknown
      load: (url: string, context: unknown, next: (u: string, c: unknown) => unknown) => unknown
    }) => unknown
  }
  const stats: HookStats = { redirected: 0, skipped: 0 }
  if (typeof mod.registerHooks !== 'function') return stats
  const sources = new Map<string, string>()
  mod.registerHooks({
    resolve (specifier, context, next) {
      const r = next(specifier, context)
      try {
        if (context.parentURL !== undefined && context.parentURL.includes(WRAP_QUERY)) return r
        const rule = matchRule(r.url, rules)
        if (rule === undefined) return r
        const wrapped = `${r.url}?${WRAP_QUERY}`
        if (!sources.has(wrapped)) {
          const src = wrapperFor(r.url, rule)
          if (src === undefined) {
            stats.skipped++
            return r
          }
          sources.set(wrapped, src)
          stats.redirected++
        }
        return { ...r, url: wrapped, format: 'module', shortCircuit: true }
      } catch {
        return r
      }
    },
    load (url, context, next) {
      const src = sources.get(url)
      if (src !== undefined) return { format: 'module', source: src, shortCircuit: true }
      return next(url, context)
    }
  })
  return stats
}
