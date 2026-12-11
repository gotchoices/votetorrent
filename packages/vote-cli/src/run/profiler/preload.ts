// The `vt run --profile` daemon preload, loaded by node --import before the daemon's main module.
// It applies the daemon env first (the `debug` package reads DEBUG at first import), starts the
// tracer, installs the module redirect (module-hooks.ts) and the timer hook, then hands the daemon a
// global the wrappers and daemon/main.ts call into. It writes one 0600 trace file per process into
// VT_PROF_DIR (`<label>-<pid>.trace.jsonl`) and never prints anything.
//
// Secrecy: a trace line holds names, categories, timestamps, counts, 8-hex join keys and 8-character
// peer suffixes only. Arguments, results and error messages are never read, except the ids that the
// catalog's join keys hash.

import { applyDaemonEnv } from '../../daemon/daemon-env.js'
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { createRequire, register, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { CLASS_PATCHES, ownClassCat, protocolShort, skipOwnClass } from './catalog.js'
import type { HookStats } from './module-hooks.js'
import { Tracer, type Span } from './tracer.js'
import { patchClass, wrapCipherFactory, wrapFunction, wrapObjectMethods } from './wrap.js'

applyDaemonEnv()

/** Timers shorter than this are not recorded as waits. */
export const TIMER_MIN_MS = 20
const FLUSH_BYTES = 256 * 1024
const FLUSH_MS = 1000

export interface ProfilerGlobal {
  tracer: Tracer
  call (cat: string, name: string, fn: unknown, self: unknown, args: unknown[]): unknown
  nobleFn (id: string, name: string, fn: unknown, cat: string): unknown
  nobleObj (id: string, name: string, obj: unknown, methodsJson: string): unknown
  patchOwnClasses (cat: string, file: string, ns: Record<string, unknown>, names: string): void
  patchModule (id: string, ns: Record<string, unknown>): void
  root<T> (kind: 'verb' | 'boot', label: string, name: string, fn: () => T): T
  stats: { patchedMethods: number, wrappedFunctions: number, hooks?: HookStats }
}

function createSink (path: string): { write (line: string): void, flush (): void, close (): void } {
  const fd = openSync(path, 'a', 0o600)
  let buf: string[] = []
  let bytes = 0
  let closed = false
  const flush = (): void => {
    if (closed || buf.length === 0) return
    const text = buf.join('')
    buf = []
    bytes = 0
    try {
      writeSync(fd, text)
    } catch {
      // a full disk loses trace lines, never the daemon
    }
  }
  return {
    write (line) {
      if (closed) return
      buf.push(line)
      bytes += line.length
      if (bytes >= FLUSH_BYTES) flush()
    },
    flush,
    close () {
      flush()
      closed = true
      try {
        closeSync(fd)
      } catch {
        // closed already
      }
    }
  }
}

/** A busy spin with a fixed name: the report finds it in the CPU profile to check the clock anchor. */
function __vtprof_anchor_spin (ms: number): void {
  const end = performance.now() + ms
  let x = 0
  while (performance.now() < end) x++
  if (x < 0) console.log(x)
}

/**
 * Records a timer that FIRES while its creating span is still open, as a `timer` wait span from
 * scheduling to firing. A cleared timer, or one that fires after its span ended (a race's loser), is
 * not a wait and records nothing.
 */
export function installTimerHook (tracer: Tracer): void {
  const nameId = tracer.nameId('timer.wait', 'timer')
  const original = globalThis.setTimeout
  const patched = function (this: unknown, cb: unknown, ms?: unknown, ...rest: unknown[]) {
    const host = typeof cb === 'function' && typeof ms === 'number' && ms >= TIMER_MIN_MS ? tracer.current() : undefined
    if (host === undefined) return Reflect.apply(original, this, [cb, ms, ...rest])
    const t0 = tracer.nowUs()
    const wrappedCb = function (this: unknown, ...args: unknown[]) {
      try {
        if (host.end < 0) recordTimer(tracer, host, nameId, t0)
      } catch {
        // never change the callback
      }
      return Reflect.apply(cb as (...a: unknown[]) => unknown, this, args)
    }
    return Reflect.apply(original, this, [wrappedCb, ms, ...rest])
  }
  Object.defineProperty(patched, 'name', { value: 'setTimeout' })
  for (const key of Reflect.ownKeys(original)) {
    if (key === 'name' || key === 'length' || key === 'prototype') continue
    const d = Object.getOwnPropertyDescriptor(original, key)
    if (d !== undefined) Object.defineProperty(patched, key, d)
  }
  globalThis.setTimeout = patched as typeof setTimeout
  // timers/promises: `await setTimeout(ms)` in an open span is a wait too
  try {
    const require = createRequire(import.meta.url)
    const tp = require('node:timers/promises') as { setTimeout: (ms?: number, v?: unknown, o?: unknown) => Promise<unknown> }
    const originalP = tp.setTimeout
    tp.setTimeout = function (ms?: number, value?: unknown, options?: unknown) {
      const p = Reflect.apply(originalP, this, [ms, value, options]) as Promise<unknown>
      const host = typeof ms === 'number' && ms >= TIMER_MIN_MS ? tracer.current() : undefined
      if (host === undefined) return p
      const t0 = tracer.nowUs()
      return p.then((v) => {
        if (host.end < 0) recordTimer(tracer, host, nameId, t0)
        return v
      })
    }
    syncBuiltinESMExports()
  } catch {
    // timers/promises stays unwrapped
  }
}

function recordTimer (tracer: Tracer, host: Span, nameId: number, t0: number): void {
  tracer.endSpan(tracer.childAt(host, nameId, t0))
}

function boot (): void {
  const dir = process.env.VT_PROF_DIR
  if (dir === undefined || dir.length === 0) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const label = /^[a-z0-9-]{1,32}$/.test(process.env.VT_PROF_LABEL ?? '') ? process.env.VT_PROF_LABEL as string : 'daemon'
  const sink = createSink(join(dir, `${label}-${process.pid}.trace.jsonl`))
  const tracer = new Tracer({ sink, label })
  const hr0 = tracer.nowUs()
  tracer.meta({ v: 1, label, pid: process.pid, role: process.env.VT_PROF_ROLE ?? '', node: process.version, startUs: hr0, epochMs: Date.now(), foldUs: 50, timerMinMs: TIMER_MIN_MS })
  const a0 = tracer.nowUs()
  __vtprof_anchor_spin(30)
  const a1 = tracer.nowUs()
  tracer.meta({ anchor: { fn: '__vtprof_anchor_spin', t0: a0, t1: a1 } })

  const stats: ProfilerGlobal['stats'] = { patchedMethods: 0, wrappedFunctions: 0 }
  const callNames = new Map<string, number>()
  const nobleCache = new Map<unknown, unknown>()

  const g: ProfilerGlobal = {
    tracer,
    call (cat, name, fn, self, args) {
      if (typeof fn !== 'function') return (fn as (...a: unknown[]) => unknown)
      const key = `${cat}:${name}`
      let id = callNames.get(key)
      if (id === undefined) {
        id = tracer.nameId(name, cat)
        callNames.set(key, id)
        stats.wrappedFunctions++
      }
      return tracer.span(id, fn as (...a: unknown[]) => unknown, self, args)
    },
    nobleFn (id, name, fn, cat) {
      if (typeof fn !== 'function') return fn
      const hit = nobleCache.get(fn)
      if (hit !== undefined) return hit
      const out = cat === 'cipher'
        ? wrapCipherFactory(tracer, fn as (...a: any[]) => any, `${id}.${name}`)
        : wrapFunction(tracer, fn as (...a: any[]) => any, { name: `${id}.${name}`, cat, mode: 'leaf' })
      nobleCache.set(fn, out)
      return out
    },
    nobleObj (id, name, obj, methodsJson) {
      if (obj === null || typeof obj !== 'object') return obj
      const hit = nobleCache.get(obj)
      if (hit !== undefined) return hit
      const out = wrapObjectMethods(tracer, obj as object, `${id}.${name}`, JSON.parse(methodsJson) as Record<string, string>)
      nobleCache.set(obj, out)
      return out
    },
    patchOwnClasses (cat, _file, ns, names) {
      const apply = (): void => {
        for (const n of names.split(',')) {
          if (skipOwnClass(n)) continue
          try {
            stats.patchedMethods += patchClass(tracer, ns[n], { prefix: n, cat: ownClassCat(cat, n), methods: '*' })
          } catch {
            // a class still in its temporal dead zone (import cycle): retried below
            queueMicrotask(() => {
              try {
                stats.patchedMethods += patchClass(tracer, ns[n], { prefix: n, cat: ownClassCat(cat, n), methods: '*' })
              } catch {
                // left unwrapped
              }
            })
          }
        }
      }
      apply()
    },
    patchModule (id, ns) {
      if (id === 'libp2p-registrar') {
        patchRegistrar(tracer, ns.Registrar)
        return
      }
      const set = CLASS_PATCHES[id]
      if (set !== undefined) {
        for (const [cls, patch] of Object.entries(set)) {
          try {
            stats.patchedMethods += patchClass(tracer, ns[cls], patch)
          } catch {
            // left unwrapped
          }
        }
      }
      if (id === 'quereus') patchUdfRegistration(tracer, ns.Database)
    },
    root (kind, rootLabel, name, fn) {
      return tracer.root(kind, rootLabel, tracer.nameId(name, kind), fn, undefined, [])
    },
    stats
  }
  ;(globalThis as { __VT_PROFILER__?: ProfilerGlobal }).__VT_PROFILER__ = g

  installTimerHook(tracer)

  const flushTimer = setInterval(() => {
    tracer.flushUnscoped()
    sink.flush()
  }, FLUSH_MS)
  flushTimer.unref()
  let done = false
  const finish = (): void => {
    if (done) return
    done = true
    tracer.flushUnscoped()
    tracer.meta({ end: { us: tracer.nowUs(), stats: tracer.stats, patchedMethods: stats.patchedMethods, wrappedFunctions: stats.wrappedFunctions, hooks: stats.hooks ?? null } })
    sink.close()
  }
  process.once('exit', finish)
  process.once('beforeExit', () => sink.flush())

  try {
    register(new URL(import.meta.url.endsWith('.ts') ? './loader.ts' : './loader.js', import.meta.url))
    stats.hooks = { redirected: -1, skipped: -1 }
  } catch {
    // no redirect: classes and functions stay unwrapped, roots still record
  }
}

/** Every inbound protocol handler runs as a new `inbound` root named by its reduced protocol id. */
function patchRegistrar (tracer: Tracer, cls: unknown): void {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined || typeof proto.handle !== 'function' || (proto.handle as { __vtprof?: boolean }).__vtprof === true) return
  const original = proto.handle as (protocol: unknown, handler: unknown, opts?: unknown) => unknown
  const patched = function (this: unknown, protocol: unknown, handler: unknown, opts?: unknown) {
    let h = handler
    if (typeof handler === 'function') {
      const nameId = tracer.nameId(`inbound:${protocolShort(protocol)}`, 'inbound')
      h = function (this: unknown, ...args: unknown[]) {
        return tracer.root('inbound', tracer.label, nameId, handler as (...a: unknown[]) => unknown, this, args)
      }
    }
    return Reflect.apply(original, this, [protocol, h, opts])
  }
  ;(patched as { __vtprof?: boolean }).__vtprof = true
  proto.handle = patched
}

/** Scalar SQL functions registered by schema or by createScalarFunction run as `sql.udf` leaves. */
function patchUdfRegistration (tracer: Tracer, cls: unknown): void {
  const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
  if (proto === undefined) return
  const reg = proto.registerFunction as ((schema: unknown) => unknown) | undefined
  if (typeof reg === 'function' && (reg as { __vtprof?: boolean }).__vtprof !== true) {
    const patched = function (this: unknown, schema: unknown) {
      let s = schema
      try {
        const impl = (schema as { implementation?: unknown, name?: unknown } | null)?.implementation
        if (typeof impl === 'function') {
          const name = typeof (schema as { name?: unknown }).name === 'string' ? (schema as { name: string }).name : 'udf'
          s = { ...(schema as object), implementation: wrapFunction(tracer, impl as (...a: any[]) => any, { name: `udf:${name}`, cat: 'sql.udf', mode: 'leaf' }) }
        }
      } catch {
        s = schema
      }
      return Reflect.apply(reg, this, [s])
    }
    ;(patched as { __vtprof?: boolean }).__vtprof = true
    proto.registerFunction = patched
  }
  const csf = proto.createScalarFunction as ((name: unknown, options: unknown, fn: unknown) => unknown) | undefined
  if (typeof csf === 'function' && (csf as { __vtprof?: boolean }).__vtprof !== true) {
    const patched = function (this: unknown, name: unknown, options: unknown, fn: unknown) {
      const f = typeof fn === 'function' ? wrapFunction(tracer, fn as (...a: any[]) => any, { name: `udf:${String(name)}`, cat: 'sql.udf', mode: 'leaf' }) : fn
      return Reflect.apply(csf, this, [name, options, f])
    }
    ;(patched as { __vtprof?: boolean }).__vtprof = true
    proto.createScalarFunction = patched
  }
}

boot()
