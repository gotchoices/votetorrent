// The async-context store for Hermes, where there is no AsyncLocalStorage. It carries the open span
// across every continuation the bundle can create:
//   - Promise.prototype.then: Metro's Babel preset compiles every async function to a generator driven
//     by `Promise.resolve(x).then(next, throw)`, so each `await` resumes through a patched `then`;
//     catch/finally, Promise.all/race/any/allSettled and `for await` all call `then` too.
//   - setTimeout / setInterval / setImmediate / queueMicrotask / requestAnimationFrame callbacks.
// A callback runs with the span that was open when it was registered, and the previous value is put
// back when it returns, so nothing leaks into unrelated work.
//
// It changes no behaviour: every patched function calls the original with the same receiver and
// arguments and returns its result. With no span open, the originals run untouched (no wrapper).
// Under Node it is only correct for code compiled the same way (native `await` bypasses `then`): the
// tests run Babel-compiled fixtures through it.
//
// Portable: no Node builtin, no react-native import.

import type { Span, SpanStore } from './tracer.js'

type AnyFn = (...a: unknown[]) => unknown

export interface PromiseContextStats {
  /** `then` calls that carried a span. */
  thens: number
  /** Timer and microtask callbacks that carried a span. */
  timers: number
}

export interface PromiseContextStore extends SpanStore {
  readonly stats: PromiseContextStats
  /**
   * Called with the span each carried `then` or timer callback belongs to (the tracer counts them per
   * step, so the report can charge each step the context-carrying cost the calibration measured).
   */
  onCarry?: (ctx: Span) => void
  /** Puts every patched function back. */
  uninstall (): void
}

const INSTALLED = Symbol.for('vt.profiler.promiseContext')

/**
 * Installs the store on `globalObj` (globalThis on a device). Installing twice returns the first store:
 * two stores would each restore the other's value.
 */
export function installPromiseContext (globalObj: Record<string, unknown> = globalThis as unknown as Record<string, unknown>): PromiseContextStore {
  const existing = globalObj[INSTALLED as unknown as string] as PromiseContextStore | undefined
  if (existing !== undefined) return existing

  let current: Span | undefined
  const stats: PromiseContextStats = { thens: 0, timers: 0 }

  const bind = (cb: unknown, ctx: Span): unknown => {
    if (typeof cb !== 'function') return cb
    return function (this: unknown, ...args: unknown[]) {
      const prev = current
      current = ctx
      try {
        return Reflect.apply(cb as AnyFn, this, args)
      } finally {
        current = prev
      }
    }
  }

  const restore: Array<() => void> = []
  let store: PromiseContextStore | undefined
  const carry = (ctx: Span): void => {
    const f = store?.onCarry
    if (f === undefined) return
    try {
      f(ctx)
    } catch {
      // a counting failure never changes the call
    }
  }

  const PromiseCtor = globalObj.Promise as PromiseConstructor | undefined
  const proto = PromiseCtor?.prototype as unknown as Record<string, unknown> | undefined
  const originalThen = proto?.then as AnyFn | undefined
  if (proto !== undefined && typeof originalThen === 'function') {
    const patchedThen = function (this: unknown, onFulfilled?: unknown, onRejected?: unknown) {
      const ctx = current
      if (ctx === undefined) return Reflect.apply(originalThen, this, [onFulfilled, onRejected])
      stats.thens++
      carry(ctx)
      return Reflect.apply(originalThen, this, [bind(onFulfilled, ctx), bind(onRejected, ctx)])
    }
    Object.defineProperty(patchedThen, 'name', { value: 'then', configurable: true })
    const d = Object.getOwnPropertyDescriptor(proto, 'then')
    Object.defineProperty(proto, 'then', { ...(d ?? { writable: true, configurable: true, enumerable: false }), value: patchedThen })
    restore.push(() => {
      Object.defineProperty(proto, 'then', { ...(d ?? { writable: true, configurable: true, enumerable: false }), value: originalThen })
    })
  }

  // timer-like schedulers: the callback is argument 0
  for (const name of ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'requestAnimationFrame', 'requestIdleCallback']) {
    const original = globalObj[name]
    if (typeof original !== 'function') continue
    const patched = function (this: unknown, cb: unknown, ...rest: unknown[]) {
      const ctx = current
      if (ctx === undefined || typeof cb !== 'function') return Reflect.apply(original as AnyFn, this, [cb, ...rest])
      stats.timers++
      carry(ctx)
      return Reflect.apply(original as AnyFn, this, [bind(cb, ctx), ...rest])
    }
    Object.defineProperty(patched, 'name', { value: name, configurable: true })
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
    globalObj[name] = patched
    restore.push(() => {
      globalObj[name] = original
    })
  }

  store = {
    stats,
    getStore: () => current,
    run<R> (span: Span, fn: () => R): R {
      const prev = current
      current = span
      try {
        return fn()
      } finally {
        current = prev
      }
    },
    uninstall () {
      for (const r of restore.reverse()) r()
      delete globalObj[INSTALLED as unknown as string]
    }
  }
  Object.defineProperty(globalObj, INSTALLED, { value: store, configurable: true, enumerable: false })
  return store as PromiseContextStore
}
