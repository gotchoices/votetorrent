// common-read-silence-patch.spec.ts: the read-silence part of the repo's @optimystic/db-p2p yarn patch.
// A phone whose app is suspended keeps its connection open and answers nothing; stock db-p2p waits its
// whole dial deadline (42.5 s on our links) for it. The patch gives a read to another peer after 5 s.
// Runs against the INSTALLED package with a fake libp2p, so it fails on stock bytes.
import { mock } from 'node:test'
import { expect } from 'chai'
import { generateKeyPair } from '@libp2p/crypto/keys'
import { peerIdFromPrivateKey } from '@libp2p/peer-id'
import { Libp2pKeyPeerNetwork, RepoClient } from '@optimystic/db-p2p'

type Reply = { afterMs?: number; restAfterMs?: number } | 'silent'

const REPLY = new TextEncoder().encode(JSON.stringify({ b1: { state: {} } }))
const KEY = new Uint8Array(32) as never
const GET = { blockIds: ['b1'] } as never

const newPeer = async () => peerIdFromPrivateKey(await generateKeyPair('Ed25519'))
type Peer = Awaited<ReturnType<typeof newPeer>>

const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })
/** Lets every promise reaction queued so far run; `setImmediate` is not mocked. */
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => { setImmediate(resolve) }) }
/** Moves the mocked clock on one second at a time, as an awake device sees it. */
const pass = async (seconds: number) => {
  for (let i = 0; i < seconds; i++) { mock.timers.tick(1_000); await settle() }
}

function streamOf(reply: Exclude<Reply, 'silent'>) {
  let fail: ((reason: unknown) => void) | undefined
  const aborted = new Promise<never>((_, reject) => { fail = reject })
  aborted.catch(() => {})
  return {
    status: 'open',
    send: () => true,
    close: async () => {},
    abort: (reason: unknown) => fail?.(reason),
    async * [Symbol.asyncIterator]() {
      await Promise.race([wait(reply.afterMs ?? 0), aborted])
      yield Uint8Array.of(REPLY.length)
      if (reply.restAfterMs) await Promise.race([wait(reply.restAfterMs), aborted])
      yield REPLY
    },
  }
}

async function rig(replies: Reply[]) {
  const self = await newPeer()
  const peers = await Promise.all(replies.map(newPeer))
  const connected = new Set<Peer>(peers)
  const network = new Libp2pKeyPeerNetwork({
    peerId: self,
    addEventListener: () => {},
    getConnections: () => [...connected].map(remotePeer => ({ remotePeer })),
  } as never, 4)
  // A suspended peer's stream never opens, and the open ignores the caller's abort.
  network.connect = (async (peer: Peer) => {
    const reply = replies[peers.findIndex(p => p.equals(peer))]!
    return reply === 'silent' ? await new Promise(() => {}) : streamOf(reply)
  }) as never
  const ask = (peer: Peer, op: 'get' | 'cancel' = 'get') => {
    const seen: { value?: unknown; error?: Error } = {}
    const client = RepoClient.create(peer, network)
    const options = { expiration: Date.now() + 132_000 }
    const sent: Promise<unknown> = op === 'get'
      ? client.get(GET, options)
      : client.cancel({ actionId: 'a1', blockIds: ['b1'] } as never, options)
    sent.then(value => { seen.value = value }, error => { seen.error = error })
    return seen
  }
  const pick = async (intent: 'read' | 'write', excludedPeers: Peer[] = []) =>
    (await network.findCoordinator(KEY, { intent, excludedPeers } as never)).toString()
  return { peers, connected, ask, pick }
}

describe('db-p2p patch: a read leaves a silent peer', () => {
  beforeEach(() => { mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] }) })
  afterEach(() => { mock.timers.reset() })

  it('gives up after 5 s when another peer is connected, and asks that peer next', async () => {
    const { peers: [a, b], ask, pick } = await rig(['silent', {}])
    const read = ask(a!)
    await pass(4)
    expect(read.error).to.equal(undefined)
    await pass(1)
    expect(read.error?.message).to.match(/^read silence: /)
    expect(await pick('read')).to.equal(b!.toString())
  })

  it('leaves the silent peer in place for a write', async () => {
    const { peers: [a], ask, pick } = await rig(['silent', {}])
    ask(a!)
    await pass(5)
    expect(await pick('write')).to.equal(a!.toString())
  })

  it('does not end a write to a silent peer', async () => {
    const { peers: [a], ask } = await rig(['silent', {}])
    const write = ask(a!, 'cancel')
    await pass(30)
    expect(write).to.deep.equal({})
  })

  it('waits for the only connected peer, however slow', async () => {
    const { peers: [a], ask } = await rig([{ afterMs: 20_000 }])
    const read = ask(a!)
    await pass(19)
    expect(read).to.deep.equal({})
    await pass(2)
    expect(read.value).to.deep.equal({ b1: { state: {} } })
  })

  it('never cuts off a reply that has begun', async () => {
    const { peers: [a], ask } = await rig([{ afterMs: 3_000, restAfterMs: 20_000 }, {}])
    const read = ask(a!)
    await pass(24)
    expect(read.error).to.equal(undefined)
    expect(read.value).to.deep.equal({ b1: { state: {} } })
  })

  it('waits for the last peer a read has left to try', async () => {
    const { peers: [a, b], ask, pick } = await rig([{ afterMs: 20_000 }, {}])
    expect(await pick('read', [b!])).to.equal(a!.toString())
    const read = ask(a!)
    await pass(21)
    expect(read.value).to.deep.equal({ b1: { state: {} } })
  })

  it('still asks a silent peer once no other is connected', async () => {
    const { peers: [a, b], connected, ask, pick } = await rig(['silent', {}])
    ask(a!)
    await pass(5)
    connected.delete(b!)
    expect(await pick('read')).to.equal(a!.toString())
  })

  it('forgets the silence after a minute', async () => {
    const { peers: [a], ask, pick } = await rig(['silent', {}])
    ask(a!)
    await pass(5)
    await pass(61)
    expect(await pick('read')).to.equal(a!.toString())
  })

  it('does not blame the peer for a stall of this device', async () => {
    const { peers: [a], ask } = await rig([{ afterMs: 0 }, {}])
    // A stalled event loop delivers one late tick, not the five it missed.
    const real = globalThis.setInterval
    let tick: (() => void) | undefined
    globalThis.setInterval = ((fn: () => void) => { tick = fn; return real(() => {}, 1e9) }) as never
    let read
    try { read = ask(a!) } finally { globalThis.setInterval = real }
    await settle()
    tick!()
    await pass(1)
    expect(read.value).to.deep.equal({ b1: { state: {} } })
  })
})
