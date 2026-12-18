// The on-device profiler: the CLI's span tracer, run inside a phone app (Hermes). The app's profiler
// entry hands it the library namespaces it already bundles, a sink that writes the trace file, a clock
// and the unwrapped native SHA-256; this installs:
//   - the Promise-chain async-context store (promise-context.ts), in place of AsyncLocalStorage
//   - the CLI's class patch sets on optimystic, cadre-core, quereus and libp2p, plus our own classes
//   - step roots: each user-facing step (join, register, vote send, key release...) is a `verb` root
//     named `<role>.<step>`, so `vt profile report` and the device report treat it like a CLI verb
//   - inbound protocol handlers as `inbound` roots, SQL functions as leaves, timer waits
//   - a runtime sampler: every second a `["x", tUs, {...}]` record of GC time and count, JS-thread
//     stall time (event-loop lag past 50 ms), the longest stall and the heap size
//
// The trace holds names, categories, timestamps, counts, 8-hex join keys and 8-character peer
// suffixes only, exactly like the CLI's: no argument, result or error text is ever read.
//
// Portable: no Node builtin, no react-native import (the workflows purity guard checks). Everything
// the platform owns is injected.

import { calibrateSync, calibrateThen } from './calibrate.js'
import { classPatches, makeJoinKey, ownClassCat, skipOwnClass } from './catalog.js'
import { installGlobalCodecs, installTimerWaits, patchLatches, patchRegistrar, patchUdfRegistration } from './patches.js'
import { installPromiseContext, type PromiseContextStore } from './promise-context.js'
import { patchConnectionAccept, patchConnectionOpen, patchRelayReservations, patchServerConnect, patchServerReservations, patchServerReserveGate, recordRelayOrder, wrapHomecomingPort, type HomecomingPortLike, type HomecomingProfile } from './relays.js'
import { Tracer, type Span, type TracerSink } from './tracer.js'
import { WRAPPED, isWrapped, patchClass, wrapFunction, wrapObjectMethods, wrapCipherFactory } from './wrap.js'

type AnyFn = (...a: any[]) => any

/** Event-loop lag past this counts as a JS-thread stall. */
export const STALL_THRESHOLD_MS = 50
/** The lag probe's period. */
export const LAG_PROBE_MS = 100
/** The runtime sampler's period. */
export const METRICS_PERIOD_MS = 1000

export interface DeviceSink extends TracerSink {
  /** Writes whatever is buffered (called every second and on stop). */
  flush (): void
}

/**
 * A user-facing step: calls to `cls.prototype[method]` of the class module `module` exports run as
 * the `<role>.<step>` root (or as a span of an open step). `module` is a patch-set id, or `engine` /
 * `workflow` for our own packages.
 */
export interface StepRule {
  module: string
  cls: string
  method: string
  step: string
}

/** Where a module that loads before the profiler leaves its namespace: drained at install. */
export const PENDING_KEY = '__VT_PROFILER_PENDING__'

const OWN_CATS: Record<string, string> = { engine: 'engine', workflow: 'workflow', core: 'core', app: 'app' }

export interface DeviceProfilerOptions {
  /** The device's run label: `redmi`, `iphone13`, `a08`, `emu1`. [a-z0-9-]{1,32}. */
  label: string
  /** `voter` or `authority`. */
  role: string
  sink: DeviceSink
  /** Monotonic µs (performance.now() * 1000). */
  nowUs: () => number
  /** Wall-clock ms (Date.now). */
  epochMs: () => number
  /** SHA-256 of a UTF-8 string, as hex: the UNWRAPPED native hash. */
  sha256Hex: (text: string) => string
  /**
   * Module namespaces known at install time, by patch-set id ('db-core', 'db-p2p', 'quereus',
   * 'quereus-plugin-optimystic', 'cadre-core', 'libp2p-node', 'libp2p-registrar') or own-package id
   * ('engine', 'workflow', 'core'). On a device the bundle hands each one over as it loads instead,
   * through `patchModule` (the Metro transformer appends that call to the module).
   */
  modules?: Record<string, Record<string, unknown> | undefined>
  steps?: StepRule[]
  /** Facts about the device for the report: model, os, build type, engine. Short strings only. */
  device?: Record<string, string | number | boolean>
  /** HermesInternal.getInstrumentedStats, when present. */
  runtimeStats?: () => Record<string, unknown> | undefined
  /** The global object (tests pass their own). */
  globalObj?: Record<string, unknown>
  /**
   * Measure the profiler's own per-call cost at install and write it as the `c` record (default
   * true). The synchronous part runs during install (its duration is in the record as calUs); the
   * `then` part runs on the next microtasks.
   */
  calibrate?: boolean
  /** Time JSON, structuredClone and TextEncoder/TextDecoder as codec leaves (default true). */
  codecs?: boolean
}

export interface DeviceProfiler {
  readonly tracer: Tracer
  readonly label: string
  /** Runs `fn` as the `<role>.<step>` root (for a step that is not one engine call); inside an open step, as its span. */
  step<T> (step: string, fn: () => T): T
  /** Starts a step that ends when `end` is called (a step the UI drives across several calls). */
  begin (step: string): { end (): void }
  /** Spins 30 ms under a fixed function name and records it: aligns a CPU profile taken now. */
  anchor (): void
  /** Writes buffered records. */
  flush (): void
  /** Ends sampling, writes the end record, flushes; the patches stay (they are harmless). */
  stop (): void
  /** Counters for the logcat summary line. */
  summary (): Record<string, number>
  /** Wraps an object's methods as crypto leaves (a native crypto shim installed after boot). */
  wrapLeaves<T extends object> (obj: T, prefix: string, methods: Record<string, string>): T
  /** Wraps a cipher factory: the returned cipher's encrypt/decrypt become crypto.encrypt / crypto.decrypt leaves. */
  wrapCipher<F extends (...a: any[]) => any> (factory: F, name: string, kind?: string): F
  /** Wraps one function as a leaf of `cat`. */
  wrapLeaf<F extends (...a: any[]) => any> (fn: F, name: string, cat: string): F
  /** Runs `fn` as a leaf of `cat` now (the lazy noble wrappers call this); `name` names it in the histograms. */
  leaf<T> (cat: string, fn: (...a: any[]) => T, self: unknown, args: ArrayLike<unknown>, name?: string): T
  /** Patches a module namespace by id, once per namespace: step rules first, then class patches. */
  patchModule (id: string, ns: Record<string, unknown>): void
  /** Records the order this node tries its relays in, and how many from the front it uses (workflows cadre-node-options calls it). */
  relayOrder (relays: readonly unknown[], used?: number): void
  /** Wraps the relay homecoming loop's port so its probes, releases, moves and fallbacks are timed (workflows relay-homecoming calls it); undefined leaves the loop as it is. */
  relayHomecoming<P extends HomecomingPortLike> (port: P, relays: readonly unknown[], fanout?: number): HomecomingProfile<P> | undefined
}

const LABEL_RE = /^[a-z0-9-]{1,32}$/
const STEP_RE = /^[a-z0-9][a-z0-9 .-]{0,60}$/

/** A busy spin with a fixed name: the report finds it in the CPU profile to align the clocks. */
function __vtprof_anchor_spin (nowUs: () => number, ms: number): void {
  const end = nowUs() + ms * 1000
  let x = 0
  while (nowUs() < end) x++
  if (x < 0) throw new Error('unreachable')
}

function safeDevice (d: Record<string, unknown> | undefined): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  if (d === undefined) return out
  for (const [k, v] of Object.entries(d)) {
    if (!/^[a-zA-Z0-9_]{1,32}$/.test(k)) continue
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    else if (typeof v === 'boolean') out[k] = v
    else if (typeof v === 'string') out[k] = v.replace(/[^A-Za-z0-9 ._()/+-]/g, '_').slice(0, 64)
  }
  return out
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export function installDeviceProfiler (opts: DeviceProfilerOptions): DeviceProfiler {
  const g = opts.globalObj ?? (globalThis as unknown as Record<string, unknown>)
  const existing = g.__VT_PROFILER__ as DeviceProfiler | undefined
  if (existing !== undefined && typeof existing.step === 'function') return existing

  const label = LABEL_RE.test(opts.label) ? opts.label : 'device'
  const role = /^[a-z]{1,16}$/.test(opts.role) ? opts.role : 'app'
  // timers captured BEFORE the context store patches them: the sampler never carries a span
  const rawSetInterval = g.setInterval as (cb: () => void, ms: number) => unknown
  const rawClearInterval = g.clearInterval as (h: unknown) => void

  const store: PromiseContextStore = installPromiseContext(g)
  const tracer = new Tracer({ sink: opts.sink, label, nowUs: opts.nowUs, store })
  store.onCarry = (ctx) => tracer.carry(ctx)
  const startUs = opts.nowUs()
  tracer.meta({ v: 2, label, pid: 0, role, startUs, epochMs: opts.epochMs(), foldUs: 50, platform: 'hermes', device: safeDevice(opts.device) })

  const joinKey = makeJoinKey(opts.sha256Hex)
  const patches = classPatches(joinKey)
  const counts = { patchedMethods: 0, stepRules: 0, stepsMissing: 0, modules: 0 }

  const safeStep = (step: string): string => `${role}.${STEP_RE.test(step) ? step : 'step'}`
  const stepName = (step: string): number => tracer.nameId(safeStep(step), 'verb')
  const nestedName = (step: string): number => tracer.nameId(safeStep(step), 'workflow')
  /**
   * A step rule's wrapper. Called inside an OPEN step (a `verb` root that has not ended), it is a
   * span of that step, so a step that is part of a bigger one (the pool run inside a vote send) adds
   * detail instead of splitting the time off. Anywhere else (nothing open, or a context inherited
   * from boot or a background loop) it starts its own step.
   */
  const stepWrapper = (fn: AnyFn, step: string): AnyFn => {
    const rootId = stepName(step)
    const spanId = nestedName(step)
    const wrapped = function (this: unknown, ...args: unknown[]) {
      const cur = tracer.current()
      const inStep = cur !== undefined && cur.root.kind === 'verb' && cur.root.end < 0
      return inStep ? tracer.span(spanId, fn, this, args) : tracer.root('verb', label, rootId, fn, this, args)
    }
    try {
      Object.defineProperty(wrapped, 'name', { value: fn.name, configurable: true })
      Object.defineProperty(wrapped, 'length', { value: fn.length, configurable: true })
      Object.defineProperty(wrapped, WRAPPED, { value: true })
    } catch {
      // metadata is best effort
    }
    return wrapped
  }
  // started libp2p nodes, for the open-connection count in the runtime sample (P5)
  const nodes: Array<{ getConnections?: () => unknown[], status?: string }> = []
  const trackNodes = (cls: unknown): void => {
    const proto = (cls as { prototype?: Record<string, unknown> } | undefined)?.prototype
    const start = proto?.start
    if (proto === undefined || typeof start !== 'function' || (start as { __vtnodes?: boolean }).__vtnodes === true) return
    const patched = function (this: unknown, ...args: unknown[]) {
      try {
        if (!nodes.includes(this as never) && nodes.length < 8) nodes.push(this as never)
      } catch {
        // counting is best effort
      }
      return Reflect.apply(start as AnyFn, this, args)
    }
    ;(patched as { __vtnodes?: boolean }).__vtnodes = true
    try {
      Object.defineProperty(patched, 'name', { value: (start as AnyFn).name, configurable: true })
      proto.start = patched
    } catch {
      // left untracked
    }
  }
  const openConnections = (): number | undefined => {
    let total = 0
    let seen = false
    for (const n of nodes) {
      try {
        if (n.status !== undefined && n.status !== 'started') continue
        const list = n.getConnections?.()
        if (Array.isArray(list)) {
          total += list.length
          seen = true
        }
      } catch {
        // a stopping node is skipped
      }
    }
    return seen ? total : undefined
  }
  const patchedNs = new WeakSet<object>()
  const stepsByModule = new Map<string, StepRule[]>()
  for (const r of opts.steps ?? []) {
    const list = stepsByModule.get(r.module) ?? []
    list.push(r)
    stepsByModule.set(r.module, list)
  }
  const patchModule = (id: string, ns: Record<string, unknown> | undefined): void => {
    if (ns === undefined || ns === null || typeof ns !== 'object' || patchedNs.has(ns)) return
    patchedNs.add(ns)
    counts.modules++
    // steps first: a step method must become a root, not an ordinary span of its class's '*' patch
    for (const r of stepsByModule.get(id) ?? []) {
      const proto = (ns[r.cls] as { prototype?: Record<string, unknown> } | undefined)?.prototype
      const d = proto === undefined ? undefined : Object.getOwnPropertyDescriptor(proto, r.method)
      if (proto === undefined || d === undefined || typeof d.value !== 'function' || isWrapped(d.value)) {
        counts.stepsMissing++
        continue
      }
      try {
        Object.defineProperty(proto, r.method, { ...d, value: stepWrapper(d.value as AnyFn, r.step) })
        counts.stepRules++
      } catch {
        counts.stepsMissing++
      }
    }
    if (id === 'libp2p-registrar') {
      patchRegistrar(tracer, ns.Registrar)
      return
    }
    if (id === 'relay-client') {
      counts.patchedMethods += patchRelayReservations(tracer, joinKey, ns.ReservationStore)
      return
    }
    if (id === 'relay-server-store') {
      counts.patchedMethods += patchServerReservations(tracer, joinKey, ns.ReservationStore)
      return
    }
    if (id === 'relay-server') {
      counts.patchedMethods += patchServerConnect(tracer, joinKey, ns.CircuitRelayServer)
      counts.patchedMethods += patchServerReserveGate(tracer, joinKey, ns.CircuitRelayServer)
      return
    }
    if (id === 'libp2p-connmgr') {
      counts.patchedMethods += patchConnectionAccept(tracer, ns.DefaultConnectionManager)
      counts.patchedMethods += patchConnectionOpen(tracer, joinKey, ns.DefaultConnectionManager)
      return
    }
    const own = OWN_CATS[id]
    if (own !== undefined) {
      for (const [name, value] of Object.entries(ns)) {
        if (typeof value !== 'function' || !/^[A-Z]/.test(name) || skipOwnClass(name)) continue
        const proto = (value as { prototype?: unknown }).prototype
        if (proto === undefined || proto === null || Object.getOwnPropertyNames(proto).length <= 1) continue
        try {
          counts.patchedMethods += patchClass(tracer, value, { prefix: name, cat: ownClassCat(own, name), methods: '*' })
        } catch {
          // left unwrapped
        }
      }
      return
    }
    for (const [cls, patch] of Object.entries(patches[id] ?? {})) {
      try {
        counts.patchedMethods += patchClass(tracer, ns[cls], patch)
      } catch {
        // left unwrapped
      }
    }
    if (id === 'quereus') patchUdfRegistration(tracer, ns.Database)
    if (id === 'db-core') counts.patchedMethods += patchLatches(tracer, ns.Latches)
    if (id === 'libp2p-node') trackNodes(ns.Libp2p)
  }
  for (const [id, ns] of Object.entries(opts.modules ?? {})) patchModule(id, ns)

  const restoreTimers = installTimerWaits(tracer, g)
  const restoreCodecs = opts.codecs === false ? () => {} : installGlobalCodecs(tracer, g)

  // runtime sampler
  let lastProbe = opts.nowUs()
  let periodStart = lastProbe
  let stallUs = 0
  let maxLagUs = 0
  const readStats = (): { gcUs?: number, gcN?: number, heap?: number } => {
    try {
      const s = opts.runtimeStats?.()
      if (s === undefined || s === null) return {}
      // Hermes reports GC time in seconds
      const gcS = num(s.js_gcTime) ?? num(s.js_gcCPUTime)
      return { gcUs: gcS === undefined ? undefined : Math.round(gcS * 1e6), gcN: num(s.js_numGCs), heap: num(s.js_heapSize) ?? num(s.js_allocatedBytes) }
    } catch {
      return {}
    }
  }
  let prevStats = readStats()
  let probes = 0
  const lagHandle = typeof rawSetInterval === 'function'
    ? rawSetInterval(() => {
      const now = opts.nowUs()
      const lag = now - lastProbe - LAG_PROBE_MS * 1000
      lastProbe = now
      probes++
      if (lag > maxLagUs) maxLagUs = lag
      if (lag > STALL_THRESHOLD_MS * 1000) stallUs += lag
      if (now - periodStart >= METRICS_PERIOD_MS * 1000) {
        const s = readStats()
        const rec: Record<string, number> = { p: now - periodStart, stall: Math.round(stallUs), lag: Math.round(Math.max(0, maxLagUs)) }
        if (s.gcUs !== undefined && prevStats.gcUs !== undefined) rec.gc = Math.max(0, s.gcUs - prevStats.gcUs)
        if (s.gcN !== undefined && prevStats.gcN !== undefined) rec.gcn = Math.max(0, s.gcN - prevStats.gcN)
        if (s.heap !== undefined) rec.heap = s.heap
        const conn = openConnections()
        if (conn !== undefined) rec.conn = conn
        prevStats = s
        tracer.metric(now, rec)
        periodStart = now
        stallUs = 0
        maxLagUs = 0
        tracer.flushUnscoped()
        try {
          opts.sink.flush()
        } catch {
          // a failed write loses lines, never the app
        }
      }
    }, LAG_PROBE_MS)
    : undefined

  const rootNames = new Map<string, number>()
  const rootName = (step: string): number => {
    let id = rootNames.get(step)
    if (id === undefined) {
      id = stepName(step)
      rootNames.set(step, id)
    }
    return id
  }

  let stopped = false
  const api: DeviceProfiler = {
    tracer,
    label,
    step<T> (step: string, fn: () => T): T {
      const cur = tracer.current()
      if (cur !== undefined && cur.root.kind === 'verb' && cur.root.end < 0) return tracer.span(nestedName(step), fn, undefined, [])
      return tracer.root('verb', label, rootName(step), fn, undefined, [])
    },
    begin (step: string) {
      const root: Span = tracer.startRoot('verb', label, rootName(step))
      return { end: () => tracer.endSpan(root) }
    },
    anchor () {
      const a0 = opts.nowUs()
      __vtprof_anchor_spin(opts.nowUs, 30)
      const a1 = opts.nowUs()
      tracer.meta({ anchor: { fn: '__vtprof_anchor_spin', t0: a0, t1: a1 } })
      opts.sink.flush()
    },
    flush () {
      tracer.flushUnscoped(true)
      opts.sink.flush()
    },
    stop () {
      if (stopped) return
      stopped = true
      if (lagHandle !== undefined && typeof rawClearInterval === 'function') rawClearInterval(lagHandle)
      restoreTimers()
      restoreCodecs()
      tracer.flushUnscoped(true)
      tracer.meta({ end: { us: opts.nowUs(), stats: tracer.stats, patchedMethods: counts.patchedMethods, steps: counts.stepRules, probes, contextThens: store.stats.thens, contextTimers: store.stats.timers } })
      opts.sink.flush()
    },
    summary () {
      return { ...tracer.stats, ...counts, probes, contextThens: store.stats.thens }
    },
    wrapLeaves (obj, prefix, methods) {
      return wrapObjectMethods(tracer, obj, prefix, methods)
    },
    wrapCipher (factory, name, kind) {
      return wrapCipherFactory(tracer, factory, name, kind)
    },
    wrapLeaf (fn, name, cat) {
      return wrapFunction(tracer, fn, { name, cat, mode: 'leaf' })
    },
    leaf (cat, fn, self, args, name) {
      return tracer.leaf(cat, fn, self, args, typeof name === 'string' ? tracer.nameId(name, cat) : 0)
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
    patchModule (id, ns) {
      try {
        patchModule(id, ns)
      } catch {
        // a module left unpatched never breaks its load
      }
    }
  }
  g.__VT_PROFILER__ = api
  if (opts.calibrate !== false) {
    try {
      const sync = calibrateSync({ nowUs: opts.nowUs })
      tracer.calibration(sync)
      // the then part runs on later microtasks; its record follows (the report merges `c` records)
      calibrateThen(store, opts.nowUs).then((t) => {
        tracer.calibration(t)
      }, () => undefined)
    } catch {
      // no calibration: the report says the overhead is unavailable
    }
  }
  // modules that loaded before the profiler
  const pending = g[PENDING_KEY]
  if (Array.isArray(pending)) {
    for (const item of pending as Array<[string, Record<string, unknown>]>) api.patchModule(item[0], item[1])
    delete g[PENDING_KEY]
  }
  return api
}
