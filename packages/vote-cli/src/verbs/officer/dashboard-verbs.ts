// The officer DASHBOARD and OWNERS verbs (PairedBrowsersScreen, NetworkStatisticsScreen, the
// registration inbox's transparency card, NetworkOwnersScreen), over the shared
// @votetorrent/workflows/authority paired-browsers.ts, dashboard-pairing.ts and cadre-owners.ts.
//   `paired-browsers`     read: the browsers this peer paired (`dashboard-code`), with their state
//   `revoke-browser`      approval-class: ONE signed revocation insert, then removal pending until the
//                         owner removes the browser's machine (`removed` when it is already gone)
//   `network-stats`       read: the network's estimated node and server counts
//   `transparency-stats`  read: the authority's registration transparency counts (`--authority`)
//   `owners`              read: the cadre's owner keys (last 8 chars) and whether this peer is one
//   `owner-key`           write this peer's owner PUBLIC key to a 0600 `--key-file` (for another owner to add)
//   `add-owner`           add the owner key in a 0600 `--key-file` (`--label`), signed by this peer's owner key
//   `remove-owner`        remove an owner by its last 8 chars; the last owner is never removable

import type { IRegistrationEngine } from '@votetorrent/vote-core'
import { RegistrationEngine, revokeDashboardPairing } from '@votetorrent/vote-engine/rn'
import {
  addCadreOwner,
  listPairedBrowsers,
  loadPairingCapabilityState,
  readOwners,
  removalBlock,
  removeCadreOwner,
  removePairedBrowser,
  type CadreOwnersNode,
  type PairedBrowsersNode
} from '@votetorrent/workflows/authority'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import { createKvPairedBrowsers } from '../../network/pair-mint-ports.js'
import { officerNode, writeSecretFile, type OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'

const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/
const TAIL_RE = /^[A-Za-z0-9_-]{8}$/
const LABEL_RE = /^[\p{L}\p{N} .,'()#&/-]{1,64}$/u
const tail8 = (s: string): string => s.slice(-8)

interface Ctxs { ctx: OfficerVerbContext, deps: OfficerAdminDeps }

function ownersNode(ctx: OfficerVerbContext): CadreOwnersNode {
  const node = ctx.built.ownerNode
  if (node === null) refuse('not-owner')
  return node as unknown as CadreOwnersNode
}

export async function runPairedBrowsers({ ctx, deps }: Ctxs, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const rows = await listPairedBrowsers(officerNode(ctx) as unknown as PairedBrowsersNode, createKvPairedBrowsers(ctx.kv), { userId: deps.officer.userId, networkHash: net.ref.hash })
  return { browsers: rows.map((r) => ({ nonce: r.nonce, label: r.label, state: r.state, mintedAt: r.mintedAt, lastSeenAt: r.lastSeenAt })), ms: elapsedMs(t0) }
}

export async function runRevokeBrowser({ ctx, deps }: Ctxs, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'nonce', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) refuse('nonce-required')
  const nonce = a.nonce
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const net = await deps.openNetwork(a.network)
    const node = officerNode(ctx)
    const state = await loadPairingCapabilityState({ node, db: net.est.db, networkHash: net.ref.hash, userId: deps.officer.userId }, { getDeviceUser: async () => deps.user() } as never)
    if (!state.signingKey) refuse('key-not-current')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const sign = await signer.createSigner()
    const outcome = await removePairedBrowser({
      node: node as unknown as PairedBrowsersNode,
      db: net.est.db,
      signer: { userId: deps.officer.userId, signingPublicKey: state.signingKey.key, sign },
      entry: { nonce },
      networkHash: net.ref.hash,
      deps: { revoke: (c, x) => revokeDashboardPairing(c as never, x), store: createKvPairedBrowsers(ctx.kv) }
    })
    return { nonce, outcome, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runNetworkStats({ deps }: Ctxs, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const stats = await net.network.getStatistics()
  return { estimatedNodes: stats.estimatedNodes, serverCount: stats.serverCount, ms: elapsedMs(t0) }
}

export async function runTransparencyStats({ deps }: Ctxs, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const net = await deps.openNetwork(a.network)
  const registration = new RegistrationEngine(net.est) as unknown as IRegistrationEngine
  const stats = await registration.getRegistrationTransparencyStats(net.authorityId)
  return { ...(stats as unknown as Record<string, unknown>), ms: elapsedMs(t0) }
}

export async function runOwners({ ctx, deps }: Ctxs, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  pickArgs(args, [])
  assertTestParty(deps.partyId)
  const view = await readOwners(ownersNode(ctx))
  return {
    owners: view.owners.map((o) => ({ key8: tail8(o.key), label: o.label, isThisPeer: o.isThisPhone, removable: removalBlock(view, o) === null, block: removalBlock(view, o) })),
    thisPeerIsOwner: view.thisPhoneIsOwner,
    ms: elapsedMs(t0)
  }
}

export async function runOwnerKey({ ctx, deps }: Ctxs, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['keyFile'])
  assertTestParty(deps.partyId)
  if (typeof a.keyFile !== 'string') refuse('key-file-required')
  const key = ownersNode(ctx).getIdentityOwnerKey().publicKeyB64
  ctx.secrets.add(key)
  writeSecretFile(a.keyFile, key)
  return { keyFile: a.keyFile, key8: tail8(key), ms: elapsedMs(t0) }
}

export async function runAddOwner({ ctx, deps }: Ctxs, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['keyFile', 'label'])
  assertTestParty(deps.partyId)
  if (a.label !== undefined && (typeof a.label !== 'string' || !LABEL_RE.test(a.label))) refuse('label-invalid')
  const key = deps.readSecret(a.keyFile)
  return serializeOfficerWrite(deps.writeKey, async () => {
    const outcome = await addCadreOwner(ownersNode(ctx), key, typeof a.label === 'string' ? a.label : undefined)
    if (!outcome.ok) refuse(`add-owner-${outcome.reason}`)
    return { key8: tail8(key), added: outcome.added, ms: elapsedMs(t0) }
  })
}

export async function runRemoveOwner({ ctx, deps }: Ctxs, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['owner'])
  assertTestParty(deps.partyId)
  if (typeof a.owner !== 'string' || !TAIL_RE.test(a.owner)) refuse('owner-required')
  const tail = a.owner
  return serializeOfficerWrite(deps.writeKey, async () => {
    const node = ownersNode(ctx)
    const view = await readOwners(node)
    const hits = view.owners.filter((o) => tail8(o.key) === tail)
    if (hits.length === 0) refuse('owner-unknown')
    if (hits.length > 1) refuse('owner-ambiguous')
    const block = removalBlock(view, hits[0]!)
    if (block !== null) refuse(`remove-owner-${block}`)
    const outcome = await removeCadreOwner(node, hits[0]!.key)
    if (!outcome.ok) refuse(`remove-owner-${outcome.reason}`)
    return { key8: tail, removed: outcome.removed, ms: elapsedMs(t0) }
  })
}

const bind = (run: (c: Ctxs, args: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
  async (ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> => run({ ctx, deps: officerAdminDeps(ctx) }, args)

export const OFFICER_DASHBOARD_VERBS = Object.freeze({
  'paired-browsers': bind(runPairedBrowsers),
  'revoke-browser': bind(runRevokeBrowser),
  'network-stats': bind(runNetworkStats),
  'transparency-stats': bind(runTransparencyStats),
  owners: bind(runOwners),
  'owner-key': bind(runOwnerKey),
  'add-owner': bind(runAddOwner),
  'remove-owner': bind(runRemoveOwner)
})

export const OFFICER_DASHBOARD_VERB_NAMES: readonly string[] = Object.freeze(Object.keys(OFFICER_DASHBOARD_VERBS))
