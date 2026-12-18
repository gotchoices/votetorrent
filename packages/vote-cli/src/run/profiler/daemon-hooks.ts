// The two places the daemon hands work to the profiler when `vt run --profile` loaded its preload:
// each ctl verb runs as a `verb` root and each peer's boot as a `boot` root. Without the preload both
// are the identity, so a daemon started without --profile runs exactly the code it always ran.

import type { VerbRegistry } from '../../ctl/verb-registry.js'

interface ProfilerRoots {
  root<T> (kind: 'verb' | 'boot', label: string, name: string, fn: () => T): T
}

function profiler (): ProfilerRoots | undefined {
  return (globalThis as { __VT_PROFILER__?: ProfilerRoots }).__VT_PROFILER__
}

/** The registry, with every handler run as a `verb` root named `<role>.<verb>` under the peer's label. */
export function profiledRegistry<C> (registry: VerbRegistry<C>, role: string, label: string): VerbRegistry<C> {
  const p = profiler()
  if (p === undefined) return registry
  return Object.freeze({
    get: (name: string) => {
      const handler = registry.get(name)
      if (handler === undefined) return undefined
      return (ctx: C, args: Record<string, unknown>) => p.root('verb', label, `${role}.${name}`, () => handler(ctx, args))
    },
    names: () => registry.names()
  })
}

/** Runs one boot stage (`boot`, `reopen-networks`) as a `boot` root. */
export function profiledBoot<T> (label: string, stage: string, fn: () => T): T {
  const p = profiler()
  if (p === undefined) return fn()
  return p.root('boot', label, `boot.${stage}`, fn)
}
