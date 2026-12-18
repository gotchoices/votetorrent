// Patches shared by the CLI preload and the on-device profiler: inbound protocol handlers as roots,
// SQL functions as leaves, and timer waits. Portable: no Node builtin, no react-native import.

import { protocolShort } from './catalog.js'
import type { Span, Tracer } from './tracer.js'
import { wrapFunction } from './wrap.js'

/** Timers shorter than this are not recorded as waits. */
export const TIMER_MIN_MS = 20

/**
 * Records a timer that FIRES while its creating span is still open, as a `timer` wait span from
 * scheduling to firing. A cleared timer, or one that fires after its span ended (a race's loser), is
 * not a wait and records nothing. Returns a function that puts the original back.
 */
export function installTimerWaits (tracer: Tracer, globalObj: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): () => void {
  const nameId = tracer.nameId('timer.wait', 'timer')
  const original = globalObj.setTimeout as (...a: unknown[]) => unknown
  if (typeof original !== 'function') return () => {}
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
    if (key === 'name' || key === 'length' || key === 'prototype' || key === 'arguments' || key === 'caller') continue
    const d = Object.getOwnPropertyDescriptor(original, key)
    if (d !== undefined) {
      try {
        Object.defineProperty(patched, key, d)
      } catch {
        // a non-copyable static stays behind
      }
    }
  }
  globalObj.setTimeout = patched
  return () => {
    globalObj.setTimeout = original
  }
}

export function recordTimer (tracer: Tracer, host: Span, nameId: number, t0: number): void {
  tracer.endSpan(tracer.childAt(host, nameId, t0))
}

/** Every inbound protocol handler runs as a new `inbound` root named by its reduced protocol id. */
export function patchRegistrar (tracer: Tracer, cls: unknown): void {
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
export function patchUdfRegistration (tracer: Tracer, cls: unknown): void {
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

/**
 * Times the global encoders and decoders as `codec.*` leaves (P4): JSON.parse / JSON.stringify
 * (`codec.json`), structuredClone (`codec.clone`; on Hermes the polyfill db-core runs on every block
 * it reads or updates), TextEncoder.encode / encodeInto and TextDecoder.decode (`codec.utf8`). Codec
 * leaves are sized, so the histograms carry string and byte lengths in and out. Every wrapper calls
 * the original with the same receiver and arguments and returns its result. Returns a function that
 * puts the originals back. The tracer writes its own records with the JSON.stringify it captured at
 * load, so they are never counted here.
 */
export function installGlobalCodecs (tracer: Tracer, globalObj: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): () => void {
  const restore: Array<() => void> = []
  const swap = (owner: Record<string, unknown> | undefined, key: string, name: string, cat: string): void => {
    if (owner === undefined || owner === null) return
    const d = Object.getOwnPropertyDescriptor(owner, key)
    const fn = d?.value
    if (d === undefined || typeof fn !== 'function' || (d.writable !== true && d.configurable !== true)) return
    try {
      Object.defineProperty(owner, key, { ...d, value: wrapFunction(tracer, fn as (...a: any[]) => any, { name, cat, mode: 'leaf' }) })
      restore.push(() => Object.defineProperty(owner, key, d))
    } catch {
      // left unwrapped
    }
  }
  const json = globalObj.JSON as Record<string, unknown> | undefined
  swap(json, 'parse', 'JSON.parse', 'codec.json')
  swap(json, 'stringify', 'JSON.stringify', 'codec.json')
  swap(globalObj, 'structuredClone', 'structuredClone', 'codec.clone')
  const te = (globalObj.TextEncoder as { prototype?: Record<string, unknown> } | undefined)?.prototype
  swap(te, 'encode', 'TextEncoder.encode', 'codec.utf8')
  swap(te, 'encodeInto', 'TextEncoder.encodeInto', 'codec.utf8')
  const td = (globalObj.TextDecoder as { prototype?: Record<string, unknown> } | undefined)?.prototype
  swap(td, 'decode', 'TextDecoder.decode', 'codec.utf8')
  return () => {
    for (const r of restore.reverse()) {
      try {
        r()
      } catch {
        // best effort
      }
    }
  }
}

/**
 * Times waiting for one of db-core's `Latches` (P13): the static `Latches.acquire(key)` resolves once
 * the lock is held, so its span is exactly the time queued behind the holder, in the `sync.lock`
 * category. Callers look `acquire` up on the class at call time, so replacing the static reaches every
 * caller. The key (a block id) is never recorded. Returns 1 when patched, 0 when not.
 */
export function patchLatches (tracer: Tracer, Latches: unknown): number {
  if (typeof Latches !== 'function') return 0
  const d = Object.getOwnPropertyDescriptor(Latches, 'acquire')
  if (d === undefined || typeof d.value !== 'function' || (d.writable !== true && d.configurable !== true)) return 0
  try {
    Object.defineProperty(Latches, 'acquire', { ...d, value: wrapFunction(tracer, d.value as (...a: any[]) => any, { name: 'Latches.acquire', cat: 'sync.lock' }) })
    return 1
  } catch {
    return 0
  }
}
