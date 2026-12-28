/**
 * socket-ws-listener.ts — a libp2p WebSocket LISTENER over an injected, Node-`net`-shaped socket API, so a
 * phone can accept connections and relay for others (T4-phone).
 *
 * Why: a node can relay only on a direct address (spike 111: circuit-relay-v2 refuses a reservation made over a
 * relayed connection). On a phone, `@libp2p/websockets` bundles its browser listener, which throws on listen,
 * and its Node listener needs `node:net`, `node:http` and the `ws` server, none of which run on Hermes. Device
 * test T0 (2026-12-15) read every phone's control node: each listened only through a relay circuit.
 *
 * What this is: a listen-only transport for plain `/ip4|ip6/<host>/tcp/<port>/ws` addresses. It speaks the
 * server half of RFC 6455 itself (the HTTP upgrade, then frames), so every peer that already dials `/ws`
 * (vt daemons, phones, the relays) reaches it with no change. Dialing stays with the stock transport: on a phone
 * wrap that one with `dialOnlyTransport` (dial-only-transport.ts), because libp2p asks EVERY transport whose filter accepts a
 * listen address to listen on it, and the stock browser listener throws.
 *
 * The socket API is injected so the same code runs on both sides:
 * - on a phone: `react-native-tcp-socket` (its `createServer` and sockets follow Node's `net`);
 * - in host tests: `node:net`.
 * Nothing here imports a Node built-in.
 *
 * Limits: no TLS (`/wss`), no extensions (permessage-deflate is never accepted), no subprotocols. A frame or
 * message over `maxMessageBytes` closes the connection with 1009. A client frame that is not masked, or any
 * other protocol error, closes it with 1002.
 */
import { serviceCapabilities, transportSymbol, TypedEventEmitter } from '@libp2p/interface'
import type {
  AbortOptions,
  ComponentLogger,
  CreateListenerOptions,
  Listener,
  ListenerEvents,
  Logger,
  Transport,
  Upgrader,
} from '@libp2p/interface'
import { AbstractMultiaddrConnection, ipPortToMultiaddr } from '@libp2p/utils'
import { multiaddr } from '@multiformats/multiaddr'
import type { Multiaddr } from '@multiformats/multiaddr'
import { sha1 } from '@noble/hashes/legacy.js'
export { dialOnlyTransport } from './dial-only-transport.js'

// ---- The injected socket API (the subset of Node's `net` that react-native-tcp-socket also has) ----

/** One accepted connection. `data` chunks are Uint8Array (a Buffer is one). */
export interface WsListenSocket {
  on(event: string, listener: (...args: any[]) => void): unknown
  once?(event: string, listener: (...args: any[]) => void): unknown
  write(data: Uint8Array): boolean
  end(): unknown
  destroy(): unknown
  pause?(): unknown
  resume?(): unknown
  setNoDelay?(noDelay?: boolean): unknown
  readonly remoteAddress?: string
  readonly remotePort?: number
}

export interface WsListenServer {
  listen(options: { port: number, host: string }, callback?: () => void): unknown
  address(): unknown
  close(callback?: (err?: Error) => void): unknown
  on(event: string, listener: (...args: any[]) => void): unknown
}

export interface WsListenNet {
  createServer(onConnection: (socket: WsListenSocket) => void): WsListenServer
}

export interface SocketWebSocketListenerInit {
  /** The socket API: `react-native-tcp-socket`'s default export on a phone, `node:net` on a host. */
  net: WsListenNet
  /**
   * The host addresses to advertise when bound to the wildcard (`0.0.0.0` or `::`), read at call time (a
   * phone's address changes with its network). Omitted or empty: a wildcard listener advertises nothing.
   */
  hostAddresses?: () => readonly string[]
  /**
   * Called when `hostAddresses` may have changed; the listener then tells libp2p to read its addresses again
   * (it re-emits `listening`, which the address manager and identify act on). Returns an unsubscribe, called
   * when the listener closes.
   */
  onAddressesChanged?: (notify: () => void) => () => void
  /**
   * Read for each accepted socket, before anything is read from it. False: the socket is destroyed. Omitted:
   * every socket is accepted. The phone relay gate (phone-relay.ts) refuses while the phone may not relay.
   */
  admit?: (remote: { address: string }) => boolean
  /** Called once for each inbound connection that completed the libp2p upgrade (encryption and muxer). */
  onInboundConnection?: (remote: { address: string }) => void
  /** The largest frame or reassembled message accepted. Default {@link WS_LISTEN_MAX_MESSAGE_BYTES}. */
  maxMessageBytes?: number
}

/** Default message cap: 16 MiB (libp2p sends each muxer frame as one message, far below this). */
export const WS_LISTEN_MAX_MESSAGE_BYTES = 16 * 1024 * 1024
/** The HTTP upgrade request must fit in this many bytes. */
export const WS_LISTEN_MAX_HANDSHAKE_BYTES = 8 * 1024
/** How long a graceful close waits for the socket to close before it destroys it. */
export const WS_LISTEN_CLOSE_WAIT_MS = 2_000

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const WS_LISTEN_ADDR = /^\/(ip4|ip6)\/[^/\s]+\/tcp\/\d{1,5}\/ws$/

const OP_CONTINUATION = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

// ---- Byte helpers (ASCII and base64 by hand: no TextDecoder or btoa assumptions on Hermes) ----

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function base64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0
    out += B64[a >> 2]! + B64[((a & 3) << 4) | (b >> 4)]!
    out += i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)]! : '='
    out += i + 2 < bytes.length ? B64[c & 63]! : '='
  }
  return out
}

function ascii(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff
  return out
}

function asciiDecode(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]!)
  return out
}

/** The `Sec-WebSocket-Accept` value for a client key (RFC 6455 4.2.2). */
export function webSocketAcceptKey(key: string): string {
  return base64(sha1(ascii(key + WS_GUID)))
}

/** A queue of received chunks; bytes are copied only when a whole header or payload is taken. */
class ByteQueue {
  private chunks: Uint8Array[] = []
  length = 0

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return
    this.chunks.push(chunk)
    this.length += chunk.byteLength
  }

  /** The first n bytes, not consumed (n <= length). */
  peek(n: number): Uint8Array {
    const first = this.chunks[0]!
    if (first.byteLength >= n) return first.subarray(0, n)
    const out = new Uint8Array(n)
    let at = 0
    for (const c of this.chunks) {
      const part = c.subarray(0, Math.min(c.byteLength, n - at))
      out.set(part, at)
      at += part.byteLength
      if (at === n) break
    }
    return out
  }

  /** Removes and returns the first n bytes (n <= length), as a copy this caller owns. */
  take(n: number): Uint8Array {
    const out = new Uint8Array(n)
    let at = 0
    while (at < n) {
      const c = this.chunks[0]!
      const want = n - at
      if (c.byteLength <= want) {
        out.set(c, at)
        at += c.byteLength
        this.chunks.shift()
      } else {
        out.set(c.subarray(0, want), at)
        this.chunks[0] = c.subarray(want)
        at += want
      }
    }
    this.length -= n
    return out
  }

  /** Index of the first "\r\n\r\n", or -1. Only the first `limit` bytes are searched. */
  indexOfHeaderEnd(limit: number): number {
    const n = Math.min(this.length, limit)
    if (n < 4) return -1
    const bytes = this.peek(n)
    for (let i = 0; i + 3 < n; i++) {
      if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) return i
    }
    return -1
  }
}

/** One server-to-client frame: FIN set, never masked (RFC 6455 5.1). */
export function encodeServerFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const len = payload.byteLength
  const headerLength = len < 126 ? 2 : len < 65536 ? 4 : 10
  const out = new Uint8Array(headerLength + len)
  out[0] = 0x80 | opcode
  if (len < 126) {
    out[1] = len
  } else if (len < 65536) {
    out[1] = 126
    out[2] = len >>> 8
    out[3] = len & 0xff
  } else {
    // 64-bit big-endian length: the high 32 bits in bytes 2-5, the low 32 bits in bytes 6-9.
    out[1] = 127
    const hi = Math.floor(len / 0x100000000)
    const lo = len >>> 0
    out[2] = (hi >>> 24) & 0xff
    out[3] = (hi >>> 16) & 0xff
    out[4] = (hi >>> 8) & 0xff
    out[5] = hi & 0xff
    out[6] = (lo >>> 24) & 0xff
    out[7] = (lo >>> 16) & 0xff
    out[8] = (lo >>> 8) & 0xff
    out[9] = lo & 0xff
  }
  out.set(payload, headerLength)
  return out
}

function closePayload(code: number, reason = ''): Uint8Array {
  const r = ascii(reason.slice(0, 123))
  const out = new Uint8Array(2 + r.byteLength)
  out[0] = code >>> 8
  out[1] = code & 0xff
  out.set(r, 2)
  return out
}

// ---- The connection ----

interface SocketWsConnectionInit {
  socket: WsListenSocket
  remoteAddr: Multiaddr
  log: Logger
  initial: Uint8Array
  maxMessageBytes: number
}

class SocketWsConnection extends AbstractMultiaddrConnection {
  private readonly socket: WsListenSocket
  private readonly queue = new ByteQueue()
  private readonly maxMessageBytes: number
  private fragments: Uint8Array[] | null = null
  private fragmentBytes = 0
  private sentClose = false
  private gotClose = false
  private socketClosed = false
  private readonly closedWaiters: Array<() => void> = []

  constructor(init: SocketWsConnectionInit) {
    super({ remoteAddr: init.remoteAddr, direction: 'inbound', log: init.log })
    this.socket = init.socket
    this.maxMessageBytes = init.maxMessageBytes
    this.socket.on('data', (chunk: Uint8Array) => {
      this.queue.push(chunk)
      this.drainFrames()
    })
    this.socket.on('error', (err: Error) => {
      this.log('socket error %e', err)
      this.abort(err)
    })
    this.socket.on('drain', () => {
      this.safeDispatchEvent('drain')
    })
    this.socket.on('close', () => {
      this.socketClosed = true
      for (const w of this.closedWaiters.splice(0)) w()
      // A close handshake in either direction is a clean end; a socket that just went away is a reset.
      if (this.gotClose || this.sentClose) this.onTransportClosed()
      else this.onRemoteReset()
    })
    if (init.initial.byteLength > 0) {
      this.queue.push(init.initial)
      this.drainFrames()
    }
  }

  private write(frame: Uint8Array): boolean {
    if (this.socketClosed) return false
    try {
      return this.socket.write(frame)
    } catch (err) {
      this.log('write failed %e', err)
      return false
    }
  }

  private fail(code: number, reason: string): void {
    this.log('closing with %d: %s', code, reason)
    if (!this.sentClose) {
      this.sentClose = true
      this.write(encodeServerFrame(OP_CLOSE, closePayload(code, reason)))
    }
    this.socket.end()
    this.abort(new Error(`websocket ${code}: ${reason}`))
  }

  private drainFrames(): void {
    while (!this.socketClosed && !this.gotClose) {
      if (this.queue.length < 2) return
      const h = this.queue.peek(2)
      const fin = (h[0]! & 0x80) !== 0
      const rsv = h[0]! & 0x70
      const opcode = h[0]! & 0x0f
      const masked = (h[1]! & 0x80) !== 0
      const len7 = h[1]! & 0x7f
      if (rsv !== 0) return this.fail(1002, 'reserved bits set')
      if (!masked) return this.fail(1002, 'client frame not masked')
      const headerLength = 2 + (len7 === 126 ? 2 : len7 === 127 ? 8 : 0) + 4
      if (this.queue.length < headerLength) return
      const hb = this.queue.peek(headerLength)
      let length = len7
      if (len7 === 126) {
        length = (hb[2]! << 8) | hb[3]!
      } else if (len7 === 127) {
        const hi = ((hb[2]! << 24) >>> 0) + (hb[3]! << 16) + (hb[4]! << 8) + hb[5]!
        const lo = ((hb[6]! << 24) >>> 0) + (hb[7]! << 16) + (hb[8]! << 8) + hb[9]!
        if (hi > 0x1fffff) return this.fail(1009, 'frame too large')
        length = hi * 0x100000000 + lo
      }
      const control = opcode >= 0x8
      if (control && (length > 125 || !fin)) return this.fail(1002, 'bad control frame')
      if (length > this.maxMessageBytes) return this.fail(1009, 'frame too large')
      if (this.queue.length < headerLength + length) return
      const header = this.queue.take(headerLength)
      const mask = header.subarray(headerLength - 4)
      const payload = this.queue.take(length)
      for (let i = 0; i < payload.byteLength; i++) payload[i]! ^= mask[i & 3]!
      if (!this.onFrame(fin, opcode, payload)) return
    }
  }

  /** False when the frame ended the connection. */
  private onFrame(fin: boolean, opcode: number, payload: Uint8Array): boolean {
    switch (opcode) {
      case OP_TEXT:
      case OP_BINARY:
        if (this.fragments !== null) {
          this.fail(1002, 'new message inside a fragmented one')
          return false
        }
        if (fin) {
          this.onData(payload)
          return true
        }
        this.fragments = [payload]
        this.fragmentBytes = payload.byteLength
        return true
      case OP_CONTINUATION: {
        if (this.fragments === null) {
          this.fail(1002, 'continuation without a message')
          return false
        }
        this.fragmentBytes += payload.byteLength
        if (this.fragmentBytes > this.maxMessageBytes) {
          this.fail(1009, 'message too large')
          return false
        }
        this.fragments.push(payload)
        if (!fin) return true
        const whole = new Uint8Array(this.fragmentBytes)
        let at = 0
        for (const f of this.fragments) {
          whole.set(f, at)
          at += f.byteLength
        }
        this.fragments = null
        this.fragmentBytes = 0
        this.onData(whole)
        return true
      }
      case OP_PING:
        this.write(encodeServerFrame(OP_PONG, payload))
        return true
      case OP_PONG:
        return true
      case OP_CLOSE: {
        this.gotClose = true
        if (!this.sentClose) {
          this.sentClose = true
          // Echo the status code (RFC 6455 5.5.1); an empty close is answered with an empty close.
          this.write(encodeServerFrame(OP_CLOSE, payload.byteLength >= 2 ? payload.subarray(0, 2) : new Uint8Array(0)))
        }
        this.socket.end()
        return false
      }
      default:
        this.fail(1002, 'unknown opcode')
        return false
    }
  }

  sendData(data: Iterable<Uint8Array>): { sentBytes: number, canSendMore: boolean } {
    let sentBytes = 0
    let canSendMore = true
    for (const buf of data) {
      sentBytes += buf.byteLength
      canSendMore = this.write(encodeServerFrame(OP_BINARY, buf))
    }
    return { sentBytes, canSendMore }
  }

  sendReset(): void {
    // The same signal the stock transport sends for a reset (4006, the VoteTorrent websockets patch), then gone.
    if (!this.sentClose) {
      this.sentClose = true
      this.write(encodeServerFrame(OP_CLOSE, closePayload(4006, 'reset')))
    }
    this.socket.destroy()
  }

  async sendClose(options?: AbortOptions): Promise<void> {
    if (this.socketClosed) return
    if (!this.sentClose) {
      this.sentClose = true
      this.write(encodeServerFrame(OP_CLOSE, closePayload(1000)))
    }
    this.socket.end()
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        this.socket.destroy()
        resolve()
      }, WS_LISTEN_CLOSE_WAIT_MS)
      this.closedWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
    options?.signal?.throwIfAborted()
  }

  sendPause(): void {
    this.socket.pause?.()
  }

  sendResume(): void {
    this.socket.resume?.()
  }
}

// ---- The upgrade ----

/** The parsed upgrade request, or why it is refused (an HTTP status line). */
export function checkUpgradeRequest(head: string): { key: string } | { status: string, extra?: string } {
  const lines = head.split('\r\n')
  const requestLine = lines.shift() ?? ''
  if (!/^GET \S+ HTTP\/1\.1$/.test(requestLine)) return { status: '400 Bad Request' }
  const headers = new Map<string, string>()
  for (const line of lines) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const name = line.slice(0, at).trim().toLowerCase()
    const value = line.slice(at + 1).trim()
    headers.set(name, headers.has(name) ? `${headers.get(name)!}, ${value}` : value)
  }
  const tokens = (name: string) => (headers.get(name) ?? '').toLowerCase().split(',').map(t => t.trim())
  if (!tokens('upgrade').includes('websocket') || !tokens('connection').includes('upgrade')) {
    return { status: '426 Upgrade Required', extra: 'Upgrade: websocket\r\nConnection: Upgrade\r\n' }
  }
  if ((headers.get('sec-websocket-version') ?? '') !== '13') {
    return { status: '426 Upgrade Required', extra: 'Sec-WebSocket-Version: 13\r\n' }
  }
  const key = headers.get('sec-websocket-key') ?? ''
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key)) return { status: '400 Bad Request' }
  return { key }
}

// ---- The listener ----

function boundAddress(server: WsListenServer): { address: string, port: number } | null {
  const a = server.address() as { address?: unknown, port?: unknown } | string | null | undefined
  if (a === null || a === undefined || typeof a === 'string') return null
  if (typeof a.address !== 'string' || typeof a.port !== 'number') return null
  return { address: a.address, port: a.port }
}

function hostPortOf(ma: Multiaddr): { family: 'ip4' | 'ip6', host: string, port: number } {
  const parts = ma.toString().split('/')
  // ['', ip4|ip6, host, 'tcp', port, 'ws']
  return { family: parts[1] as 'ip4' | 'ip6', host: parts[2]!, port: Number(parts[4]) }
}

const isWildcard = (host: string) => host === '0.0.0.0' || host === '::'

class SocketWsListener extends TypedEventEmitter<ListenerEvents> implements Listener {
  private readonly log: Logger
  private readonly upgrader: Upgrader
  private readonly init: SocketWebSocketListenerInit
  private readonly maxMessageBytes: number
  private server: WsListenServer | null = null
  private family: 'ip4' | 'ip6' = 'ip4'
  private readonly sockets = new Set<WsListenSocket>()
  private readonly shutdown = new AbortController()
  private unsubscribe: (() => void) | null = null

  constructor(logger: ComponentLogger, upgrader: Upgrader, init: SocketWebSocketListenerInit) {
    super()
    this.log = logger.forComponent('votetorrent:socket-ws-listener')
    this.upgrader = upgrader
    this.init = init
    this.maxMessageBytes = init.maxMessageBytes ?? WS_LISTEN_MAX_MESSAGE_BYTES
  }

  async listen(ma: Multiaddr): Promise<void> {
    if (!WS_LISTEN_ADDR.test(ma.toString())) throw new Error('socket-ws-listener: only /ip4|ip6/<host>/tcp/<port>/ws')
    const { family, host, port } = hostPortOf(ma)
    this.family = family
    const server = this.init.net.createServer(socket => this.onSocket(socket))
    this.server = server
    await new Promise<void>((resolve, reject) => {
      let settled = false
      server.on('error', (err: Error) => {
        if (!settled) {
          settled = true
          reject(err)
          return
        }
        this.log.error('server error %e', err)
        this.safeDispatchEvent('error', { detail: err })
      })
      server.listen({ port, host }, () => {
        if (settled) return
        settled = true
        resolve()
      })
    })
    this.log('listening on %s', this.getAddrs().map(a => a.toString()).join(', '))
    this.safeDispatchEvent('listening')
    this.unsubscribe = this.init.onAddressesChanged?.(() => {
      if (this.server !== null) this.safeDispatchEvent('listening')
    }) ?? null
  }

  getAddrs(): Multiaddr[] {
    const server = this.server
    if (server === null) return []
    const bound = boundAddress(server)
    if (bound === null) return []
    const hosts = isWildcard(bound.address)
      ? (this.init.hostAddresses?.() ?? []).filter(h => (this.family === 'ip6' ? h.includes(':') : !h.includes(':')))
      : [bound.address]
    const out: Multiaddr[] = []
    for (const h of hosts) {
      try {
        out.push(multiaddr(`/${h.includes(':') ? 'ip6' : 'ip4'}/${h}/tcp/${bound.port}/ws`))
      } catch {
        // a host that does not parse is not advertised
      }
    }
    return out
  }

  updateAnnounceAddrs(): void {
    // Announce addresses are libp2p's own (appendAnnounce); this listener has nothing to rewrite.
  }

  async close(): Promise<void> {
    this.shutdown.abort()
    try {
      this.unsubscribe?.()
    } catch {
      // the caller's unsubscribe never stops a close
    }
    this.unsubscribe = null
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
    const server = this.server
    this.server = null
    if (server !== null) {
      await new Promise<void>(resolve => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })
    }
    this.safeDispatchEvent('close')
  }

  private onSocket(socket: WsListenSocket): void {
    if (this.shutdown.signal.aborted) {
      socket.destroy()
      return
    }
    if (this.init.admit !== undefined) {
      let ok = false
      try {
        ok = this.init.admit({ address: remoteIp(socket) }) === true
      } catch (err) {
        this.log('admit threw %e', err)
      }
      if (!ok) {
        socket.destroy()
        return
      }
    }
    this.sockets.add(socket)
    socket.setNoDelay?.(true)
    const queue = new ByteQueue()
    let upgraded = false
    const forget = () => {
      this.sockets.delete(socket)
    }
    socket.on('close', forget)
    socket.on('error', (err: Error) => {
      if (!upgraded) {
        this.log('socket error before upgrade %e', err)
        socket.destroy()
      }
    })
    const onData = (chunk: Uint8Array) => {
      if (upgraded) return
      queue.push(chunk)
      const end = queue.indexOfHeaderEnd(WS_LISTEN_MAX_HANDSHAKE_BYTES)
      if (end < 0) {
        if (queue.length >= WS_LISTEN_MAX_HANDSHAKE_BYTES) this.refuse(socket, '431 Request Header Fields Too Large')
        return
      }
      upgraded = true
      const head = asciiDecode(queue.take(end + 4)).slice(0, end)
      const rest = queue.length > 0 ? queue.take(queue.length) : new Uint8Array(0)
      this.upgrade(socket, head, rest)
    }
    socket.on('data', onData)
  }

  private refuse(socket: WsListenSocket, status: string, extra = ''): void {
    try {
      socket.write(ascii(`HTTP/1.1 ${status}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`))
    } catch {
      // the socket is going anyway
    }
    socket.end()
  }

  private upgrade(socket: WsListenSocket, head: string, rest: Uint8Array): void {
    const check = checkUpgradeRequest(head)
    if (!('key' in check)) {
      this.refuse(socket, check.status, check.extra)
      return
    }
    let remoteAddr: Multiaddr
    const ip = remoteIp(socket)
    try {
      remoteAddr = ipPortToMultiaddr(ip, socket.remotePort ?? 0).encapsulate('/ws')
    } catch (err) {
      this.log('no remote address %e', err)
      socket.destroy()
      return
    }
    try {
      // react-native-tcp-socket throws on a write to a closed socket (Node emits an error instead).
      socket.write(
        ascii(
          'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            `Sec-WebSocket-Accept: ${webSocketAcceptKey(check.key)}\r\n\r\n`,
        ),
      )
    } catch (err) {
      this.log('socket closed before the upgrade reply %e', err)
      socket.destroy()
      return
    }
    const conn = new SocketWsConnection({
      socket,
      remoteAddr,
      log: this.log.newScope('connection'),
      initial: rest,
      maxMessageBytes: this.maxMessageBytes,
    })
    this.log('inbound connection %s', remoteAddr.toString())
    this.upgrader.upgradeInbound(conn, { signal: this.shutdown.signal }).then(
      () => {
        try {
          this.init.onInboundConnection?.({ address: ip })
        } catch (err) {
          this.log('onInboundConnection threw %e', err)
        }
      },
      (err: unknown) => {
        this.log('inbound upgrade failed %e', err)
        conn.abort(err instanceof Error ? err : new Error(String(err)))
      },
    )
  }
}

/** The socket's remote IP, an IPv4-mapped IPv6 address unwrapped; '' when the socket has none. */
function remoteIp(socket: WsListenSocket): string {
  return (socket.remoteAddress ?? '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1')
}

// ---- The transports ----

interface TransportComponents {
  logger: ComponentLogger
}

class SocketWsListenTransport implements Transport {
  readonly [Symbol.toStringTag] = '@votetorrent/socket-ws-listener'
  readonly [transportSymbol] = true as const
  readonly [serviceCapabilities]: string[] = ['@libp2p/transport']

  constructor(
    private readonly components: TransportComponents,
    private readonly init: SocketWebSocketListenerInit,
  ) {}

  async dial(): Promise<never> {
    throw new Error('socket-ws-listener only listens; dialing is the stock WebSocket transport')
  }

  createListener(options: CreateListenerOptions): Listener {
    return new SocketWsListener(this.components.logger, options.upgrader, this.init)
  }

  listenFilter(addrs: Multiaddr[]): Multiaddr[] {
    return addrs.filter(a => WS_LISTEN_ADDR.test(a.toString()))
  }

  dialFilter(): Multiaddr[] {
    return []
  }
}

/** The listen-only transport, as a libp2p transport factory. */
export function socketWebSocketListener(init: SocketWebSocketListenerInit): (components: TransportComponents) => Transport {
  if (init === null || typeof init !== 'object' || typeof init.net?.createServer !== 'function') {
    throw new TypeError('socketWebSocketListener needs a net-style createServer')
  }
  if (init.maxMessageBytes !== undefined && (!Number.isInteger(init.maxMessageBytes) || init.maxMessageBytes < 1024)) {
    throw new TypeError('socketWebSocketListener maxMessageBytes must be a whole number >= 1024')
  }
  return components => new SocketWsListenTransport(components, init)
}
