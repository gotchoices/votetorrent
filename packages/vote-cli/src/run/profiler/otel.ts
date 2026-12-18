// P11, the run trace id and the OpenTelemetry export, DERIVED at analysis time: the recording format is
// unchanged (phones already carry it), so nothing here needs a field the traces do not have.
//
//   trace id (128 bit)  SHA-256 over the run's process identities (label, wall-clock anchor and
//                       monotonic start of every trace in the run folder), first 32 hex. The same run
//                       folder always gives the same id, and every host peer and phone of the run shares it.
//   span id (64 bit)    SHA-256 over (label, wall-clock anchor, monotonic start, local span id), first 16
//                       hex: unique per span across the run, stable across re-analysis.
//   parent              the recorded parent (resolved through folded spans); a root's parent is its
//                       process span, and each process span's parent is the run span. The run and process
//                       spans are DERIVED (attribute vt.derived = true): they hold the tree together.
//   links               a request and the handler that answered it on another process (cross-device.ts)
//                       are joined by an OpenTelemetry link on the request span, never a shared parent:
//                       the wire carries no trace context.
//
// Times: OTLP wants unix nanoseconds. Each span's start is its device-local time mapped to wall time
// (host clock; each phone through its meta anchor plus the estimated correction, attribute
// vt.clock.offset_ms), so start positions on phones are ESTIMATES; durations are measured locally.
// Attributes hold names, categories, counts, durations and the 8-hex join keys only.
//
// Output: OTLP/JSON (ExportTraceServiceRequest), one resourceSpans per process, written in pieces so a
// large run is never held as one string.

import { createHash } from 'node:crypto'
import { closeSync, openSync, writeSync } from 'node:fs'
import { catOf, nameOf } from './analyze.js'
import { timelineMs, type CrossDevice } from './cross-device.js'
import type { ProcModel, RunModel } from './run-model.js'

const hex = (text: string, n: number): string => createHash('sha256').update(text, 'utf8').digest('hex').slice(0, n)

function processIdentity (p: ProcModel): string {
  return `${p.trace.label}|${p.trace.epochMs}|${p.trace.startUs}|${p.trace.pid}`
}

/** The run's 128-bit trace id (32 hex). */
export function runTraceId (procs: readonly ProcModel[]): string {
  const ids = procs.map(processIdentity).sort()
  const id = hex(`vt-run|${ids.join('\n')}`, 32)
  // all-zero is invalid in OpenTelemetry
  return /^0+$/.test(id) ? '00000000000000000000000000000001' : id
}

/** A span's 64-bit id (16 hex) from its process and local id. */
export function spanIdOf (p: ProcModel, localId: number): string {
  const id = hex(`vt-span|${processIdentity(p)}|${localId}`, 16)
  return /^0+$/.test(id) ? '0000000000000001' : id
}

/** Default cut for the export: spans under 5 ms are left out unless a link needs them. */
export const DEFAULT_OTEL_MIN_US = 5000

export interface OtelOptions {
  /** Spans (and inbound/bg roots) shorter than this are left out (µs); verb and boot roots always stay. */
  minUs?: number
  /** Service name prefix. */
  service?: string
}

export interface OtelResult {
  traceId: string
  spans: number
  links: number
  skipped: number
  bytes: number
}

type Attr = { key: string, value: { stringValue?: string, intValue?: string, doubleValue?: number, boolValue?: boolean } }
const sAttr = (key: string, v: string): Attr => ({ key, value: { stringValue: v } })
const iAttr = (key: string, v: number): Attr => ({ key, value: { intValue: String(Math.round(v)) } })
const dAttr = (key: string, v: number): Attr => ({ key, value: { doubleValue: v } })
const bAttr = (key: string, v: boolean): Attr => ({ key, value: { boolValue: v } })

/** Unix ns (string) of a timeline ms. */
const ns = (ms: number): string => (BigInt(Math.round(ms * 1000)) * 1000n).toString()

const KIND_INTERNAL = 1
const KIND_SERVER = 2
const KIND_CLIENT = 3

/**
 * Writes the run as OTLP/JSON to `file`. Spans below minUs are left out; a kept span whose recorded
 * parent was left out hangs from its nearest kept ancestor (attribute vt.reparented).
 */
export function writeOtlp (model: RunModel, cross: CrossDevice | undefined, file: string, opts: OtelOptions = {}): OtelResult {
  const minUs = opts.minUs ?? DEFAULT_OTEL_MIN_US
  const service = opts.service ?? 'votetorrent'
  const traceId = runTraceId(model.procs)
  const fd = openSync(file, 'w', 0o600)
  let bytes = 0
  const put = (s: string): void => {
    bytes += writeSync(fd, s)
  }
  let spans = 0
  let links = 0
  let skipped = 0
  // links: the request span -> the handler span that answered it
  const linkOf = new Map<string, Array<{ p: ProcModel, span: number, key: string }>>()
  if (cross !== undefined) {
    for (const m of cross.matches) {
      const k = `${m.c.p}:${m.c.span}`
      const list = linkOf.get(k) ?? []
      list.push({ p: model.procs[m.s.p] as ProcModel, span: m.s.span, key: m.s.key })
      linkOf.set(k, list)
    }
  }
  const matchedServers = new Set<string>()
  if (cross !== undefined) for (const m of cross.matches) matchedServers.add(`${m.s.p}:${m.s.span}`)
  // the run span covers every process
  let runStart = Infinity
  let runEnd = -Infinity
  for (const p of model.procs) {
    for (const w of p.windows.values()) {
      runStart = Math.min(runStart, timelineMs(p, w.t0, cross))
      runEnd = Math.max(runEnd, timelineMs(p, w.end, cross))
    }
  }
  if (!Number.isFinite(runStart)) {
    runStart = 0
    runEnd = 0
  }
  const runSpanId = hex(`vt-run-span|${traceId}`, 16)
  put('{"resourceSpans":[')
  let firstResource = true
  // the derived run span lives in its own resource
  const runRes = {
    resource: { attributes: [sAttr('service.name', `${service}-run`), bAttr('vt.derived', true)] },
    scopeSpans: [{ scope: { name: 'vt-profile', version: '2' }, spans: [{ traceId, spanId: runSpanId, name: 'election run', kind: KIND_INTERNAL, startTimeUnixNano: ns(runStart), endTimeUnixNano: ns(runEnd), attributes: [bAttr('vt.derived', true), iAttr('vt.processes', model.procs.length)] }] }]
  }
  put(JSON.stringify(runRes))
  firstResource = false
  spans++
  for (const p of model.procs) {
    const t = p.trace
    const off = cross?.offsets[p.domain]
    const resAttrs: Attr[] = [
      sAttr('service.name', `${service}-${t.role || 'peer'}`),
      sAttr('service.instance.id', t.label),
      sAttr('vt.label', t.label),
      sAttr('vt.role', t.role),
      sAttr('vt.clock.domain', p.domain),
      sAttr('vt.platform', t.device === undefined ? 'node' : String(t.device.engine ?? 'hermes'))
    ]
    if (typeof off?.offsetMs === 'number') resAttrs.push(dAttr('vt.clock.offset_ms', off.offsetMs), sAttr('vt.clock.offset', off.status))
    else if (off !== undefined) resAttrs.push(sAttr('vt.clock.offset', off.status))
    for (const [k, v] of Object.entries(t.device ?? {})) {
      if (typeof v === 'string') resAttrs.push(sAttr(`device.${k}`, v))
      else if (typeof v === 'boolean') resAttrs.push(bAttr(`device.${k}`, v))
      else if (typeof v === 'number') resAttrs.push(dAttr(`device.${k}`, v))
    }
    if (typeof t.app?.version === 'string') resAttrs.push(sAttr('service.version', t.app.version))
    put(`${firstResource ? '' : ','}{"resource":${JSON.stringify({ attributes: resAttrs })},"scopeSpans":[{"scope":{"name":"vt-profile","version":"2"},"spans":[`)
    firstResource = false
    let firstSpan = true
    const emit = (span: unknown): void => {
      put((firstSpan ? '' : ',') + JSON.stringify(span))
      firstSpan = false
      spans++
    }
    const procSpanId = spanIdOf(p, 0)
    let pStart = Infinity
    let pEnd = -Infinity
    for (const w of p.windows.values()) {
      pStart = Math.min(pStart, w.t0)
      pEnd = Math.max(pEnd, w.end)
    }
    if (!Number.isFinite(pStart)) {
      pStart = t.startUs
      pEnd = t.endUs ?? t.startUs
    }
    emit({ traceId, spanId: procSpanId, parentSpanId: runSpanId, name: `process ${t.label}`, kind: KIND_INTERNAL, startTimeUnixNano: ns(timelineMs(p, pStart, cross)), endTimeUnixNano: ns(timelineMs(p, pEnd, cross)), attributes: [bAttr('vt.derived', true), iAttr('vt.roots', t.roots.size), iAttr('vt.spans', t.spans.size)] })
    const kept = new Set<number>()
    // roots first
    for (const r of t.roots.values()) {
      const w = p.windows.get(r.id)
      if (w === undefined) continue
      const dur = w.end - w.t0
      if (!(r.kind === 'verb' || r.kind === 'boot') && dur < minUs) {
        skipped++
        continue
      }
      kept.add(r.id)
    }
    for (const s of t.spans.values()) {
      if (!kept.has(s.root)) {
        skipped++
        continue
      }
      if (s.dur >= minUs || linkOf.has(`${p.i}:${s.id}`) || matchedServers.has(`${p.i}:${s.id}`)) kept.add(s.id)
      else skipped++
    }
    const keptParent = (id: number): { parent: number, reparented: boolean } => {
      let cur = p.idx.parentOf(id)
      let re = false
      for (let i = 0; i < 256 && cur > 0; i++) {
        if (kept.has(cur)) return { parent: cur, reparented: re }
        re = true
        const sp = t.spans.get(cur)
        if (sp === undefined) break
        cur = p.idx.parentOf(cur)
      }
      return { parent: 0, reparented: true }
    }
    const aggAttrs = (agg: Record<string, number[]> | null): Attr[] => {
      const out: Attr[] = []
      if (agg === null) return out
      for (const [c, cell] of Object.entries(agg)) {
        out.push(iAttr(`vt.leaf.${c}.calls`, cell[0] as number), iAttr(`vt.leaf.${c}.us`, cell[1] as number))
        if ((cell[2] ?? 0) > 0) out.push(iAttr(`vt.leaf.${c}.threw`, cell[2] as number))
      }
      return out
    }
    for (const r of t.roots.values()) {
      if (!kept.has(r.id)) continue
      const w = p.windows.get(r.id) as { t0: number, end: number }
      const attrs: Attr[] = [sAttr('vt.root.kind', r.kind), sAttr('vt.category', r.kind), iAttr('vt.duration_us', w.end - w.t0), bAttr('vt.ended', r.end !== null), ...aggAttrs(r.agg as Record<string, number[]> | null)]
      if (r.threw === true) attrs.push(bAttr('vt.threw', true))
      emit({ traceId, spanId: spanIdOf(p, r.id), parentSpanId: procSpanId, name: nameOf(t, r.name), kind: r.kind === 'inbound' ? KIND_SERVER : KIND_INTERNAL, startTimeUnixNano: ns(timelineMs(p, w.t0, cross)), endTimeUnixNano: ns(timelineMs(p, w.end, cross)), attributes: attrs })
    }
    for (const s of t.spans.values()) {
      if (!kept.has(s.id)) continue
      const { parent, reparented } = keptParent(s.id)
      const cat = catOf(t, s.name)
      const attrs: Attr[] = [sAttr('vt.category', cat), iAttr('vt.duration_us', s.dur), ...aggAttrs(s.agg as Record<string, number[]> | null)]
      if (s.threw === true) attrs.push(bAttr('vt.threw', true))
      if (reparented) attrs.push(bAttr('vt.reparented', true))
      if (s.segs !== undefined) attrs.push(iAttr('vt.iterator.segments', s.segs.length), iAttr('vt.iterator.busy_us', s.segs.reduce((a, g) => a + (g[1] as number), 0)))
      const keys = t.keys.get(s.id)
      if (keys !== undefined) attrs.push(sAttr('vt.join.key', keys.map((k) => k.key).join(',')))
      const span: Record<string, unknown> = { traceId, spanId: spanIdOf(p, s.id), parentSpanId: parent > 0 ? spanIdOf(p, parent) : procSpanId, name: nameOf(t, s.name), kind: linkOf.has(`${p.i}:${s.id}`) ? KIND_CLIENT : KIND_INTERNAL, startTimeUnixNano: ns(timelineMs(p, s.t0, cross)), endTimeUnixNano: ns(timelineMs(p, s.t0 + s.dur, cross)), attributes: attrs }
      const ls = linkOf.get(`${p.i}:${s.id}`)
      if (ls !== undefined) {
        span.links = ls.map((l) => ({ traceId, spanId: spanIdOf(l.p, l.span), attributes: [sAttr('vt.link', 'answered-by'), sAttr('vt.join.key', l.key), sAttr('vt.peer.label', l.p.trace.label)] }))
        links += ls.length
      }
      emit(span)
    }
    put(']}]}')
  }
  put(']}\n')
  closeSync(fd)
  return { traceId, spans, links, skipped, bytes }
}
