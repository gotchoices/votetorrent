// The bench's four pages (P10 visualizations/): timeline, device comparison, operation breakdown and
// network propagation. Each is ONE self-contained HTML file: inline SVG and CSS, no script, no font,
// no external fetch; hover text is the SVG <title>, and every chart has its table view underneath.
// Light and dark palettes are the validated categorical slots (adjacent CVD ΔE >= 11.8 light).

import type { BenchData } from './bench.js'
import { fmtMs, nptOf } from './bench-render.js'
import { CLASS_TITLES, type BottleneckClass } from './classify.js'

const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** The classes that partition a step, in palette order, then unclassified. */
const STACK: ReadonlyArray<BottleneckClass | 'unclassified'> = ['cpu', 'network', 'peer', 'storage', 'synchronization', 'initialization', 'unclassified']
const SLOT: Record<string, number> = { cpu: 1, network: 2, peer: 3, storage: 4, synchronization: 5, initialization: 6, unclassified: 0 }

const STYLE = `
.viz-root { color-scheme: light; --surface-1: #ffffff; --text-primary: #191919; --text-secondary: #666666; --grid: #e6e6e6; --neutral: #b4b4b4;
  --s1: #257de0; --s2: #f47230; --s3: #00b894; --s4: #f2a600; --s5: #6a4ce2; --s6: #ec4647;
  --q1: #cce3fd; --q2: #9dc8f7; --q3: #6aabf1; --q4: #338ced; --q5: #2370cd; --q6: #1757ac; --q7: #0e3d7e; }
@media (prefers-color-scheme: dark) { :root:where(:not([data-theme="light"])) .viz-root { color-scheme: dark; --surface-1: #191919; --text-primary: #efefef; --text-secondary: #9c9c9c; --grid: #333333; --neutral: #5a5a5a;
  --s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #d28e05; --s5: #9887ef; --s6: #eb6263; } }
:root[data-theme="dark"] .viz-root { color-scheme: dark; --surface-1: #191919; --text-primary: #efefef; --text-secondary: #9c9c9c; --grid: #333333; --neutral: #5a5a5a;
  --s1: #338ced; --s2: #e76624; --s3: #00a888; --s4: #d28e05; --s5: #9887ef; --s6: #eb6263; }
body { margin: 0; }
.viz-root { background: var(--surface-1); color: var(--text-primary); font: 13px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 20px 28px; min-height: 100vh; box-sizing: border-box; }
h1 { font-size: 20px; margin: 0 0 4px; } h2 { font-size: 16px; margin: 24px 0 6px; } h3 { font-size: 14px; margin: 16px 0 4px; }
p.note { color: var(--text-secondary); margin: 2px 0 10px; max-width: 980px; }
svg text { fill: var(--text-primary); font-size: 11px; } svg text.sec { fill: var(--text-secondary); }
svg .grid { stroke: var(--grid); stroke-width: 1; }
svg rect.mark:hover { stroke: var(--text-primary); stroke-width: 1; }
.legend { display: flex; flex-wrap: wrap; gap: 14px; margin: 6px 0 10px; color: var(--text-primary); }
.legend span.sw { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 5px; vertical-align: -1px; }
table { border-collapse: collapse; margin: 6px 0 14px; font-variant-numeric: tabular-nums; }
th, td { border-bottom: 1px solid var(--grid); padding: 3px 10px 3px 0; text-align: right; } th:first-child, td:first-child, th.l, td.l { text-align: left; }
th { color: var(--text-secondary); font-weight: 600; }
details summary { cursor: pointer; color: var(--text-secondary); }
`

function page (title: string, intro: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head>
<body><div class="viz-root"><h1>${esc(title)}</h1><p class="note">${intro}</p>${body}</div></body></html>
`
}

const color = (slot: number): string => (slot === 0 ? 'var(--neutral)' : `var(--s${slot})`)

function legend (items: ReadonlyArray<[string, string]>): string {
  return `<div class="legend">${items.map(([c, l]) => `<span><span class="sw" style="background:${c}"></span>${esc(l)}</span>`).join('')}</div>`
}

function timeline (data: BenchData): string {
  let body = legend([[color(1), 'step on the critical path'], [color(0), 'other step']])
  for (const r of data.runs) {
    const steps = r.steps
    if (steps.length === 0) continue
    const path = new Set(r.critical.entries.map((e) => `${e.node.label}|${e.node.startMs.toFixed(3)}`))
    const devices = [...new Set(steps.map((s) => s.device))]
    const t0 = Math.min(...steps.map((s) => s.startMs))
    const t1 = Math.max(...steps.map((s) => s.startMs + s.wallUs / 1000))
    const span = Math.max(1, t1 - t0)
    const W = 1100
    const left = 90
    const lane = 22
    const H = devices.length * lane + 40
    const x = (ms: number): number => left + ((ms - t0) / span) * (W - left - 10)
    const parts: string[] = []
    const tickEvery = [60_000, 120_000, 300_000, 600_000, 1_800_000].find((t) => span / t <= 12) ?? 3_600_000
    for (let t = 0; t <= span; t += tickEvery) {
      const px = x(t0 + t)
      parts.push(`<line class="grid" x1="${px.toFixed(1)}" x2="${px.toFixed(1)}" y1="0" y2="${H - 22}"/><text class="sec" x="${px.toFixed(1)}" y="${H - 8}" text-anchor="middle">${nptOf(t0 + t).slice(0, 5)}</text>`)
    }
    devices.forEach((d, i) => {
      const y = i * lane + 4
      parts.push(`<text x="${left - 8}" y="${y + 13}" text-anchor="end">${esc(d)}</text>`)
      for (const s of steps.filter((q) => q.device === d)) {
        const on = path.has(`${s.device}|${s.startMs.toFixed(3)}`)
        const w = Math.max(2, x(s.startMs + s.wallUs / 1000) - x(s.startMs))
        parts.push(`<rect class="mark" x="${x(s.startMs).toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="${lane - 6}" rx="2" fill="${on ? color(1) : color(0)}"><title>${esc(`${s.device} ${s.step}: ${fmtMs(s.wallUs / 1000)} from ${nptOf(s.startMs)} NPT; ${CLASS_TITLES[s.verdict]}${on ? '; on the critical path' : ''}`)}</title></rect>`)
      }
    })
    body += `<h2>${esc(r.run)}</h2><p class="note">${esc(r.critical.clock)} Bars narrower than 2 px are drawn at 2 px.</p><svg width="${W}" height="${H}" role="img" aria-label="${esc(`Step timeline of ${r.run}`)}">${parts.join('')}</svg>`
    body += `<details><summary>Table: critical path of ${esc(r.run)}</summary><table><tr><th>#</th><th class="l">Start (NPT)</th><th class="l">Device</th><th class="l">Step</th><th>Wall</th><th>Gap before</th></tr>${r.critical.entries.map((e, i) => `<tr><td>${i + 1}</td><td class="l">${nptOf(e.node.startMs)}</td><td class="l">${esc(e.node.label)}</td><td class="l">${esc(e.node.step)}</td><td>${fmtMs(e.node.wallUs / 1000)}</td><td>${fmtMs(e.gapBeforeMs)}</td></tr>`).join('')}</table></details>`
  }
  return page('Timeline', 'Every step of every device and host peer on one clock (host; phones corrected by the estimated offset). Hover a bar for its step, duration and class.', body)
}

function deviceComparison (data: BenchData): string {
  let body = ''
  const steps = [...new Set(data.steps.map((s) => s.step))].filter((st) => new Set(data.steps.filter((s) => s.step === st).map((s) => s.device)).size >= 2).sort()
  if (steps.length === 0) body += '<p class="note">No step ran on two or more devices.</p>'
  for (const st of steps) {
    const rows = data.steps.filter((s) => s.step === st).sort((a, b) => b.perRunMs.median - a.perRunMs.median)
    const max = Math.max(...rows.map((s) => s.perRunMs.max), 1)
    const W = 760
    const left = 90
    const bar = 16
    const H = rows.length * (bar + 8) + 6
    const x = (v: number): number => ((v / max) * (W - left - 140))
    const parts = rows.map((s, i) => {
      const y = i * (bar + 8) + 3
      const w = Math.max(2, x(s.perRunMs.median))
      const whisker = s.perRunMs.n > 1 ? `<line x1="${(left + x(s.perRunMs.min)).toFixed(1)}" x2="${(left + x(s.perRunMs.max)).toFixed(1)}" y1="${y + bar / 2}" y2="${y + bar / 2}" stroke="var(--text-secondary)" stroke-width="2"/>` : ''
      return `<text x="${left - 8}" y="${y + 12}" text-anchor="end">${esc(s.device)}</text><rect class="mark" x="${left}" y="${y}" width="${w.toFixed(1)}" height="${bar}" rx="2" fill="${color(1)}"><title>${esc(`${s.device} ${st}: median ${fmtMs(s.perRunMs.median)} per run (n=${s.perRunMs.n}), min ${fmtMs(s.perRunMs.min)}, max ${fmtMs(s.perRunMs.max)}; ${CLASS_TITLES[s.verdict]}`)}</title></rect>${whisker}<text class="sec" x="${(left + Math.max(w, x(s.perRunMs.max)) + 6).toFixed(1)}" y="${y + 12}">${fmtMs(s.perRunMs.median)} (n=${s.perRunMs.n})</text>`
    })
    body += `<h3>${esc(st)}</h3><svg width="${W}" height="${H}" role="img" aria-label="${esc(`Median wall of ${st} per device`)}">${parts.join('')}</svg>`
    body += `<details><summary>Table</summary><table><tr><th class="l">Device</th><th>n runs</th><th>Median</th><th>Min</th><th>Max</th><th>P90</th><th class="l">Class</th></tr>${rows.map((s) => `<tr><td class="l">${esc(s.device)}</td><td>${s.perRunMs.n}</td><td>${fmtMs(s.perRunMs.median)}</td><td>${fmtMs(s.perRunMs.min)}</td><td>${fmtMs(s.perRunMs.max)}</td><td>${fmtMs(s.perRunMs.p90)}</td><td class="l">${CLASS_TITLES[s.verdict]}</td></tr>`).join('')}</table></details>`
  }
  return page('Device comparison', 'The same step on each device and host peer: the bar is the median of the step\'s total wall per run, the line spans min to max across runs (drawn when n > 1). Each chart has its own scale.', body)
}

function operationBreakdown (data: BenchData): string {
  const rows = data.bottlenecks.filter((b) => b.kind === 'step' && b.wallMs >= 10).sort((a, b) => a.device.localeCompare(b.device) || b.wallMs - a.wallMs)
  const W = 1000
  const left = 230
  const bar = 14
  const H = rows.length * (bar + 6) + 6
  const parts: string[] = []
  rows.forEach((b, i) => {
    const y = i * (bar + 6) + 3
    const total = Math.max(b.wallMs, 1e-9)
    let cx = left
    const avail = W - left - 90
    parts.push(`<text x="${left - 8}" y="${y + 11}" text-anchor="end">${esc(`${b.device} · ${b.what}`)}</text>`)
    for (const c of STACK) {
      const v = c === 'unclassified' ? b.unclassifiedMs : (b.classMs[c] ?? 0)
      if (v <= 0) continue
      const w = (v / total) * avail
      if (w < 0.5) continue
      parts.push(`<rect class="mark" x="${cx.toFixed(1)}" y="${y}" width="${Math.max(0.5, w - 2).toFixed(1)}" height="${bar}" rx="2" fill="${color(SLOT[c] as number)}"><title>${esc(`${b.device} ${b.what}: ${CLASS_TITLES[c]} ${fmtMs(v)} of ${fmtMs(b.wallMs)} per run`)}</title></rect>`)
      cx += w
    }
    parts.push(`<text class="sec" x="${W - 84}" y="${y + 11}">${fmtMs(b.wallMs)}</text>`)
  })
  const leg = legend(STACK.map((c) => [color(SLOT[c] as number), CLASS_TITLES[c]]))
  const table = `<details><summary>Table</summary><table><tr><th class="l">Device</th><th class="l">Step</th><th>Wall/run</th>${STACK.map((c) => `<th>${esc(CLASS_TITLES[c])}</th>`).join('')}<th>Memory (GC)</th><th>Runtime (stalls)</th><th class="l">Verdict</th></tr>${rows.map((b) => `<tr><td class="l">${esc(b.device)}</td><td class="l">${esc(b.what)}</td><td>${fmtMs(b.wallMs)}</td>${STACK.map((c) => `<td>${fmtMs(c === 'unclassified' ? b.unclassifiedMs : (b.classMs[c] ?? 0))}</td>`).join('')}<td>${fmtMs(b.classMs.memory ?? null)}</td><td>${fmtMs(b.classMs.runtime ?? null)}</td><td class="l">${CLASS_TITLES[b.verdict]}</td></tr>`).join('')}</table></details>`
  return page('Operation breakdown', 'Each step\'s mean wall per run, split into the classes that partition it (bars are shares of the step; the number is its wall). Memory (GC) and runtime (JS stalls) overlap these, so they are in the table only.', `${leg}<svg width="${W}" height="${H}" role="img" aria-label="Class breakdown per step">${parts.join('')}</svg>${table}`)
}

function networkPropagation (data: BenchData): string {
  let body = ''
  for (const r of data.runs) {
    const clients = [...new Set(r.matrix.map((m) => m.client))].sort()
    const servers = [...new Set(r.matrix.map((m) => m.server))].sort()
    const maxT = Math.max(1, ...r.matrix.map((m) => m.transit.median))
    const step = (v: number): number => Math.min(7, 1 + Math.floor((Math.log1p(v) / Math.log1p(maxT)) * 6.999))
    const cell = (c: string, s: string): string => {
      const m = r.matrix.find((x) => x.client === c && x.server === s)
      if (m === undefined) return '<td>—</td>'
      const q = step(m.transit.median)
      return `<td style="background:var(--q${q});color:${q >= 4 ? '#ffffff' : '#191919'}" title="${esc(`${c} waited on ${s}: ${m.n} requests; transit median ${fmtMs(m.transit.median)}, P90 ${fmtMs(m.transit.p90)}; processing median ${fmtMs(m.peer.median)}`)}">${m.n} · ${fmtMs(m.transit.median)}</td>`
    }
    body += `<h2>${esc(r.run)}</h2><p class="note">Rows: the requesting process; columns: the process whose handler answered. Each cell: matched requests · median transit + queueing (darker = slower; log scale up to ${fmtMs(maxT)}). Hover a cell for processing time.</p>`
    body += `<table><tr><th class="l">Requester \\ answered by</th>${servers.map((s) => `<th>${esc(s)}</th>`).join('')}</tr>${clients.map((c) => `<tr><td class="l">${esc(c)}</td>${servers.map((s) => cell(c, s)).join('')}</tr>`).join('')}</table>`
    body += `<h3>Clock corrections (estimate)</h3><table><tr><th class="l">Domain</th><th>Correction</th><th class="l">Interval</th><th>Pairs</th><th class="l">Status</th></tr>${Object.values(r.offsets).map((o) => `<tr><td class="l">${esc(o.domain)}</td><td>${o.offsetMs === null ? 'unavailable' : `${o.offsetMs.toFixed(1)} ms`}</td><td class="l">${o.loMs === null ? '—' : `${o.loMs.toFixed(1)} .. ${(o.hiMs as number).toFixed(1)} ms`}</td><td>${o.pairs}</td><td class="l">${o.status}</td></tr>`).join('')}</table>`
  }
  return page('Network propagation', 'Who waited on whom: keyed requests matched to the handler that answered them on another process (join keys; no wire change). Transit is the request\'s wait minus the handler\'s processing, each measured on its own clock.', body)
}

export function renderVisualizations (data: BenchData): Record<string, string> {
  return {
    'timeline.html': timeline(data),
    'device-comparison.html': deviceComparison(data),
    'operation-breakdown.html': operationBreakdown(data),
    'network-propagation.html': networkPropagation(data)
  }
}
