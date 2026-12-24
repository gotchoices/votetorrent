// `readback`: the peer's state as the rig's readback verb reported it, with the owner-set tag and
// owner-trust classification for an authority only. It never returns a full peer id, a multiaddr or
// an owner key: peer ids appear as their last 8 characters, the owner set as a hash prefix and count.

import { createHash } from 'node:crypto'
import { readOwnerTrustClassification, type OwnerTrustNode } from '@votetorrent/workflows/authority'
import type { VerbHandler } from '../ctl/protocol.js'
import { assertNoArgs, relayPoolOf, type VerbContext } from '../daemon/verb-context.js'

interface ControlDbLike {
  getOwnerKeys(): Promise<ReadonlySet<string>>
}

function addrs(ctx: VerbContext): string[] {
  try {
    return (ctx.node.getMultiaddrs() ?? []).map((a) => String(a))
  } catch {
    return []
  }
}

function controlConnections(ctx: VerbContext): number {
  try {
    return ctx.node.getControlNode()?.getConnections().length ?? 0
  } catch {
    return 0
  }
}

interface ConnLike {
  remotePeer: { toString(): string }
  remoteAddr: { toString(): string }
  limits?: unknown
}

interface AddrCount {
  direct: number
  relayed: number
}

const countAddrs = (list: readonly unknown[]): AddrCount => {
  const relayed = list.filter((a) => String(a).includes('/p2p-circuit')).length
  return { direct: list.length - relayed, relayed }
}

interface RelayLink {
  pos: number
  direct: number
  relayed: number
  limited: number
  /** The relay's own signed CadrePeer record as this node resolves it; null when it has none (not a member). */
  record: AddrCount | null
  /** What libp2p's address book holds for the relay. */
  book: AddrCount
}

/**
 * Per relay position (relay.env order): how the control node is connected to that relay right now.
 * `direct` and `relayed` count open connections whose remote address does / does not go through a
 * `/p2p-circuit`; `limited` counts those carrying relay limits. Positions and counts only, never ids.
 */
async function relayLinks(ctx: VerbContext): Promise<RelayLink[]> {
  const control = (() => {
    try {
      return ctx.node.getControlNode() as unknown as {
        getConnections(): ConnLike[]
        peerStore?: { all(): Promise<Array<{ id: { toString(): string }; addresses: Array<{ multiaddr: unknown }> }>> }
      } | null
    } catch {
      return null
    }
  })()
  let conns: ConnLike[] = []
  try {
    conns = control?.getConnections() ?? []
  } catch {
    conns = []
  }
  let book: Array<{ id: { toString(): string }; addresses: Array<{ multiaddr: unknown }> }> = []
  try {
    book = (await control?.peerStore?.all()) ?? []
  } catch {
    book = []
  }
  const resolver = ctx.node as unknown as { resolvePeerAddrs?: (peerId: string) => Promise<unknown[]> }
  const out: RelayLink[] = []
  for (const [pos, r] of relayPoolOf(ctx.relay).entries()) {
    const mine = conns.filter((c) => String(c.remotePeer) === r.peerId)
    const relayed = mine.filter((c) => String(c.remoteAddr).includes('/p2p-circuit')).length
    let record: AddrCount | null = null
    try {
      const addrs = (await resolver.resolvePeerAddrs?.(r.peerId)) ?? []
      record = addrs.length > 0 ? countAddrs(addrs) : null
    } catch {
      record = null
    }
    const entry = book.find((p) => String(p.id) === r.peerId)
    out.push({
      pos,
      direct: mine.length - relayed,
      relayed,
      limited: mine.filter((c) => c.limits != null).length,
      record,
      book: countAddrs((entry?.addresses ?? []).map((a) => a.multiaddr))
    })
  }
  return out
}

/**
 * T4: the last 8 characters of each open strand node's own libp2p peer id, sorted. A strand node runs its own
 * libp2p node with a peer id of its own (cadre-core derives it per strand), so a relay server's holder list
 * names it under that id, not the daemon's. Empty when no strand is open. Never a full id.
 */
function strandPeerId8s(ctx: VerbContext): string[] {
  try {
    const strands = (ctx.node as unknown as { getStrands?: () => Map<string, { libp2pNode?: { peerId?: { toString(): string } } }> }).getStrands?.()
    if (!strands) return []
    const out: string[] = []
    for (const s of strands.values()) {
      const id = s.libp2pNode?.peerId?.toString()
      if (typeof id === 'string' && id.length >= 8) out.push(id.slice(-8))
    }
    return out.sort()
  } catch {
    return []
  }
}

/** sha256 of the sorted owner keys, first 8 hex, then `:` and the count; `no-db` without a control db. */
async function ownerSetTag(ctx: VerbContext): Promise<string> {
  const db = (ctx.node as unknown as { getControlDatabase?: () => ControlDbLike | null }).getControlDatabase?.()
  if (!db) return 'no-db'
  const keys = [...(await db.getOwnerKeys())].map(String).sort()
  return createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 8) + ':' + keys.length
}

const unreadable = (e: unknown): string => `unreadable:${String((e as { name?: unknown } | undefined)?.name ?? 'Error')}`

const readback: VerbHandler<VerbContext> = async (ctx, args) => {
  assertNoArgs(args)
  const all = addrs(ctx)
  const circuit = all.filter((a) => a.includes('/p2p-circuit'))
  const markers = relayPoolOf(ctx.relay).map((r) => `/p2p/${r.peerId}/p2p-circuit`)
  // Positions in relay.env order (0 = the primary) of the relays carrying a circuit address: never the ids.
  const circuitRelays = markers.flatMap((m, i) => (circuit.some((a) => a.includes(m)) ? [i] : []))
  const circuitViaRelay = circuitRelays.length > 0
  const nonCircuitAddrs = all.length - circuit.length
  let ownerSet: string | null = null
  let ownerTrust: string | null = null
  if (ctx.built.kind === 'authority') {
    try {
      ownerSet = await ownerSetTag(ctx)
    } catch (e) {
      ownerSet = unreadable(e)
    }
    try {
      ownerTrust = String(await readOwnerTrustClassification(ctx.node as unknown as OwnerTrustNode, 'persistent'))
    } catch (e) {
      ownerTrust = unreadable(e)
    }
  }
  const recents = (await ctx.localStorage.getItem<Array<{ hash?: unknown }>>('recentNetworks')) ?? []
  const recent0 = typeof recents[0]?.hash === 'string' ? recents[0].hash.slice(0, 8) : null
  const mem = process.memoryUsage()
  // T4: the relay's own counters, only on a daemon started with --relay-server (counts and peerId8s only).
  const relayServer = ctx.built.relayCounters != null ? await ctx.built.relayCounters.read() : undefined
  return {
    role: ctx.role,
    label: ctx.label,
    peerId8: ctx.peerId8,
    bootN: ctx.bootN,
    recreated: ctx.built.recreated,
    circuitReady: circuitViaRelay && nonCircuitAddrs === 0,
    circuitViaRelay,
    circuitRelays,
    circuitAddrs: circuit.length,
    nonCircuitAddrs,
    controlConnections: controlConnections(ctx),
    relayLinks: await relayLinks(ctx),
    strandPeerId8s: strandPeerId8s(ctx),
    ownerSetTag: ownerSet,
    ownerTrust,
    recentCount: recents.length,
    recent0,
    rssMb: Math.round(mem.rss / 1048576),
    heapUsedMb: Math.round(mem.heapUsed / 1048576),
    uptimeMs: Math.round(process.uptime() * 1000),
    authPrompts: ctx.authPrompts,
    acceptTokenAttestations: ctx.acceptTokenAttestations,
    ...(relayServer !== undefined ? { relayServer } : {})
  }
}

export default readback
