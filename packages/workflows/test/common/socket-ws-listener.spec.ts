// socket-ws-listener: the phone's WebSocket listener (T4-phone), driven here over node:net, which has the same
// socket API react-native-tcp-socket gives a phone. Three layers: the RFC 6455 upgrade and frames against a raw
// socket; real libp2p nodes whose stock WebSocket transport dials it; and the relay case the whole thing is for
// (spike 111 L1, now through this listener): a holder reserves on it and 4 MiB crosses the circuit unlimited.
import { expect } from 'chai'
import net from 'node:net'
import { randomBytes } from 'node:crypto'
import { createLibp2p, type Libp2p } from 'libp2p'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { identify } from '@libp2p/identify'
import { webSockets } from '@libp2p/websockets'
import { circuitRelayServer, circuitRelayTransport } from '@libp2p/circuit-relay-v2'
import { defaultLogger } from '@libp2p/logger'
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr'
import type { MultiaddrConnection, Upgrader } from '@libp2p/interface'
import { networkInterfaces } from 'node:os'
import { createPhoneRelayGate, PHONE_RELAY_LISTEN, type PhoneRelayGate } from '../../src/common/phone-relay.js'
import {
  checkUpgradeRequest,
  dialOnlyTransport,
  encodeServerFrame,
  socketWebSocketListener,
  webSocketAcceptKey,
} from '../../src/common/socket-ws-listener.js'

const nodeNet = net as unknown as Parameters<typeof socketWebSocketListener>[0]['net']

// ---- raw-socket helpers ----

function clientFrame (opcode: number, payload: Uint8Array, opts: { fin?: boolean, masked?: boolean } = {}): Buffer {
  const fin = opts.fin ?? true
  const masked = opts.masked ?? true
  const len = payload.byteLength
  const ext = len < 126 ? 0 : len < 65536 ? 2 : 8
  const head = Buffer.alloc(2 + ext + (masked ? 4 : 0))
  head[0] = (fin ? 0x80 : 0) | opcode
  head[1] = (masked ? 0x80 : 0) | (len < 126 ? len : len < 65536 ? 126 : 127)
  if (ext === 2) head.writeUInt16BE(len, 2)
  if (ext === 8) head.writeBigUInt64BE(BigInt(len), 2)
  const body = Buffer.from(payload)
  if (masked) {
    const mask = randomBytes(4)
    mask.copy(head, 2 + ext)
    for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3]!
  }
  return Buffer.concat([head, body])
}

/** Parses unmasked server frames out of a byte buffer. */
function serverFrames (buf: Buffer): Array<{ opcode: number, payload: Buffer }> {
  const out: Array<{ opcode: number, payload: Buffer }> = []
  let at = 0
  while (at + 2 <= buf.length) {
    const opcode = buf[at]! & 0x0f
    let len = buf[at + 1]! & 0x7f
    let h = 2
    if (len === 126) { len = buf.readUInt16BE(at + 2); h = 4 }
    if (len === 127) { len = Number(buf.readBigUInt64BE(at + 2)); h = 10 }
    if (at + h + len > buf.length) break
    out.push({ opcode, payload: buf.subarray(at + h, at + h + len) })
    at += h + len
  }
  return out
}

const KEY = 'dGhlIHNhbXBsZSBub25jZQ=='
const upgradeRequest = (extra = '', key = KEY, version = '13') =>
  `GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: ${version}\r\n${extra}\r\n`

/** A listener with a fake upgrader that hands each accepted connection to the test. */
async function rawListener () {
  const conns: MultiaddrConnection[] = []
  const upgrader = {
    upgradeInbound: async (maConn: MultiaddrConnection) => { conns.push(maConn) },
  } as unknown as Upgrader
  const transport = socketWebSocketListener({ net: nodeNet })({ logger: defaultLogger() })
  const listener = transport.createListener({ upgrader })
  await listener.listen(multiaddr('/ip4/127.0.0.1/tcp/0/ws'))
  const port = Number(listener.getAddrs()[0]!.toString().split('/')[4])
  return { listener, conns, port }
}

function rawClient (port: number) {
  const socket = net.connect(port, '127.0.0.1')
  let received = Buffer.alloc(0)
  socket.on('data', (d: Buffer) => { received = Buffer.concat([received, d]) })
  const closed = new Promise<void>(resolve => socket.on('close', () => resolve()))
  socket.on('error', () => {})
  return {
    socket,
    closed,
    received: () => received,
    waitFor: async (pred: (b: Buffer) => boolean, ms = 3000) => {
      const end = Date.now() + ms
      while (!pred(received)) {
        if (Date.now() > end) throw new Error(`timed out; got ${received.length} bytes: ${received.subarray(0, 200).toString('latin1')}`)
        await new Promise(r => setTimeout(r, 10))
      }
    },
  }
}

const afterHead = (b: Buffer) => { const i = b.indexOf('\r\n\r\n'); return i < 0 ? Buffer.alloc(0) : b.subarray(i + 4) }

describe('socket-ws-listener: the upgrade and frames (raw socket)', () => {
  it('S1 the RFC 6455 sample key gives the sample accept value', () => {
    expect(webSocketAcceptKey(KEY)).to.equal('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  })

  it('S2 a valid upgrade gets 101 with the accept key; the bytes after it are frames', async () => {
    const { listener, conns, port } = await rawListener()
    try {
      const c = rawClient(port)
      // The upgrade and a first binary frame in ONE write: the frame must not be lost with the head.
      c.socket.write(Buffer.concat([Buffer.from(upgradeRequest()), clientFrame(2, Buffer.from('hello'))]))
      await c.waitFor(b => b.includes('\r\n\r\n'))
      const head = c.received().toString('latin1')
      expect(head).to.match(/^HTTP\/1\.1 101 Switching Protocols\r\n/)
      expect(head).to.include('Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n')
      await new Promise(r => setTimeout(r, 50))
      expect(conns).to.have.length(1)
      const got: Uint8Array[] = []
      conns[0]!.addEventListener('message', (e: any) => { got.push(e.data.subarray ? e.data.subarray() : e.data) })
      c.socket.write(clientFrame(2, Buffer.from('world')))
      await new Promise(r => setTimeout(r, 50))
      // The frame that came with the upgrade was held until a reader attached, then delivered first.
      const text = got.map(g => Buffer.from(g).toString()).join('|')
      expect(text).to.equal('hello|world')
      c.socket.destroy()
    } finally {
      await listener.close()
    }
  })

  it('S3 the first frame sent in the same write as the upgrade reaches the connection', async () => {
    const { listener, conns, port } = await rawListener()
    try {
      const conn = new Promise<MultiaddrConnection>(resolve => {
        const t = setInterval(() => { if (conns[0]) { clearInterval(t); resolve(conns[0]) } }, 5)
      })
      const c = rawClient(port)
      c.socket.write(Buffer.concat([Buffer.from(upgradeRequest()), clientFrame(2, Buffer.from('first'))]))
      const m = await conn
      // onData before a listener: AbstractMessageStream buffers it until read; read it back through the stream API.
      const got: string[] = []
      m.addEventListener('message', (e: any) => { got.push(Buffer.from(e.data.subarray ? e.data.subarray() : e.data).toString()) })
      await new Promise(r => setTimeout(r, 50))
      expect(got.join('|')).to.equal('first')
      c.socket.destroy()
    } finally {
      await listener.close()
    }
  })

  it('S4 fragmented messages are reassembled; a ping between fragments gets a pong with its payload', async () => {
    const { listener, conns, port } = await rawListener()
    try {
      const c = rawClient(port)
      c.socket.write(upgradeRequest())
      await c.waitFor(b => b.includes('\r\n\r\n'))
      await new Promise(r => setTimeout(r, 30))
      const got: string[] = []
      conns[0]!.addEventListener('message', (e: any) => { got.push(Buffer.from(e.data.subarray ? e.data.subarray() : e.data).toString()) })
      c.socket.write(clientFrame(2, Buffer.from('frag-'), { fin: false }))
      c.socket.write(clientFrame(9, Buffer.from('p1')))
      c.socket.write(clientFrame(0, Buffer.from('ment'), { fin: true }))
      await c.waitFor(b => serverFrames(afterHead(b)).some(f => f.opcode === 0xa))
      const pong = serverFrames(afterHead(c.received())).find(f => f.opcode === 0xa)!
      expect(pong.payload.toString()).to.equal('p1')
      await new Promise(r => setTimeout(r, 30))
      expect(got).to.deep.equal(['frag-ment'])
      c.socket.destroy()
    } finally {
      await listener.close()
    }
  })

  it('S5 payloads of 125, 126, 65535, 65536 and 1 MiB bytes cross both ways intact', async () => {
    const { listener, conns, port } = await rawListener()
    try {
      const c = rawClient(port)
      c.socket.write(upgradeRequest())
      await c.waitFor(b => b.includes('\r\n\r\n'))
      await new Promise(r => setTimeout(r, 30))
      const conn = conns[0]!
      const got: Buffer[] = []
      conn.addEventListener('message', (e: any) => { got.push(Buffer.from(e.data.subarray ? e.data.subarray() : e.data)) })
      const sizes = [125, 126, 65535, 65536, 1024 * 1024]
      const bodies = sizes.map(n => randomBytes(n))
      for (const b of bodies) c.socket.write(clientFrame(2, b))
      const total = sizes.reduce((a, b) => a + b, 0)
      const end = Date.now() + 5000
      while (got.reduce((a, b) => a + b.length, 0) < total && Date.now() < end) await new Promise(r => setTimeout(r, 10))
      expect(Buffer.concat(got).equals(Buffer.concat(bodies))).to.equal(true)
      // Server to client: each send becomes one unmasked binary frame.
      for (const b of bodies) conn.send(b)
      await c.waitFor(b => serverFrames(afterHead(b)).length >= sizes.length, 5000)
      const frames = serverFrames(afterHead(c.received()))
      expect(frames.map(f => f.opcode)).to.deep.equal(sizes.map(() => 2))
      expect(frames.map(f => f.payload.length)).to.deep.equal(sizes)
      expect(Buffer.concat(frames.map(f => f.payload)).equals(Buffer.concat(bodies))).to.equal(true)
      c.socket.destroy()
    } finally {
      await listener.close()
    }
  })

  it('S6 an unmasked client frame is a protocol error: close 1002 and the socket ends', async () => {
    const { listener, port } = await rawListener()
    try {
      const c = rawClient(port)
      c.socket.write(upgradeRequest())
      await c.waitFor(b => b.includes('\r\n\r\n'))
      c.socket.write(clientFrame(2, Buffer.from('x'), { masked: false }))
      await c.closed
      const close = serverFrames(afterHead(c.received())).find(f => f.opcode === 8)!
      expect(close.payload.readUInt16BE(0)).to.equal(1002)
    } finally {
      await listener.close()
    }
  })

  it('S7 a client close is echoed and the connection ends cleanly', async () => {
    const { listener, conns, port } = await rawListener()
    try {
      const c = rawClient(port)
      c.socket.write(upgradeRequest())
      await c.waitFor(b => b.includes('\r\n\r\n'))
      await new Promise(r => setTimeout(r, 30))
      const statusSeen = new Promise<string>(resolve => conns[0]!.addEventListener('close', (e: any) => resolve(e.error ? 'error' : 'clean')))
      const code = Buffer.alloc(2)
      code.writeUInt16BE(1000)
      c.socket.write(clientFrame(8, code))
      await c.closed
      const close = serverFrames(afterHead(c.received())).find(f => f.opcode === 8)!
      expect(close.payload.readUInt16BE(0)).to.equal(1000)
      expect(await statusSeen).to.equal('clean')
    } finally {
      await listener.close()
    }
  })

  it('S8 a frame over maxMessageBytes is refused with 1009', async () => {
    const conns: MultiaddrConnection[] = []
    const upgrader = { upgradeInbound: async (m: MultiaddrConnection) => { conns.push(m) } } as unknown as Upgrader
    const listener = socketWebSocketListener({ net: nodeNet, maxMessageBytes: 2048 })({ logger: defaultLogger() }).createListener({ upgrader })
    await listener.listen(multiaddr('/ip4/127.0.0.1/tcp/0/ws'))
    try {
      const c = rawClient(Number(listener.getAddrs()[0]!.toString().split('/')[4]))
      c.socket.write(upgradeRequest())
      await c.waitFor(b => b.includes('\r\n\r\n'))
      c.socket.write(clientFrame(2, randomBytes(4096)))
      await c.closed
      const close = serverFrames(afterHead(c.received())).find(f => f.opcode === 8)!
      expect(close.payload.readUInt16BE(0)).to.equal(1009)
    } finally {
      await listener.close()
    }
  })

  it('S9 refusals: a plain GET 426, a wrong version 426 naming 13, a bad key 400, an oversized head 431', async () => {
    const { listener, conns, port } = await rawListener()
    try {
      const cases: Array<[string, RegExp]> = [
        ['GET / HTTP/1.1\r\nHost: x\r\n\r\n', /^HTTP\/1\.1 426 /],
        [upgradeRequest('', KEY, '8'), /^HTTP\/1\.1 426 [^]*Sec-WebSocket-Version: 13/],
        [upgradeRequest('', 'short'), /^HTTP\/1\.1 400 /],
        [`GET / HTTP/1.1\r\nX: ${'a'.repeat(9000)}`, /^HTTP\/1\.1 431 /],
      ]
      for (const [req, want] of cases) {
        const c = rawClient(port)
        c.socket.write(req)
        await c.closed
        expect(c.received().toString('latin1')).to.match(want)
      }
      expect(conns).to.have.length(0)
    } finally {
      await listener.close()
    }
  })

  it('S10 checkUpgradeRequest folds repeated headers and matches tokens case-insensitively', () => {
    const head = upgradeRequest().replace('Connection: Upgrade', 'Connection: keep-alive\r\nconnection: UPGRADE').trimEnd()
    expect(checkUpgradeRequest(head)).to.deep.equal({ key: KEY })
  })

  it('S11 encodeServerFrame uses the 7-bit, 16-bit and 64-bit length forms at their boundaries', () => {
    const at = (n: number) => encodeServerFrame(2, new Uint8Array(n))
    expect(at(125).subarray(0, 2)).to.deep.equal(new Uint8Array([0x82, 125]))
    expect(Array.from(at(126).subarray(0, 4))).to.deep.equal([0x82, 126, 0, 126])
    expect(Array.from(at(65535).subarray(0, 4))).to.deep.equal([0x82, 126, 0xff, 0xff])
    expect(Array.from(at(65536).subarray(0, 10))).to.deep.equal([0x82, 127, 0, 0, 0, 0, 0, 1, 0, 0])
  })

  it('S12 a wildcard bind advertises the injected host addresses of its family; a closed listener none', async () => {
    const upgrader = { upgradeInbound: async () => {} } as unknown as Upgrader
    const listener = socketWebSocketListener({ net: nodeNet, hostAddresses: () => ['192.168.10.5', 'fe80::1', '10.0.0.7'] })({ logger: defaultLogger() })
      .createListener({ upgrader })
    await listener.listen(multiaddr('/ip4/0.0.0.0/tcp/0/ws'))
    const addrs = listener.getAddrs().map(a => a.toString())
    expect(addrs).to.have.length(2)
    expect(addrs[0]).to.match(/^\/ip4\/192\.168\.10\.5\/tcp\/\d+\/ws$/)
    expect(addrs[1]).to.match(/^\/ip4\/10\.0\.0\.7\/tcp\/\d+\/ws$/)
    await listener.close()
    expect(listener.getAddrs()).to.deep.equal([])
  })

  it('S13 the transport claims only plain /ws listen addresses and dials nothing; dialOnlyTransport claims none', () => {
    const t = socketWebSocketListener({ net: nodeNet })({ logger: defaultLogger() })
    const addrs = ['/ip4/1.2.3.4/tcp/1/ws', '/ip4/1.2.3.4/tcp/1/wss', '/ip4/1.2.3.4/tcp/1', '/ip4/1.2.3.4/tcp/1/ws/p2p-circuit'].map(a => multiaddr(a))
    expect(t.listenFilter(addrs).map(a => a.toString())).to.deep.equal(['/ip4/1.2.3.4/tcp/1/ws'])
    expect(t.dialFilter(addrs)).to.deep.equal([])
    const stock = dialOnlyTransport(webSockets())({ logger: defaultLogger() } as never)
    expect(stock.listenFilter(addrs)).to.deep.equal([])
    expect(stock.dialFilter(addrs).map(a => a.toString())).to.include('/ip4/1.2.3.4/tcp/1/ws')
  })

  it('S14 dialOnlyTransport keeps dialing after cadre-core rewrites both filters on it (no listenFilter write reaches the inner transport)', () => {
    const t = dialOnlyTransport(webSockets())({ logger: defaultLogger() } as never) as unknown as {
      dialFilter: (a: ReturnType<typeof multiaddr>[]) => ReturnType<typeof multiaddr>[]
      listenFilter: (a: ReturnType<typeof multiaddr>[]) => ReturnType<typeof multiaddr>[]
    }
    // What cadre-core's admitHttpPath does to every transport in the list.
    const widen = (f: (a: ReturnType<typeof multiaddr>[]) => ReturnType<typeof multiaddr>[]) => (a: ReturnType<typeof multiaddr>[]) => f(a)
    t.dialFilter = widen(t.dialFilter.bind(t))
    t.listenFilter = widen(t.listenFilter.bind(t))
    const addrs = ['/dns4/relay.example/tcp/443/wss', '/ip4/1.2.3.4/tcp/1/ws'].map(a => multiaddr(a))
    expect(t.dialFilter(addrs).map(a => a.toString())).to.deep.equal(['/dns4/relay.example/tcp/443/wss', '/ip4/1.2.3.4/tcp/1/ws'])
    expect(t.listenFilter(addrs)).to.deep.equal([])
    Object.defineProperty(t, 'listenFilter', { value: (a: unknown[]) => a, configurable: true, writable: true })
    expect(t.listenFilter(addrs)).to.deep.equal([])
    expect(t.dialFilter(addrs)).to.have.length(2)
  })
})

// ---- libp2p ----

const nodes: Libp2p[] = []

async function phoneLike (relay: boolean): Promise<Libp2p> {
  // What a phone would run: the stock WebSocket transport for dials only, this listener for listening.
  const node = await createLibp2p({
    addresses: { listen: ['/ip4/127.0.0.1/tcp/0/ws'] },
    transports: [dialOnlyTransport(webSockets()), socketWebSocketListener({ net: nodeNet }), circuitRelayTransport()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionGater: { denyDialMultiaddr: async () => false },
    services: {
      identify: identify(),
      ...(relay ? { relay: circuitRelayServer({ reservations: { applyDefaultLimit: false, maxReservations: 4 } }) } : {}),
    },
  })
  nodes.push(node)
  return node
}

async function stockClient (listen: string[] = []): Promise<Libp2p> {
  const node = await createLibp2p({
    addresses: { listen },
    transports: [webSockets(), circuitRelayTransport()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionGater: { denyDialMultiaddr: async () => false },
    services: { identify: identify() },
  })
  nodes.push(node)
  return node
}

const BULK = 4 * 1024 * 1024
const PROTO = '/vt-test/bulk/1.0.0'

/** The remote end reads everything, then writes back the byte count and a checksum. */
async function serveBulk (node: Libp2p): Promise<void> {
  await node.handle(PROTO, async (stream: any) => {
    let n = 0
    let sum = 0
    for await (const chunk of stream) {
      const bytes: Uint8Array = chunk.subarray ? chunk.subarray() : chunk
      n += bytes.byteLength
      for (let i = 0; i < bytes.byteLength; i += 4096) sum = (sum + bytes[i]!) >>> 0
    }
    stream.send(new TextEncoder().encode(`${n}:${sum}`))
    await stream.close()
  })
}

async function sendBulk (node: Libp2p, to: Multiaddr): Promise<{ reply: string, expected: string, limited: unknown }> {
  const stream: any = await node.dialProtocol(to, PROTO, { signal: AbortSignal.timeout(30_000) })
  const conn = node.getConnections().find(c => c.id === stream.id?.split?.(':')[0]) ?? node.getConnections().find(c => c.remoteAddr.toString().includes('p2p-circuit') === to.toString().includes('p2p-circuit'))
  const data = randomBytes(BULK)
  let sum = 0
  for (let i = 0; i < data.byteLength; i += 4096) sum = (sum + data[i]!) >>> 0
  for (let at = 0; at < data.byteLength; at += 64 * 1024) {
    if (!stream.send(data.subarray(at, at + 64 * 1024))) await new Promise(r => stream.addEventListener('drain', r, { once: true }))
  }
  await stream.close()
  let reply = ''
  for await (const chunk of stream) reply += new TextDecoder().decode(chunk.subarray ? chunk.subarray() : chunk)
  return { reply, expected: `${BULK}:${sum}`, limited: conn?.limits }
}

describe('socket-ws-listener: real libp2p nodes', function () {
  this.timeout(60_000)
  afterEach(async () => {
    await Promise.all(nodes.splice(0).map(async n => n.stop().catch(() => {})))
  })

  it('L1 a phone-like node listens on /ws; a stock WebSocket client dials it, and 4 MiB crosses intact', async () => {
    const phone = await phoneLike(false)
    await serveBulk(phone)
    const addrs = phone.getMultiaddrs().map(a => a.toString())
    expect(addrs.some(a => /^\/ip4\/127\.0\.0\.1\/tcp\/\d+\/ws\/p2p\//.test(a))).to.equal(true)
    const client = await stockClient()
    const r = await sendBulk(client, phone.getMultiaddrs()[0]!)
    expect(r.reply).to.equal(r.expected)
  })

  it('L2 the phone-like node relays: a holder reserves on it, and 4 MiB crosses the circuit on an unlimited connection', async () => {
    const relay = await phoneLike(true)
    const relayAddr = relay.getMultiaddrs()[0]!
    const holder = await stockClient([`${relayAddr.toString()}/p2p-circuit`])
    await serveBulk(holder)
    const end = Date.now() + 15_000
    let circuit: Multiaddr | undefined
    while (circuit === undefined && Date.now() < end) {
      circuit = holder.getMultiaddrs().find(a => a.toString().includes('/p2p-circuit'))
      if (circuit === undefined) await new Promise(r => setTimeout(r, 100))
    }
    expect(circuit, 'holder got a reservation on the phone-like relay').to.not.equal(undefined)
    expect(circuit!.toString()).to.include(relay.peerId.toString())
    const dialer = await stockClient()
    const r = await sendBulk(dialer, circuit!)
    expect(r.reply).to.equal(r.expected)
    const relayed = dialer.getConnections(holder.peerId).find(c => c.remoteAddr.toString().includes('/p2p-circuit'))
    expect(relayed, 'the transfer went through the circuit').to.not.equal(undefined)
    expect(relayed!.limits ?? null).to.equal(null)
  })

  it('L3 a phone-like node dials another phone-like node through the stock transport it kept for dialing', async () => {
    const a = await phoneLike(false)
    const b = await phoneLike(false)
    await serveBulk(b)
    const r = await sendBulk(a, b.getMultiaddrs()[0]!)
    expect(r.reply).to.equal(r.expected)
  })
})

// ---- the phone relay gate on a real node ----

/** This host's first non-internal IPv4 address (the phone's Wi-Fi address stand-in), or null. */
function lanIpv4 (): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family === 'IPv4' && !i.internal && !i.address.startsWith('169.254.')) return i.address
    }
  }
  return null
}

async function gatedPhone (gate: PhoneRelayGate): Promise<Libp2p> {
  // What the apps build: a wildcard bind whose addresses, sockets, reservations and circuits the gate decides.
  const node = await createLibp2p({
    addresses: { listen: [PHONE_RELAY_LISTEN] },
    transports: [
      dialOnlyTransport(webSockets()),
      socketWebSocketListener({
        net: nodeNet,
        hostAddresses: gate.hostAddresses,
        admit: gate.admit,
        onInboundConnection: gate.onInboundConnection,
        onAddressesChanged: gate.onAddressesChanged,
      }),
      circuitRelayTransport(),
    ],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    connectionGater: gate.connectionGater,
    services: { identify: identify(), relay: circuitRelayServer({ reservations: { applyDefaultLimit: false, maxReservations: 4 } }) },
  })
  nodes.push(node)
  return node
}

async function reserveOn (holder: Libp2p, relayAddr: Multiaddr, ms: number): Promise<Multiaddr | undefined> {
  // libp2p has no public listen(); the transport manager adds a listener on a running node.
  const tm = (holder as unknown as { components: { transportManager: { listen(a: Multiaddr[]): Promise<void> } } }).components.transportManager
  await tm.listen([multiaddr(`${relayAddr.toString()}/p2p-circuit`)]).catch(() => {})
  const end = Date.now() + ms
  while (Date.now() < end) {
    const c = holder.getMultiaddrs().find(a => a.toString().includes('/p2p-circuit'))
    if (c !== undefined) return c
    await new Promise(r => setTimeout(r, 100))
  }
  return undefined
}

describe('socket-ws-listener + phone relay gate: real libp2p nodes', function () {
  this.timeout(60_000)
  const lan = lanIpv4()
  before(function () {
    if (lan === null) this.skip()
  })
  afterEach(async () => {
    await Promise.all(nodes.splice(0).map(async n => n.stop().catch(() => {})))
  })

  function rig (otherMachine: boolean) {
    const state = { fg: true, members: 0 }
    const gate = createPhoneRelayGate({
      foreground: () => state.fg,
      network: () => ({ unmetered: true, ipv4: lan }),
      readMembers: async () => state.members,
      // On one host the client's source address IS the relay's, so the test says which dials count.
      isFromOtherMachine: () => otherMachine,
    })
    return { state, gate }
  }

  function boundPort (n: Libp2p): number {
    const l = (n as unknown as { components: { transportManager: { getListeners(): Array<{ server?: { address(): { port: number } } }> } } }).components.transportManager.getListeners()
    for (const x of l) {
      const a = (x as any).server?.address?.()
      if (a && typeof a.port === 'number') return a.port
    }
    throw new Error('no bound port')
  }

  async function rawUpgradeReply (host: string, port: number): Promise<string> {
    return await new Promise(resolve => {
      let got = ''
      const s = net.connect({ host, port }, () => {
        s.write('GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
      })
      s.on('data', d => { got += d.toString('latin1') })
      s.on('error', () => resolve(got))
      s.on('close', () => resolve(got))
      setTimeout(() => { s.destroy(); resolve(got) }, 3_000)
    })
  }

  const wsAddr = (n: Libp2p) => n.getMultiaddrs().find(a => a.toString().startsWith(`/ip4/${lan}/tcp/`) && a.toString().includes('/ws/p2p/'))

  it('L4 closed gate: the phone advertises no address and refuses a socket on its port', async () => {
    const { gate } = rig(true)
    const phone = await gatedPhone(gate)
    await gate.refreshMembers() // members still 0
    expect(wsAddr(phone)).to.equal(undefined)
    // The port is bound (wildcard) but the socket is destroyed before the upgrade: a raw upgrade gets no reply.
    const port = boundPort(phone)
    const reply = await rawUpgradeReply(lan!, port)
    expect(reply).to.equal('')
    expect(gate.refusal()).to.equal('no-direct-addr')
  })

  it('L5 open gate: the phone advertises its address; a dial confirms it; then a holder reserves and 4 MiB crosses the circuit', async () => {
    const { gate, state } = rig(true)
    const phone = await gatedPhone(gate)
    state.members = 5
    await gate.refreshMembers()
    const addr = wsAddr(phone)
    expect(addr, 'the address is advertised once the gate may advertise').to.not.equal(undefined)
    expect(gate.refusal()).to.equal('no-direct-addr')
    expect(await rawUpgradeReply(lan!, boundPort(phone)), 'the same raw upgrade L4 sends is answered once admitted').to.match(/^HTTP\/1\.1 101 /)

    const holder = await stockClient()
    await serveBulk(holder)
    await holder.dial(addr!, { signal: AbortSignal.timeout(10_000) })
    const end = Date.now() + 5_000
    while (gate.refusal() !== null && Date.now() < end) await new Promise(r => setTimeout(r, 50))
    expect(gate.refusal(), 'the inbound dial confirmed the address').to.equal(null)

    const circuit = await reserveOn(holder, addr!, 15_000)
    expect(circuit, 'holder got a reservation on the gated phone').to.not.equal(undefined)
    const dialer = await stockClient()
    const r = await sendBulk(dialer, circuit!)
    expect(r.reply).to.equal(r.expected)
  })

  it('L6 advertised but unconfirmed: a dial from the same machine does not confirm, and the reservation is refused', async () => {
    const { gate, state } = rig(false)
    const phone = await gatedPhone(gate)
    state.members = 5
    await gate.refreshMembers()
    const addr = wsAddr(phone)
    expect(addr).to.not.equal(undefined)
    const holder = await stockClient()
    await holder.dial(addr!, { signal: AbortSignal.timeout(10_000) })
    await new Promise(r => setTimeout(r, 300))
    expect(gate.refusal()).to.equal('no-direct-addr')
    const circuit = await reserveOn(holder, addr!, 4_000)
    expect(circuit, 'no reservation while unconfirmed').to.equal(undefined)
  })

  it('L7 background: the address is withdrawn, a new socket is refused, and a new reservation is refused', async () => {
    const { gate, state } = rig(true)
    const phone = await gatedPhone(gate)
    state.members = 5
    await gate.refreshMembers()
    const addr = wsAddr(phone)!
    const first = await stockClient()
    await first.dial(addr, { signal: AbortSignal.timeout(10_000) })
    const end = Date.now() + 5_000
    while (gate.refusal() !== null && Date.now() < end) await new Promise(r => setTimeout(r, 50))
    expect(gate.refusal()).to.equal(null)

    state.fg = false
    gate.changed()
    expect(gate.refusal()).to.equal('background')
    expect(wsAddr(phone), 'no address while in the background').to.equal(undefined)
    const second = await stockClient()
    let refused = false
    try {
      await second.dial(addr, { signal: AbortSignal.timeout(5_000) })
    } catch {
      refused = true
    }
    expect(refused, 'a new socket is refused in the background').to.equal(true)
    const circuit = await reserveOn(first, addr, 4_000)
    expect(circuit, 'no reservation in the background, even on a connection made before').to.equal(undefined)
  })
})
