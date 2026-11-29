// The officer AUTHORITY verbs: the authority directory (AuthoritiesScreen, AuthorityDetailsScreen) and
// the authority configuration (AuthorityPeersScreen under 'cap', PollingDevicesScreen under 'vrg').
//   `authorities`            read: the pinned authorities and a name search (first page)
//   `pin-authority`, `unpin-authority`   local pins, by the 8-char authority id from `authorities`
//   `authority-peers`        read: this authority's peer list (peer ids by their LAST 8 chars)
//   `add-authority-peer`     approval-class: the peer id from a 0600 `--peer-id-file`; a duplicate is
//                            refused before any write by the shared exact-match `isDuplicatePeerId`
//   `remove-authority-peer`  approval-class: `--authority-peer`, the last 8 chars `authority-peers` shows
//   `polling-devices`        read: the in-person device whitelist (hashes are public sha256 values)
//   `add-polling-device`     approval-class: `--hash` normalized and validated by the shared rules, a
//                            duplicate refused first; a blank `--label` is sent as no label
//   `remove-polling-device`  approval-class: by its normalized hash

import type { Authority } from '@votetorrent/vote-core'
import { AuthorityConfigEngine } from '@votetorrent/vote-engine/rn'
import { isDuplicateDeviceHash, isDuplicatePeerId, isValidDeviceHash, normalizeDeviceHash } from '@votetorrent/workflows/authority'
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
  const peers = await config.getAuthorityPeers(net.authorityId)
  return { peers: peers.map((p) => ({ peer8: tail8(p.peerId) })), ms: elapsedMs(t0) }
}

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
