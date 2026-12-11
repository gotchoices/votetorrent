// The profiler's ESM loader hooks (registered off-thread with node:module register): the same redirect
// as module-hooks.ts, for `import` only. In-thread registerHooks also routes require(), which breaks
// CommonJS packages that require a dual-mode helper (tslib), so the async, ESM-only form is used.

import { WRAP_QUERY, matchRule, wrapperFor } from './module-hooks.js'

interface ResolveResult { url: string, format?: string | null, shortCircuit?: boolean }
type NextResolve = (specifier: string, context: ResolveContext) => Promise<ResolveResult>
interface ResolveContext { parentURL?: string, conditions?: string[] }
interface LoadResult { format: string, source?: string | ArrayBuffer | Uint8Array | null, shortCircuit?: boolean }
type NextLoad = (url: string, context: unknown) => Promise<LoadResult>

const sources = new Map<string, string>()

export async function resolve (specifier: string, context: ResolveContext, next: NextResolve): Promise<ResolveResult> {
  const r = await next(specifier, context)
  try {
    if (context.parentURL !== undefined && context.parentURL.includes(WRAP_QUERY)) return r
    if (context.conditions !== undefined && !context.conditions.includes('import')) return r
    const rule = matchRule(r.url)
    if (rule === undefined) return r
    const wrapped = `${r.url}?${WRAP_QUERY}`
    if (!sources.has(wrapped)) {
      const src = wrapperFor(r.url, rule)
      if (src === undefined) return r
      sources.set(wrapped, src)
    }
    return { url: wrapped, format: 'module', shortCircuit: true }
  } catch {
    return r
  }
}

export async function load (url: string, context: unknown, next: NextLoad): Promise<LoadResult> {
  const src = sources.get(url)
  if (src !== undefined) return { format: 'module', source: src, shortCircuit: true }
  return next(url, context)
}
