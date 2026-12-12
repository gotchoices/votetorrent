// The officer AUTHORITY verbs: the authority directory (AuthoritiesScreen, AuthorityDetailsScreen) and
// the authority configuration (AuthorityPeersScreen under 'cap', PollingDevicesScreen under 'vrg').
//   `authorities`            read: the pinned authorities and a name search (first page)
//   `pin-authority`, `unpin-authority`   local pins, by the 8-char authority id from `authorities`
//   `authority-peers`        read: this authority's peer list (peer ids by their LAST 8 chars), where each
//                            stands from this daemon (this-phone | reachable | unreachable) and the
//                            presence notice's verdict (present | none-listed | none-reachable)
//   `add-authority-peer`     approval-class: the peer id from a 0600 `--peer-id-file`; a duplicate is
//                            refused before any write by the shared exact-match `isDuplicatePeerId`
//   `remove-authority-peer`  approval-class: `--authority-peer`, the last 8 chars `authority-peers` shows
//   `polling-devices`        read: the in-person device whitelist (hashes are public sha256 values)
//   `add-polling-device`     approval-class: `--hash` normalized and validated by the shared rules, a
//                            duplicate refused first; a blank `--label` is sent as no label
//   `remove-polling-device`  approval-class: by its normalized hash
//   `served-authorities`     read: Settings > Keep screen on > "Serve <authority> from this phone": each
//                            authority where this officer holds 'cap', and whether this daemon serves it
//   `serve-authority`, `unserve-authority`   approval-class: list or remove THIS daemon's peer id in an
//                            authority's AuthorityPeers; `--approve-device-changes true` (schema version 5)
//                            also records the daemon's own key so it approves automatic device changes;
//                            authority's AuthorityPeers (the Serve switch, and Authority Peers' "Add this
//                            phone"); `--authority` is the 8-char id from `served-authorities`
// All presence and serving logic is the shared @votetorrent/workflows/authority authority-presence.ts.

import type { Authority } from '@votetorrent/vote-core'
import { AuthorityConfigEngine } from '@votetorrent/vote-engine/rn'
import {
  authorityPresenceFor,
  isDuplicateDeviceHash,
  isDuplicatePeerId,
  isValidDeviceHash,
  loadServedAuthorities,
  ensurePeerSigningKey,
  readPeerSigningPublicKey,
  normalizeDeviceHash,
  ownPeerId,
  peerPresence,
  setServingAuthority
} from '@votetorrent/workflows/authority'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { id8, officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'

const AUTHORITY_ID8_RE = /^[A-Za-z0-9_-]{8}$/
const SEARCH_RE = /^[\p{L}\p{N} .,'()&-]{1,80}$/u
const LABEL_RE = /^[\p{L}\p{N} .,'()#&/-]{0,80}$/u
const PEER_TAIL_RE = /^[A-Za-z0-9]{8}$/

const authorityView = (a: Authority): Record<string, unknown> => ({ id8: id8(a.id), name: a.name, domainName: a.domainName })
const tail8 = (s: string): string => s.slice(-8)

export async function runAuthorities(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'name'])
  assertTestParty(deps.partyId)
  if (a.name !== undefined && (typeof a.name !== 'string' || !SEARCH_RE.test(a.name))) refuse('name-invalid')
  const net = await deps.openNetwork(a.network)
  const pinned = await net.network.getPinnedAuthorities()
  const cursor = await net.network.getAuthoritiesByName(typeof a.name === 'string' ? a.name : undefined)
  return { pinned: pinned.map(authorityView), found: cursor.buffer.map(authorityView), more: !cursor.lastEOF, ms: elapsedMs(t0) }
}

async function findAuthority(deps: OfficerAdminDeps, network: unknown, prefix: unknown): Promise<{ net: Awaited<ReturnType<OfficerAdminDeps['openNetwork']>>, authority: Authority }> {
  if (typeof prefix !== 'string' || !AUTHORITY_ID8_RE.test(prefix)) refuse('authority-required')
  const net = await deps.openNetwork(network)
  const seen = new Map<string, Authority>()
  for (const a of await net.network.getPinnedAuthorities()) seen.set(a.id, a)
  let cursor = await net.network.getAuthoritiesByName(undefined)
  for (let page = 0; page < 50; page++) {
    for (const a of cursor.buffer) seen.set(a.id, a)
    if (cursor.lastEOF) break
    cursor = await net.network.nextAuthoritiesByName(cursor, true)
  }
  const hits = [...seen.values()].filter((a) => a.id.slice(0, 8) === prefix)
  if (hits.length === 0) refuse('authority-unknown')
  if (hits.length > 1) refuse('authority-ambiguous')
  return { net, authority: hits[0]! }
}

export async function runPinAuthority(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'authority'])
  assertTestParty(deps.partyId)
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { net, authority } = await findAuthority(deps, a.network, a.authority)
    await net.network.pinAuthority(authority)
    return { pinned: id8(authority.id), ms: elapsedMs(t0) }
  })
}

export async function runUnpinAuthority(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'authority'])
  assertTestParty(deps.partyId)
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { net, authority } = await findAuthority(deps, a.network, a.authority)
    await net.network.unpinAuthority(authority.id)
    return { unpinned: id8(authority.id), ms: elapsedMs(t0) }
  })
}

async function openConfig(deps: OfficerAdminDeps, network: unknown) {
  const net = await deps.openNetwork(network)
  return { net, config: new AuthorityConfigEngine(net.est) }
}

export async function runAuthorityPeers(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const { net, config } = await openConfig(deps, a.network)
  const ids = (await config.getAuthorityPeers(net.authorityId)).map((p) => p.peerId)
  const presence = peerPresence(deps.node, ids)
  return {
    peers: ids.map((id) => ({ peer8: tail8(id), presence: presence[id] })),
    presence: authorityPresenceFor(deps.node, ids),
    selfListed: ids.some((id) => presence[id] === 'this-phone'),
    ms: elapsedMs(t0)
  }
}

async function servedRows(deps: OfficerAdminDeps, network: unknown) {
  const { net, config } = await openConfig(deps, network)
  const self = ownPeerId(deps.node)
  // Schema version 5: this daemon's own peer key, when it has one (never created by a read).
  const peerKey = await readPeerSigningPublicKey(deps.vault).catch(() => undefined)
  const rows = await loadServedAuthorities({ network: net.network, config, userId: deps.officer.userId, self, peerKey })
  return { net, config, self, rows }
}

export async function runServedAuthorities(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const { self, rows } = await servedRows(deps, a.network)
  return {
    nodeStarted: self !== undefined,
    authorities: rows.map((r) => ({ id8: id8(r.id), name: r.name, serving: r.serving, approvesDeviceChanges: r.approvesDeviceChanges })),
    ms: elapsedMs(t0)
  }
}

const runServe = (serve: boolean) => async (deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'authority', 'approveDeviceChanges', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (typeof a.authority !== 'string' || !AUTHORITY_ID8_RE.test(a.authority)) refuse('authority-required')
  if (a.approveDeviceChanges !== undefined && a.approveDeviceChanges !== 'true' && a.approveDeviceChanges !== true) refuse('bad-arg')
  // Schema version 5: serving can also record this daemon's own key, so it approves automatic device changes.
  const withKey = serve && (a.approveDeviceChanges === 'true' || a.approveDeviceChanges === true)
  const prefix = a.authority
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const { config, self, rows } = await servedRows(deps, a.network)
    if (self === undefined) refuse('node-unavailable')
    // only an authority the Serve section offers: one where this officer holds 'cap'
    const hits = rows.filter((r) => r.id.slice(0, 8) === prefix)
    if (hits.length === 0) refuse('authority-not-served-here')
    if (hits.length > 1) refuse('authority-ambiguous')
    const row = hits[0]!
    if (row.serving === serve) refuse(serve ? 'already-serving' : 'not-serving')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const peerKey = withKey ? await ensurePeerSigningKey(deps.vault) : undefined
    await setServingAuthority({ config, authorityId: row.id, self: self!, serve, sign: await signer.createSigner(), peerKey })
    return { authority8: id8(row.id), serving: serve, approvesDeviceChanges: withKey, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export const runServeAuthority = runServe(true)
export const runUnserveAuthority = runServe(false)

export async function runAddAuthorityPeer(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'peerIdFile', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  const peerId = deps.readSecret(a.peerIdFile).trim()
  if (!/^[A-Za-z0-9]{16,128}$/.test(peerId)) refuse('peer-id-invalid')
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const { net, config } = await openConfig(deps, a.network)
    if (isDuplicatePeerId(await config.getAuthorityPeers(net.authorityId), peerId)) refuse('peer-duplicate')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    await config.addAuthorityPeer(net.authorityId, peerId, await signer.createSigner())
    return { added: tail8(peerId), signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runRemoveAuthorityPeer(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'authorityPeer', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  // `peer` is the daemon's colocation label, so the authority peer goes by `--authority-peer`.
  if (typeof a.authorityPeer !== 'string' || !PEER_TAIL_RE.test(a.authorityPeer)) refuse('peer-required')
  const tail = a.authorityPeer
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const { net, config } = await openConfig(deps, a.network)
    const hits = (await config.getAuthorityPeers(net.authorityId)).filter((p) => tail8(p.peerId) === tail)
    if (hits.length === 0) refuse('peer-unknown')
    if (hits.length > 1) refuse('peer-ambiguous')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    await config.removeAuthorityPeer(net.authorityId, hits[0]!.peerId, await signer.createSigner())
    return { removed: tail, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runPollingDevices(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const { net, config } = await openConfig(deps, a.network)
  const devices = await config.getPollingDevices(net.authorityId)
  return { devices: devices.map((d) => ({ hash: d.deviceHash, label: d.label ?? null })), ms: elapsedMs(t0) }
}

export async function runAddPollingDevice(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'hash', 'label', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (typeof a.hash !== 'string' || !isValidDeviceHash(a.hash)) refuse('hash-invalid')
  if (a.label !== undefined && (typeof a.label !== 'string' || !LABEL_RE.test(a.label))) refuse('label-invalid')
  const hash = normalizeDeviceHash(a.hash)
  const label = typeof a.label === 'string' && a.label.trim() !== '' ? a.label.trim() : undefined
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const { net, config } = await openConfig(deps, a.network)
    if (isDuplicateDeviceHash(await config.getPollingDevices(net.authorityId), hash)) refuse('device-duplicate')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    await config.addPollingDevice(net.authorityId, hash, label, await signer.createSigner())
    return { added: hash, label: label ?? null, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runRemovePollingDevice(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'hash', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (typeof a.hash !== 'string' || !isValidDeviceHash(a.hash)) refuse('hash-invalid')
  const hash = normalizeDeviceHash(a.hash)
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const { net, config } = await openConfig(deps, a.network)
    if (!isDuplicateDeviceHash(await config.getPollingDevices(net.authorityId), hash)) refuse('device-unknown')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    await config.removePollingDevice(net.authorityId, hash, await signer.createSigner())
    return { removed: hash, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

const bind = (run: (deps: OfficerAdminDeps, args: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
  async (ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> => run(officerAdminDeps(ctx), args)

export const authoritiesVerb = bind(runAuthorities)
export const pinAuthorityVerb = bind(runPinAuthority)
export const unpinAuthorityVerb = bind(runUnpinAuthority)
export const authorityPeersVerb = bind(runAuthorityPeers)
export const addAuthorityPeerVerb = bind(runAddAuthorityPeer)
export const removeAuthorityPeerVerb = bind(runRemoveAuthorityPeer)
export const pollingDevicesVerb = bind(runPollingDevices)
export const addPollingDeviceVerb = bind(runAddPollingDevice)
export const removePollingDeviceVerb = bind(runRemovePollingDevice)
export const servedAuthoritiesVerb = bind(runServedAuthorities)
export const serveAuthorityVerb = bind(runServeAuthority)
export const unserveAuthorityVerb = bind(runUnserveAuthority)
