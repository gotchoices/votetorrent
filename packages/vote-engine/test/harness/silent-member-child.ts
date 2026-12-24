/**
 * silent-member-child.ts — node-C of `silent-member-absence.harness.spec.ts`, run in its OWN process (child_process.fork)
 * so the parent can make it silent the way a phone goes silent: SIGKILL (the app process dies, the OS closes its
 * sockets) or SIGSTOP (the phone sleeps: sockets stay open and nothing answers).
 *
 * The Voter shape that matters here: nodeClass 'device', a cadre invitation redeemed at node-A (the Voter's join),
 * then a joiner addStrand of the harness strand with the real votetorrent schema. It listens directly on loopback
 * (no relay), like node-A and node-B.
 *
 * Two optional conditions (2026-12-09, second pass):
 *   relayAddr  : C has NO listen address and its connection gater refuses every dial that is not to the relay or a
 *                `/p2p-circuit` address, so all of C's control and strand traffic to A and B is relayed (a phone).
 *   stallSync  : C's strand-scope block store never finishes a write (every `save*`/`promote*`/`delete*` hangs),
 *                so C is admitted and meshed, answers reads, but its first sync cannot complete: the Redmi's
 *                "join gave up / taking too long" case. C waits for a strand connection to A or B, then holds
 *                `holdMs` (still not writable) before reporting ready.
 *
 * IPC (process.send / 'message'):
 *   parent -> { type: 'join', partyId, bootstrap, invitation, strandId, clusterSize, relayAddr?, stallSync?, holdMs?, memberStrandPeers? }
 *   child  -> { type: 'ready', ctlPeerId, strandPeerId, joinMs, writable } | { type: 'error', error }
 *   parent -> { type: 'leave' }   option D: forgetJoinedStrand (falling back to stopStrand); the process stays up
 *   child  -> { type: 'left', how, ms, error? }
 */

import { registerVoteTorrentFunctions } from '../../src/database/initialize.js'
import { VOTETORRENT_SCHEMA_SQL } from '../../src/database/schema-sql.js'
import { VOTETORRENT_SCHEMA_VERSION } from '../../src/database/schema-version.js'

/* eslint-disable @typescript-eslint/no-explicit-any */

const INNER_DDL = VOTETORRENT_SCHEMA_SQL
  .replace(/^\s*declare\s+schema\s+\w+\s*\{/, '')
  .replace(/\}\s*apply\s+schema\s+\w+\s*;\s*$/, '')
  .trim()

let node: any
let strandId = ''
let writable = false
let stalledWrites = 0

/** Block-store writes hang forever; reads pass through. */
function stallWrites (blocks: any): any {
  return new Proxy(blocks, {
    get (target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver)
      if (typeof v !== 'function') return v
      if (typeof prop === 'string' && /^(save|promote|delete)/.test(prop)) {
        return async () => {
          stalledWrites++
          if (stalledWrites === 1) console.log(`[node-C] first stalled block write: ${prop}`)
          return await new Promise<never>(() => undefined)
        }
      }
      return v.bind(target)
    }
  })
}

const sleep = async (n: number): Promise<void> => { await new Promise<void>((resolve) => setTimeout(resolve, n)) }

function send (msg: Record<string, unknown>): void {
  if (process.send) process.send(msg)
}

async function join (msg: any): Promise<void> {
  const t0 = Date.now()
  const cadre: any = await import('@serfab/cadre-core')
  const { memoryNodeStorage } = await import('@optimystic/db-p2p')
  const { webSockets } = await import('@libp2p/websockets')
  const { generateKeyPair } = await import('@libp2p/crypto/keys')
  strandId = msg.strandId
  const storage = new Map<string, any>()
  const relayAddr: string | undefined = msg.relayAddr
  let network: any = { transports: [webSockets()], listenAddrs: ['/ip4/127.0.0.1/tcp/0/ws'] }
  if (relayAddr) {
    const { circuitRelayTransport } = await import('@libp2p/circuit-relay-v2')
    const relayPort = /\/tcp\/(\d+)\//.exec(relayAddr)?.[1] ?? 'none'
    const allowed = (ma: any): boolean => {
      const t = String(ma)
      return t.includes('/p2p-circuit') || t.includes(`/tcp/${relayPort}/`) || t.endsWith(`/tcp/${relayPort}`)
    }
    network = {
      transports: [webSockets(), circuitRelayTransport({ reservationConcurrency: 1 })],
      relayAddrs: [relayAddr],
      requireRelay: false,
      connectionGater: { denyDialMultiaddr: async (ma: any) => !allowed(ma) }
    }
  }
  node = new cadre.CadreNode({
    privateKey: await generateKeyPair('Ed25519'),
    controlNetwork: { partyId: msg.partyId, bootstrapNodes: [relayAddr ?? msg.bootstrap] },
    // Test posture only (as the harness buildConfig) — never a production config.
    requireSignedSchemas: false,
    strandFilter: { mode: 'all' },
    storage: {
      open: async (scope: string) => {
        let s = storage.get(scope)
        if (!s) {
          s = memoryNodeStorage()
          if (msg.stallSync === true && scope === strandId) s = { ...s, blocks: stallWrites(s.blocks) }
          storage.set(scope, s)
        }
        return s
      }
    },
    strandClusterSize: msg.clusterSize,
    hibernation: { enabled: false },
    nodeClass: 'device',
    network,
    strandDatabaseSetup: registerVoteTorrentFunctions
  })
  await node.start()
  console.log(`[node-C] started ${Date.now() - t0}ms`)
  await node.redeemCadreInvitation(cadre.decodeCadreInvitation(msg.invitation))
  console.log(`[node-C] redeemed ${Date.now() - t0}ms`)
  const addP = node.addStrand({
    strandRow: { Id: strandId, MemberPrivateKey: null, Type: 'o', FounderOwnerKey: null, FounderPeerId: null },
    sAppConfig: { id: 'org.votetorrent', version: '1.0.0', schema: INNER_DDL, schemaVersion: VOTETORRENT_SCHEMA_VERSION, latencyHint: 'interactive' },
    founder: false,
    awaitFirstSync: false
  })
  // Stalled: addStrand itself waits on a block write and never returns, while the strand node is up and meshed
  // (observed: 3 strand connections, 12 stalled writes). Do not wait for it.
  addP.catch((err: unknown) => { console.log(`[node-C] addStrand rejected: ${String((err as Error)?.message ?? err).slice(0, 200)}`) })
  for (let i = 0; msg.stallSync !== true; i++) {
    const r = await Promise.race([addP.then(() => 'done'), sleep(10_000).then(() => 'wait')])
    if (r === 'done') break
    console.log(`[node-C] addStrand still pending after ${(i + 1) * 10}s; strand node=${String(Boolean(node.getStrand(strandId)?.libp2pNode))} conns=${node.getStrand(strandId)?.libp2pNode?.getConnections?.().length ?? '-'} stalledWrites=${stalledWrites}`)
  }
  console.log(`[node-C] addStrand ${msg.stallSync === true ? 'left pending (stall)' : 'returned'} ${Date.now() - t0}ms; stalledWrites=${stalledWrites}`)
  for (const deadline = Date.now() + 120_000; !node.getStrand(strandId)?.libp2pNode; await sleep(100)) {
    if (Date.now() > deadline) throw new Error('strand node never launched')
  }
  const writableP = node.whenStrandWritable(strandId, { timeoutMs: 3_600_000 }).then(() => { writable = true })
  if (msg.stallSync === true) {
    writableP.catch(() => undefined)
    const members: string[] = msg.memberStrandPeers ?? []
    const meshed = (): boolean => (node.getStrand(strandId)?.libp2pNode?.getConnections() ?? []).some((c: any) => members.includes(c.remotePeer.toString()))
    for (let deadline = Date.now() + 120_000, next = Date.now() + 10_000; !meshed(); await sleep(100)) {
      if (Date.now() > next) { next += 10_000; console.log(`[node-C] not meshed yet; conns=${node.getStrand(strandId)?.libp2pNode?.getConnections?.().length ?? '-'} stalledWrites=${stalledWrites}`) }
      if (Date.now() > deadline) throw new Error('stallSync: C never connected to a member strand node')
    }
    await sleep(msg.holdMs ?? 30_000)
    console.log(`[node-C] held ${msg.holdMs ?? 30_000}ms meshed; writable=${String(writable)} stalledWrites=${stalledWrites}`)
  } else {
    await writableP
  }
  send({
    type: 'ready',
    ctlPeerId: node.peerId.toString(),
    strandPeerId: node.getStrand(strandId).libp2pNode.peerId.toString(),
    joinMs: Date.now() - t0,
    writable
  })
}

async function leave (): Promise<void> {
  const t0 = Date.now()
  try {
    await node.forgetJoinedStrand(strandId, { discardQueued: true })
    send({ type: 'left', how: 'forgetJoinedStrand', ms: Date.now() - t0 })
  } catch (err) {
    const forgetError = `${(err as Error)?.name ?? 'Error'}: ${String((err as Error)?.message ?? err).slice(0, 200)}`
    try {
      if (node.getStrand(strandId)) await node.stopStrand(strandId)
      send({ type: 'left', how: 'stopStrand', ms: Date.now() - t0, error: forgetError })
    } catch (err2) {
      send({ type: 'left', how: 'none', ms: Date.now() - t0, error: `${forgetError}; stopStrand: ${String((err2 as Error)?.message ?? err2).slice(0, 200)}` })
    }
  }
}

process.on('message', (msg: any) => {
  const run = msg?.type === 'join' ? join(msg) : msg?.type === 'leave' ? leave() : Promise.resolve()
  run.catch((err) => { send({ type: 'error', error: `${(err as Error)?.name ?? 'Error'}: ${String((err as Error)?.message ?? err).slice(0, 300)}` }) })
})

process.on('disconnect', () => { process.exit(0) })
