/**
 * authority-presence.ts — the authority's presence on the network through its peers
 * (registration.md: "The authority will have a presence as one or more peers on the Election
 * Network, and the list of its peers will be published and amended in AuthorityPeers").
 *
 * Moved from the Authority app (engines/authority-presence.ts, ServeAuthoritySection,
 * AuthorityPresenceNotice) so the app and `vt` answer the same questions the same way:
 *  - this node's peer id, and whether each listed peer is this node, connected now, or not reachable;
 *  - what the "no phone serves this authority" notice says;
 *  - which authorities an officer holds a given scope in;
 *  - which of those this node serves, and the one signed write that starts or stops serving one.
 * The app passes its CadreNode, its device user's id and its engines; `vt` passes the daemon's.
 */
import type { IAuthorityConfigEngine, INetworkEngine } from '@votetorrent/vote-core'
import type { SignCallback } from '../platform/signer.js'

function str(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  try {
    const text = String(value)
    return text.length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

/** This node's peer id (its control node's), or undefined before the node has started. Never throws. */
export function ownPeerId(node: unknown): string | undefined {
  try {
    return str((node as { peerId?: unknown } | null)?.peerId)
  } catch {
    return undefined
  }
}

/** Peer ids this node's control node holds a live connection to. Never throws. */
export function connectedPeerIds(node: unknown): Set<string> {
  const out = new Set<string>()
  try {
    const getControl = (node as { getControlNode?: () => unknown } | null)?.getControlNode
    const control = typeof getControl === 'function' ? getControl.call(node) : null
    const getConnections = (control as { getConnections?: () => unknown } | null)?.getConnections
    if (typeof getConnections !== 'function') return out
    const conns = getConnections.call(control)
    if (!Array.isArray(conns)) return out
    for (const c of conns) {
      const peer = str((c as { remotePeer?: unknown } | null)?.remotePeer)
      if (peer) out.add(peer)
    }
  } catch {
    // no live connections known
  }
  return out
}

export type PeerPresence = 'this-phone' | 'reachable' | 'unreachable'

/** Where each listed authority peer stands from this node. */
export function peerPresence(node: unknown, peerIds: readonly string[]): Record<string, PeerPresence> {
  const self = ownPeerId(node)
  const connected = connectedPeerIds(node)
  const out: Record<string, PeerPresence> = {}
  for (const id of peerIds) out[id] = id === self ? 'this-phone' : connected.has(id) ? 'reachable' : 'unreachable'
  return out
}

/** True when at least one listed peer is this node or connected now. An empty list is false. */
export function anyPeerPresent(presence: Record<string, PeerPresence>): boolean {
  return Object.values(presence).some((p) => p !== 'unreachable')
}

export type AuthorityPresence = 'loading' | 'present' | 'none-listed' | 'none-reachable' | 'unknown'

/** What the presence notice says for a peer list read from this node (`undefined`: the read failed). */
export function authorityPresenceFor(node: unknown, peerIds: readonly string[] | undefined): AuthorityPresence {
  if (peerIds === undefined) return 'unknown'
  if (peerIds.length === 0) return 'none-listed'
  return anyPeerPresent(peerPresence(node, peerIds)) ? 'present' : 'none-reachable'
}

export interface OfficerAuthority {
  id: string
  name: string
}

export type PresenceNetwork = Pick<INetworkEngine, 'getAuthoritiesByName' | 'openAuthority'>

/** The authorities where the user `userId` is an officer holding `scope`. Never throws. */
export async function officerAuthoritiesWithScope(network: PresenceNetwork, userId: string, scope: string): Promise<OfficerAuthority[]> {
  try {
    const listed = (await network.getAuthoritiesByName(undefined)).buffer
    const out: OfficerAuthority[] = []
    for (const authority of listed) {
      try {
        const admin = await (await network.openAuthority(authority.id)).getAdminDetails()
        const officer = admin.admin.officers.find((o: { userId?: string }) => o.userId === userId) as { scopes?: string[] } | undefined
        if (officer?.scopes?.includes(scope)) out.push({ id: authority.id, name: authority.name })
      } catch {
        // Unreadable roster: this authority contributes nothing.
      }
    }
    return out
  } catch {
    return []
  }
}

export type PeerListEngine = Pick<IAuthorityConfigEngine, 'getAuthorityPeers'> & Partial<Pick<IAuthorityConfigEngine, 'getAuthorityPeerKeys'>>

/** The authority's listed peer ids. Throws on a read failure (callers show their own error). */
export async function listAuthorityPeerIds(engine: PeerListEngine, authorityId: string): Promise<string[]> {
  return (await engine.getAuthorityPeers(authorityId)).map((p: { peerId: string }) => p.peerId)
}

export interface ServedAuthority extends OfficerAuthority {
  /** This node's peer id is listed in the authority's AuthorityPeers. */
  serving: boolean
  /**
   * Schema version 5: this phone's own peer key is recorded for it (AuthorityPeerKey), so it approves
   * automatic device changes on its own. False when no phone key was given or none is recorded.
   */
  approvesDeviceChanges: boolean
}

/**
 * Settings > "Serve <authority> from this phone": each authority where the officer holds 'cap' (the
 * Configure Authority Peers scope), and whether this node already serves it. An unreadable peer list,
 * or no peer id yet, reads as not serving. Never throws.
 */
export async function loadServedAuthorities(p: {
  network: PresenceNetwork
  config: PeerListEngine
  userId: string
  self: string | undefined
  /** Schema version 5: this phone's peer public key, when it has one. */
  peerKey?: string
}): Promise<ServedAuthority[]> {
  const rows: ServedAuthority[] = []
  for (const a of await officerAuthoritiesWithScope(p.network, p.userId, 'cap')) {
    let serving = false
    let approvesDeviceChanges = false
    try {
      serving = p.self !== undefined && (await listAuthorityPeerIds(p.config, a.id)).includes(p.self)
      if (serving && p.peerKey !== undefined && typeof p.config.getAuthorityPeerKeys === 'function') {
        approvesDeviceChanges = (await p.config.getAuthorityPeerKeys(a.id)).some((k) => k.peerId === p.self && k.signingKey === p.peerKey)
      }
    } catch {
      serving = false
      approvesDeviceChanges = false
    }
    rows.push({ ...a, serving, approvesDeviceChanges })
  }
  return rows
}

/**
 * Start (`serve: true`) or stop serving an authority from this node: one officer-signed write. With a
 * `peerKey` (schema version 5) starting also records the phone's key, so it approves automatic device
 * changes (still one prompt); stopping removes the key with the phone.
 */
export async function setServingAuthority(p: {
  config: Pick<IAuthorityConfigEngine, 'addAuthorityPeer' | 'removeAuthorityPeer'> & Partial<Pick<IAuthorityConfigEngine, 'addAuthorityPeerWithKey'>>
  authorityId: string
  self: string
  serve: boolean
  sign: SignCallback
  peerKey?: string
}): Promise<void> {
  if (!p.serve) return p.config.removeAuthorityPeer(p.authorityId, p.self, p.sign)
  if (p.peerKey !== undefined && typeof p.config.addAuthorityPeerWithKey === 'function') {
    return p.config.addAuthorityPeerWithKey(p.authorityId, p.self, p.peerKey, p.sign)
  }
  return p.config.addAuthorityPeer(p.authorityId, p.self, p.sign)
}

/**
 * Schema version 5: a phone that already serves starts approving automatic device changes: records
 * its peer key (one officer-signed write, 'cap'). Refused when the engine cannot record peer keys.
 */
export async function enableAutomaticDeviceApprovals(p: {
  config: Partial<Pick<IAuthorityConfigEngine, 'setAuthorityPeerKey'>>
  authorityId: string
  self: string
  peerKey: string
  sign: SignCallback
}): Promise<void> {
  if (typeof p.config.setAuthorityPeerKey !== 'function') throw new Error('automatic device approvals need schema version 5')
  await p.config.setAuthorityPeerKey(p.authorityId, p.self, p.peerKey, p.sign)
}
