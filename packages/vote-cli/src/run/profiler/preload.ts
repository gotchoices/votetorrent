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
import { TIMER_MIN_MS, calibrateSync, installGlobalCodecs, installTimerWaits, patchConnectionAccept, patchConnectionOpen, patchLatches, patchRegistrar, patchRelayReservations, patchServerConnect, patchServerReservations, patchServerReserveGate, patchUdfRegistration, recordRelayOrder, recordTimer, wrapHomecomingPort, type HomecomingPortLike, type HomecomingProfile } from '@votetorrent/workflows/profiler'
import { CLASS_PATCHES, joinKey, ownClassCat, skipOwnClass } from './catalog.js'
import type { HookStats } from './module-hooks.js'
import { Tracer } from './tracer.js'
import { patchClass, wrapCipherFactory, wrapFunction, wrapObjectMethods } from './wrap.js'

applyDaemonEnv()

export { TIMER_MIN_MS }
const FLUSH_BYTES = 256 * 1024
const FLUSH_MS = 1000

export interface ProfilerGlobal {
  tracer: Tracer
  call (cat: string, name: string, fn: unknown, self: unknown, args: unknown[]): unknown
  nobleFn (id: string, name: string, fn: unknown, cat: string): unknown
  nobleObj (id: string, name: string, obj: unknown, methodsJson: string): unknown
  patchOwnClasses (cat: string, file: string, ns: Record<string, unknown>, names: string): void
  patchModule (id: string, ns: Record<string, unknown>): void
  /** Records the order this node tries its relays in, and how many from the front it uses (workflows cadre-node-options calls it). */
  relayOrder (relays: readonly unknown[], used?: number): void
  /** Wraps the relay homecoming loop's port so its probes, releases, moves and fallbacks are timed (workflows relay-homecoming calls it); undefined leaves the loop as it is. */
  relayHomecoming<P extends HomecomingPortLike> (port: P, relays: readonly unknown[], fanout?: number): HomecomingProfile<P> | undefined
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

/** The shared setTimeout wait hook, plus Node's timers/promises: `await setTimeout(ms)` in an open span is a wait too. */
export function installTimerHook (tracer: Tracer): void {
  installTimerWaits(tracer)
  const nameId = tracer.nameId('timer.wait', 'timer')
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


function boot (): void {
  const dir = process.env.VT_PROF_DIR
  if (dir === undefined || dir.length === 0) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const label = /^[a-z0-9-]{1,32}$/.test(process.env.VT_PROF_LABEL ?? '') ? process.env.VT_PROF_LABEL as string : 'daemon'
  const sink = createSink(join(dir, `${label}-${process.pid}.trace.jsonl`))
  const tracer = new Tracer({ sink, label })
  const hr0 = tracer.nowUs()
  tracer.meta({ v: 2, label, pid: process.pid, role: process.env.VT_PROF_ROLE ?? '', node: process.version, startUs: hr0, epochMs: Date.now(), foldUs: 50, timerMinMs: TIMER_MIN_MS })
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
      if (id === 'relay-client') {
        stats.patchedMethods += patchRelayReservations(tracer, joinKey, ns.ReservationStore)
        return
      }
      if (id === 'relay-server-store') {
        stats.patchedMethods += patchServerReservations(tracer, joinKey, ns.ReservationStore)
        return
      }
      if (id === 'relay-server') {
        stats.patchedMethods += patchServerConnect(tracer, joinKey, ns.CircuitRelayServer)
        stats.patchedMethods += patchServerReserveGate(tracer, joinKey, ns.CircuitRelayServer)
        return
      }
      if (id === 'libp2p-connmgr') {
        stats.patchedMethods += patchConnectionAccept(tracer, ns.DefaultConnectionManager)
      stats.patchedMethods += patchConnectionOpen(tracer, joinKey, ns.DefaultConnectionManager)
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
      if (id === 'db-core') stats.patchedMethods += patchLatches(tracer, ns.Latches)
    },
    relayOrder (relays, used) {
      try {
        recordRelayOrder(tracer, joinKey, relays, used)
      } catch {
        // never changes the node's options
      }
    },
    relayHomecoming (port, relays, fanout) {
      try {
        return wrapHomecomingPort(tracer, joinKey, port, relays, fanout)
      } catch {
        // the loop keeps its own port
        return undefined
      }
    },
    root (kind, rootLabel, name, fn) {
      return tracer.root(kind, rootLabel, tracer.nameId(name, kind), fn, undefined, [])
    },
    stats
  }
  ;(globalThis as { __VT_PROFILER__?: ProfilerGlobal }).__VT_PROFILER__ = g

  installTimerHook(tracer)
  // JSON, structuredClone and TextEncoder/TextDecoder as codec leaves, as on the phones (P4); the
  // tracer writes with the JSON.stringify it captured at load, and the sink writes strings directly
  installGlobalCodecs(tracer)
  try {
    // the profiler's own per-call cost on this machine (the report's overhead estimate); the
    // AsyncLocalStorage context cost has no hook to time, so the report marks it unavailable on host
    tracer.calibration(calibrateSync({ nowUs: tracer.nowUs }))
  } catch {
    // no calibration: the report says the overhead is unavailable
  }

  const flushTimer = setInterval(() => {
    tracer.flushUnscoped()
    sink.flush()
  }, FLUSH_MS)
  flushTimer.unref()
  let done = false
  const finish = (): void => {
    if (done) return
    done = true
    tracer.flushUnscoped(true)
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

boot()
