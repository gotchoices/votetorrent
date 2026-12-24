// dev-tsa-server.ts: the development timestamp authority (RFC 3161 over HTTP) and a voter proxy, for host
// rigs and device tests.
//
//   POST /tsa     application/timestamp-query -> application/timestamp-reply, signed by the dev TSA.
//                 Authority servers (the officer daemon, the Authority app) call this directly.
//   POST /proxy   the same exchange, for voter apps. It forwards the request body only: to `upstream` when
//                 one is set (any RFC 3161 TSA, including a real one), otherwise to this server's own TSA.
//                 The TSA never sees the voter's address.
//   GET  /entry   the network entry ({ url, certificate, proxy }) as JSON.
//
// The keys live in `<state>/dev-tsa.json` (0600), so the pinned certificate stays the same across
// restarts. Never list a development TSA on a production network.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { createDevTimestampAuthority, type DevTimestampAuthority, type FetchLike as TimestampFetch } from '@votetorrent/vote-engine'

export const DEV_TSA_DEFAULT_PORT = 7318
export const DEV_TSA_STATE_FILE = 'dev-tsa.json'
export const DEV_TSA_ENTRY_FILE = 'tsa-entry.json'
const MAX_REQUEST_BYTES = 16 * 1024
const UPSTREAM_TIMEOUT_MS = 8000
const QUERY_TYPE = 'application/timestamp-query'
const REPLY_TYPE = 'application/timestamp-reply'

export interface DevTsaState {
  caKey: string
  signerKey: string
  notBefore: number
  notAfter: number
}

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex')
const unhex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))

function isState(v: unknown): v is DevTsaState {
  if (v === null || typeof v !== 'object') return false
  const r = v as Record<string, unknown>
  return typeof r.caKey === 'string' && /^[0-9a-f]{64}$/.test(r.caKey) &&
    typeof r.signerKey === 'string' && /^[0-9a-f]{64}$/.test(r.signerKey) &&
    typeof r.notBefore === 'number' && typeof r.notAfter === 'number' && r.notBefore < r.notAfter
}

/**
 * The dev TSA of a state dir: made on first use (certificates valid from a day ago for `validDays`), then
 * reloaded from the same keys and validity, which gives byte-identical certificates.
 */
export function loadOrCreateDevTsa(stateDir: string, opts: { now?: () => number, validDays?: number } = {}): { tsa: DevTimestampAuthority, created: boolean } {
  const now = opts.now ?? (() => Date.now())
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, DEV_TSA_STATE_FILE)
  if (existsSync(file)) {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!isState(parsed)) throw new Error(`${file} is not a dev TSA state file`)
    return {
      tsa: createDevTimestampAuthority({ caKey: unhex(parsed.caKey), signerKey: unhex(parsed.signerKey), notBefore: parsed.notBefore, notAfter: parsed.notAfter, now }),
      created: false
    }
  }
  const day = 24 * 3600 * 1000
  const t = now()
  const notBefore = t - day
  const notAfter = t + (opts.validDays ?? 365) * day
  const tsa = createDevTimestampAuthority({ notBefore, notAfter, now })
  const state: DevTsaState = { caKey: hex(tsa.caKey), signerKey: hex(tsa.signerKey), notBefore, notAfter }
  writeFileSync(file, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 })
  chmodSync(file, 0o600)
  return { tsa, created: true }
}

/** PEM text of a DER certificate. */
export function certificatePem(der: Uint8Array): string {
  const b64 = Buffer.from(der).toString('base64')
  const lines = b64.match(/.{1,64}/g) ?? []
  return ['-----BEGIN CERTIFICATE-----', ...lines, '-----END CERTIFICATE-----'].join('\n')
}

export interface DevTsaEntry {
  url: string
  certificate: string
  proxy: string
}

/** The network entry for this TSA, with urls on `advertiseHost` (what phones and other hosts can reach). */
export function devTsaEntry(tsa: DevTimestampAuthority, advertiseHost: string, port: number): DevTsaEntry {
  const base = `http://${advertiseHost.includes(':') ? `[${advertiseHost}]` : advertiseHost}:${port}`
  return { url: `${base}/tsa`, certificate: certificatePem(tsa.anchor), proxy: `${base}/proxy` }
}

export interface DevTsaServerOptions {
  tsa: DevTimestampAuthority
  host?: string
  port?: number
  /** the TSA the proxy forwards to; this server's own TSA when omitted */
  upstream?: string
  /** for the proxy's upstream calls; globalThis.fetch by default */
  fetch?: TimestampFetch
  /** the host written into the entry; `host` by default (a wildcard host becomes 127.0.0.1) */
  advertiseHost?: string
  /** one line per request, for the rig log; each line names the caller's address (`from=`) */
  log?: (line: string) => void
  /** answer every POST /proxy with 503, so only the direct /tsa route stamps (a phone-run control) */
  refuseProxy?: boolean
}

export interface DevTsaServer {
  port: number
  entry: DevTsaEntry
  counts: { tsa: number, proxy: number, refused: number }
  close: () => Promise<void>
}

function readBody(req: IncomingMessage): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let over = false
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_REQUEST_BYTES) over = true
      else chunks.push(c)
    })
    req.on('end', () => resolve(over ? null : new Uint8Array(Buffer.concat(chunks))))
    req.on('error', reject)
  })
}

function send(res: ServerResponse, status: number, type: string, body: Uint8Array | string): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' })
  res.end(body)
}

export async function startDevTsaServer(opts: DevTsaServerOptions): Promise<DevTsaServer> {
  const host = opts.host ?? '127.0.0.1'
  const fetchUpstream = opts.fetch ?? (globalThis.fetch.bind(globalThis) as unknown as TimestampFetch)
  const log = opts.log ?? (() => {})
  const counts = { tsa: 0, proxy: 0, refused: 0 }
  let entry: DevTsaEntry | null = null

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? '/').split('?')[0]
    const from = (req.socket.remoteAddress ?? '?').replace(/^::ffff:/, '')
    const route = path === '/tsa' || path === '/proxy' ? path.slice(1) : 'other'
    if (req.method === 'GET' && path === '/entry' && entry !== null) return send(res, 200, 'application/json', JSON.stringify(entry))
    if (req.method !== 'POST' || (path !== '/tsa' && path !== '/proxy')) {
      counts.refused++
      log(`VT-TSA ${route} status=404 from=${from}`)
      return send(res, 404, 'text/plain', 'not found\n')
    }
    if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith(QUERY_TYPE)) {
      counts.refused++
      log(`VT-TSA ${route} status=415 from=${from}`)
      return send(res, 415, 'text/plain', `expected ${QUERY_TYPE}\n`)
    }
    const body = await readBody(req)
    if (body === null || body.length === 0) {
      counts.refused++
      log(`VT-TSA ${route} status=413 from=${from} bytes=${body === null ? 'over' : 0}`)
      return send(res, 413, 'text/plain', 'request too large or empty\n')
    }
    if (path === '/proxy' && opts.refuseProxy === true) {
      counts.refused++
      log(`VT-TSA proxy status=503 refuse-proxy from=${from}`)
      return send(res, 503, 'text/plain', 'proxy off\n')
    }
    const t0 = Date.now()
    if (path === '/tsa' || opts.upstream === undefined) {
      let reply: Uint8Array
      try {
        reply = opts.tsa.respond(body)
      } catch {
        counts.refused++
        log(`VT-TSA ${route} status=400 from=${from} bytes=${body.length}`)
        return send(res, 400, 'text/plain', 'bad request\n')
      }
      counts[path === '/tsa' ? 'tsa' : 'proxy']++
      send(res, 200, REPLY_TYPE, reply)
      log(`VT-TSA ${route} ok from=${from} bytes=${body.length} ms=${Date.now() - t0}`)
      return
    }
    // the proxy: forward the bytes only, no client headers or address
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
    try {
      const up = await fetchUpstream(opts.upstream, { method: 'POST', headers: { 'content-type': QUERY_TYPE, accept: REPLY_TYPE }, body, signal: controller.signal })
      if (!up.ok) {
        counts.refused++
        log(`VT-TSA proxy upstream-status=${up.status} from=${from}`)
        return send(res, 502, 'text/plain', 'upstream refused\n')
      }
      counts.proxy++
      send(res, 200, REPLY_TYPE, new Uint8Array(await up.arrayBuffer()))
      log(`VT-TSA proxy ok upstream from=${from} ms=${Date.now() - t0}`)
    } catch {
      counts.refused++
      log(`VT-TSA proxy upstream-unreachable from=${from}`)
      send(res, 504, 'text/plain', 'upstream unreachable\n')
    } finally {
      clearTimeout(timer)
    }
  }

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) send(res, 500, 'text/plain', 'error\n')
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port ?? DEV_TSA_DEFAULT_PORT, host, () => resolve())
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : (opts.port ?? DEV_TSA_DEFAULT_PORT)
  const advertise = opts.advertiseHost ?? (host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host)
  entry = devTsaEntry(opts.tsa, advertise, port)
  return {
    port,
    entry,
    counts,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

/** Write the entry file `vt officer propose-network-revision --tsa-file` reads: a JSON array of one entry. */
export function writeDevTsaEntryFile(stateDir: string, entry: DevTsaEntry): string {
  const file = join(stateDir, DEV_TSA_ENTRY_FILE)
  writeFileSync(file, JSON.stringify([entry], null, 2) + '\n', { mode: 0o644 })
  return file
}
