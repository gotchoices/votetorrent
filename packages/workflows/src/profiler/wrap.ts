// Wrappers that put a function, a class's methods or an object's methods under the tracer. Every
// wrapper calls the original with the same `this` and arguments and hands back the original's result
// (a promise or async iterator is observed, never replaced by a different value); a failure inside the
// tracer is swallowed so it can never change product behaviour.

import type { Span, Tracer } from './tracer.js'

export const WRAPPED = Symbol.for('vt.profiler.wrapped')

export type WrapMode = 'span' | 'leaf' | 'root'

export interface WrapSpec {
  /** The span name. */
  name: string
  cat: string
  mode?: WrapMode
  /** For mode 'root'. */
  rootKind?: 'verb' | 'inbound' | 'boot' | 'bg'
  /** Called with the span and the call's arguments, to attach a join key. Must not throw (it is guarded). */
  onSpan?: (tracer: Tracer, span: Span, self: unknown, args: ArrayLike<unknown>) => void
}

export function isWrapped (fn: unknown): boolean {
  return typeof fn === 'function' && (fn as unknown as Record<symbol, unknown>)[WRAPPED] === true
}

/** A plain-function wrapper keeping name and length; static properties are copied (noble's sha256.create...). */
export function wrapFunction<F extends (...a: any[]) => any> (tracer: Tracer, fn: F, spec: WrapSpec): F {
  if (typeof fn !== 'function' || isWrapped(fn)) return fn
  const mode = spec.mode ?? 'span'
  const nameId = tracer.nameId(spec.name, spec.cat)
  const cat = spec.cat
  const onSpan = spec.onSpan
  const hook = onSpan === undefined ? undefined : (s: Span, self: unknown, args: ArrayLike<unknown>) => onSpan(tracer, s, self, args)
  let wrapped: F
  if (mode === 'leaf') {
    wrapped = function (this: unknown, ...args: unknown[]) {
      return tracer.leaf(cat, fn, this, args, nameId)
    } as F
  } else if (mode === 'root') {
    const kind = spec.rootKind ?? 'inbound'
    wrapped = function (this: unknown, ...args: unknown[]) {
      return tracer.root(kind, tracer.label, nameId, fn, this, args, hook === undefined ? undefined : (s) => hook(s, this, args))
    } as F
  } else {
    wrapped = function (this: unknown, ...args: unknown[]) {
      return tracer.span(nameId, fn, this, args, hook === undefined ? undefined : (s) => hook(s, this, args))
    } as F
  }
  try {
    Object.defineProperty(wrapped, 'name', { value: fn.name, configurable: true })
    Object.defineProperty(wrapped, 'length', { value: fn.length, configurable: true })
    for (const key of Reflect.ownKeys(fn)) {
      if (key === 'name' || key === 'length' || key === 'prototype' || key === 'arguments' || key === 'caller') continue
      const d = Object.getOwnPropertyDescriptor(fn, key)
      if (d !== undefined) Object.defineProperty(wrapped, key, d)
    }
    if (fn.prototype !== undefined) (wrapped as { prototype: unknown }).prototype = fn.prototype
    Object.defineProperty(wrapped, WRAPPED, { value: true })
  } catch {
    // metadata is best effort
  }
  return wrapped
}

export interface ClassPatch {
  /** The span name prefix, e.g. `ElectionEngine`. */
  prefix: string
  cat: string
  /** Own prototype methods to wrap; '*' = every own method. */
  methods: '*' | readonly string[]
  /** Methods never wrapped under '*'. */
  skip?: readonly string[]
  /** Per-method overrides (category, mode, join key). */
  per?: Record<string, Partial<WrapSpec>>
}

/** The own prototype methods of a class that '*' would wrap: no constructor, getters or setters. */
export function ownMethodNames (proto: object): string[] {
  const out: string[] = []
  for (const key of Object.getOwnPropertyNames(proto)) {
    if (key === 'constructor') continue
    const d = Object.getOwnPropertyDescriptor(proto, key)
    if (d === undefined || typeof d.value !== 'function' || d.get !== undefined || d.set !== undefined) continue
    if (d.writable !== true && d.configurable !== true) continue
    out.push(key)
  }
  return out
}

/** Wraps a class's prototype methods in place; returns the count wrapped. Generators are wrapped as iterator spans. */
export function patchClass (tracer: Tracer, cls: unknown, patch: ClassPatch): number {
  if (typeof cls !== 'function') return 0
  const proto = (cls as { prototype?: object }).prototype
  if (proto === undefined || proto === null || Object.isFrozen(proto)) return 0
  const names = patch.methods === '*' ? ownMethodNames(proto) : patch.methods.filter((m) => Object.prototype.hasOwnProperty.call(proto, m))
  let count = 0
  for (const method of names) {
    if (patch.skip?.includes(method)) continue
    const d = Object.getOwnPropertyDescriptor(proto, method)
    if (d === undefined || typeof d.value !== 'function' || isWrapped(d.value)) continue
    const over = patch.per?.[method] ?? {}
    const spec: WrapSpec = { name: `${patch.prefix}.${method}`, cat: over.cat ?? patch.cat, ...over } as WrapSpec
    spec.name = over.name ?? `${patch.prefix}.${method}`
    try {
      Object.defineProperty(proto, method, { ...d, value: wrapFunction(tracer, d.value, spec) })
      count++
    } catch {
      // a non-writable method stays unwrapped
    }
  }
  return count
}

/**
 * A shallow copy of a (possibly frozen) object whose listed methods are wrapped: every other own
 * property, enumerable or not, is copied as is. Used for noble's frozen curve objects.
 */
export function wrapObjectMethods<T extends object> (tracer: Tracer, obj: T, prefix: string, methods: Record<string, string>, mode: WrapMode = 'leaf'): T {
  if (obj === null || typeof obj !== 'object') return obj
  const copy = Object.create(Object.getPrototypeOf(obj)) as Record<string | symbol, unknown>
  for (const key of Reflect.ownKeys(obj)) {
    const d = Object.getOwnPropertyDescriptor(obj, key)
    if (d === undefined) continue
    const cat = typeof key === 'string' ? methods[key] : undefined
    if (cat !== undefined && typeof d.value === 'function') {
      Object.defineProperty(copy, key, { ...d, value: wrapFunction(tracer, d.value as (...a: any[]) => any, { name: `${prefix}.${String(key)}`, cat, mode }) })
    } else {
      Object.defineProperty(copy, key, d)
    }
  }
  return copy as T
}

/**
 * Wraps a cipher factory (noble's gcm, chacha20poly1305): the factory itself is untouched, and the
 * cipher object it returns has its encrypt/decrypt wrapped as leaves (crypto.encrypt / crypto.decrypt, with a
 * `.<kind>` suffix when given: the device profiler marks data ciphers `data`, apart from the Noise link).
 */
export function wrapCipherFactory<F extends (...a: any[]) => any> (tracer: Tracer, factory: F, prefix: string, kind?: string): F {
  const suffix = kind === undefined || !/^[a-z]{1,12}$/.test(kind) ? '' : `.${kind}`
  if (typeof factory !== 'function' || isWrapped(factory)) return factory
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const cipher = Reflect.apply(factory, this, args) as Record<string, unknown>
    try {
      if (cipher !== null && typeof cipher === 'object' && !Object.isFrozen(cipher)) {
        for (const m of ['encrypt', 'decrypt']) {
          const f = cipher[m]
          if (typeof f === 'function') cipher[m] = wrapFunction(tracer, f as (...a: any[]) => any, { name: `${prefix}.${m}`, cat: m === 'encrypt' ? `crypto.encrypt${suffix}` : `crypto.decrypt${suffix}`, mode: 'leaf' })
        }
      }
    } catch {
      // best effort
    }
    return cipher
  } as F
  try {
    for (const key of Reflect.ownKeys(factory)) {
      if (key === 'prototype' || key === 'arguments' || key === 'caller') continue
      const d = Object.getOwnPropertyDescriptor(factory, key)
      if (d !== undefined) Object.defineProperty(wrapped, key, d)
    }
    Object.defineProperty(wrapped, WRAPPED, { value: true })
  } catch {
    // metadata is best effort
  }
  return wrapped
}
