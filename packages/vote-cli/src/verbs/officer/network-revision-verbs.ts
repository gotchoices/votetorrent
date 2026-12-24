// The officer NETWORK REVISION verbs over the shared network-revision.ts (NetworkRevisionScreen,
// ProposedRevisionScreen, NetworkDetailsScreen):
//   `network`                   read: name, relay count, policies, the proposed revision (if any)
//   `propose-network-revision`  unsigned: the current values with the given ones changed
//   `cancel-network-revision`   unsigned: withdraw the proposed revision
//   `resend-network-revision`   unsigned: re-propose it; replies the new revision number
//   `apply-network-revision`    approval-class: sign the 'rn' digest and apply it (single approver;
//                               the engine refuses above an 'rn' threshold of 1)
// Relay multiaddrs are treated as secrets in this package, so new relays come only from a 0600
// `--relays-file` (one per line) and replies carry the relay COUNT only.
// Timestamp authorities: `--tsa <url,...>` replaces the list by url (a url already listed keeps its pinned
// certificate and proxy); `--tsa-file <abs path>` replaces it with full entries from a JSON array of
// { url, certificate?, proxy? } (what `vt tsa serve` writes). A policy that requires more authorities than
// carry a readable certificate is refused as tsa-unverifiable.

import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { ElectionType, type TimestampAuthority } from '@votetorrent/vote-core'
import {
  applyNetworkRevision,
  invalidRevisionRelay,
  networkRevisionFormFrom,
  proposeNetworkRevision,
  proposedRevisionKey,
  unverifiableTimestampPolicy,
  type NetworkRevisionForm
} from '@votetorrent/workflows/authority'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import type { OfficerVerbContext } from '../../network/network-verb-support.js'
import { listArg, officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'
import { PERSON_TEXT_RE } from './invite-officer.js'

const URL_RE = /^https?:\/\/[^\s]{1,2000}$/
const COUNT_RE = /^\d{1,2}$/
const TSA_FILE_MAX_BYTES = 256 * 1024
const CERT_TEXT_RE = /^[A-Za-z0-9+/=_\-\s]*(-----BEGIN [A-Z ]+-----[A-Za-z0-9+/=\s]+-----END [A-Z ]+-----)?[A-Za-z0-9+/=_\-\s]*$/

/**
 * The entries of a `--tsa-file`: a JSON array of { url, certificate?, proxy? }, at most 16. Returns
 * undefined for anything else (a url or proxy that is not http(s), a certificate that is not PEM or base64
 * text, an unknown key, a duplicate url).
 */
export function parseTsaEntries(text: string): TimestampAuthority[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!Array.isArray(parsed) || parsed.length > 16) return undefined
  const out: TimestampAuthority[] = []
  for (const e of parsed) {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) return undefined
    const r = e as Record<string, unknown>
    if (Object.keys(r).some((k) => k !== 'url' && k !== 'certificate' && k !== 'proxy')) return undefined
    if (typeof r.url !== 'string' || !URL_RE.test(r.url)) return undefined
    if (r.proxy !== undefined && (typeof r.proxy !== 'string' || !URL_RE.test(r.proxy))) return undefined
    if (r.certificate !== undefined && (typeof r.certificate !== 'string' || r.certificate.length > 16384 || !CERT_TEXT_RE.test(r.certificate))) return undefined
    if (out.some((x) => x.url === r.url)) return undefined
    out.push({
      url: r.url,
      ...(typeof r.certificate === 'string' && r.certificate.trim() !== '' ? { certificate: r.certificate.trim() } : {}),
      ...(typeof r.proxy === 'string' ? { proxy: r.proxy } : {})
    })
  }
  return out
}

function readTsaFile(path: unknown): TimestampAuthority[] {
  if (typeof path !== 'string' || !isAbsolute(path)) refuse('tsa-file-relative')
  let text: string
  try {
    if (statSync(path).size > TSA_FILE_MAX_BYTES) refuse('tsa-file-invalid')
    text = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') refuse('tsa-file-missing')
    throw err
  }
  const entries = parseTsaEntries(text)
  if (entries === undefined) refuse('tsa-file-invalid')
  return entries
}

async function readDetails(deps: OfficerAdminDeps, network: unknown) {
  const net = await deps.openNetwork(network)
  return { net, details: await net.network.getDetails() }
}

export async function runNetwork(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const { details } = await readDetails(deps, a.network)
  const n = details.network
  const summary = await (await deps.openNetwork(a.network)).network.getNetworkSummary().catch(() => null)
  const key = proposedRevisionKey(details)
  const proposed = details.proposed?.proposed
  return {
    name: n.name,
    imageUrl: n.imageRef?.url ?? null,
    relays: n.relays.length,
    summary: summary === null ? null : Object.fromEntries(Object.entries(summary as unknown as Record<string, unknown>).filter(([, v]) => typeof v !== 'object' || v === null)),
    policies: {
      electionType: n.policies.electionType,
      numberRequiredTSAs: n.policies.numberRequiredTSAs,
      tsaUrls: n.policies.timestampAuthorities.map((t) => t.url),
      tsas: n.policies.timestampAuthorities.map((t) => ({ url: t.url, proxy: t.proxy ?? null, certificate: typeof t.certificate === 'string' && t.certificate !== '' }))
    },
    proposed: key && proposed
      ? { name: key.name, revision: key.revision, relays: proposed.relays.length, electionType: proposed.policies.electionType, numberRequiredTSAs: proposed.policies.numberRequiredTSAs, signers: details.proposed?.signers.length ?? 0 }
      : null,
    ms: elapsedMs(t0)
  }
}

export async function runProposeNetworkRevision(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'name', 'imageUrl', 'electionType', 'tsaCount', 'tsa', 'tsaFile', 'relaysFile'])
  assertTestParty(deps.partyId)
  if (a.name !== undefined && (typeof a.name !== 'string' || !PERSON_TEXT_RE.test(a.name))) refuse('name-invalid')
  if (a.imageUrl !== undefined && (typeof a.imageUrl !== 'string' || (a.imageUrl !== '' && !URL_RE.test(a.imageUrl)))) refuse('image-url-invalid')
  if (a.electionType !== undefined && a.electionType !== ElectionType.official && a.electionType !== ElectionType.adhoc) refuse('election-type-invalid')
  if (a.tsaCount !== undefined && (typeof a.tsaCount !== 'string' || !COUNT_RE.test(a.tsaCount))) refuse('tsa-count-invalid')
  const tsa = a.tsa === undefined ? undefined : listArg(a.tsa)
  if (tsa !== undefined && tsa.some((u) => !URL_RE.test(u))) refuse('tsa-invalid')
  if (tsa !== undefined && a.tsaFile !== undefined) refuse('tsa-conflict')
  const tsaEntries = a.tsaFile === undefined ? undefined : readTsaFile(a.tsaFile)
  const relays = a.relaysFile === undefined ? undefined : deps.readSecret(a.relaysFile).split('\n').map((l) => l.trim()).filter((l) => l !== '')
  if (relays !== undefined) for (const r of relays) deps.secrets.add(r)
  // the shared propose refuses it too; refusing here keeps the code a plain vt refusal
  if (relays !== undefined && invalidRevisionRelay({ relays }) !== undefined) refuse('relay-invalid')
  if ([a.name, a.imageUrl, a.electionType, a.tsaCount, tsa, tsaEntries, relays].every((v) => v === undefined)) refuse('change-required')
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { net, details } = await readDetails(deps, a.network)
    const current = networkRevisionFormFrom(details)
    const form: NetworkRevisionForm = {
      ...current,
      ...(typeof a.name === 'string' ? { name: a.name } : {}),
      ...(typeof a.imageUrl === 'string' ? { imageUrl: a.imageUrl, imageCid: a.imageUrl === current.imageUrl ? current.imageCid : undefined } : {}),
      ...(a.electionType !== undefined ? { electionType: a.electionType as ElectionType } : {}),
      ...(typeof a.tsaCount === 'string' ? { numberRequiredTSAs: Number(a.tsaCount) } : {}),
      ...(tsa !== undefined ? { tsaUrls: tsa } : {}),
      ...(tsaEntries !== undefined ? { tsaUrls: tsaEntries.map((e) => e.url), tsaEntries } : {}),
      ...(relays !== undefined ? { relays } : {})
    }
    // the shared propose refuses it too; refusing here keeps the code a plain vt refusal
    if (unverifiableTimestampPolicy(form) !== undefined) refuse('tsa-unverifiable')
    const revision = await proposeNetworkRevision(net.network, form)
    const after = proposedRevisionKey(await net.network.getDetails())
    return { name: revision.name, revision: after?.revision ?? null, relays: revision.relays.length, ms: elapsedMs(t0) }
  })
}

async function proposedKeyOrRefuse(deps: OfficerAdminDeps, network: unknown) {
  const { net, details } = await readDetails(deps, network)
  const key = proposedRevisionKey(details)
  if (key === undefined) refuse('no-proposed-revision')
  return { net, key }
}

export async function runCancelNetworkRevision(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { net, key } = await proposedKeyOrRefuse(deps, a.network)
    await net.network.cancelRevision(key.name, key.revision)
    return { cancelled: key.revision, ms: elapsedMs(t0) }
  })
}

export async function runResendNetworkRevision(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  return serializeOfficerWrite(deps.writeKey, async () => {
    const { net, key } = await proposedKeyOrRefuse(deps, a.network)
    const revision = await net.network.resendRevision(key.name, key.revision)
    return { previous: key.revision, revision, ms: elapsedMs(t0) }
  })
}

export async function runApplyNetworkRevision(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const { net, key } = await proposedKeyOrRefuse(deps, a.network)
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const details = await applyNetworkRevision({ network: net.network, name: key.name, revision: key.revision, sign: await signer.createSigner() })
    return { applied: key.revision, name: details.network.name, relays: details.network.relays.length, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

const bind = (run: (deps: OfficerAdminDeps, args: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
  async (ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> => run(officerAdminDeps(ctx), args)

export const networkVerb = bind(runNetwork)
export const proposeNetworkRevisionVerb = bind(runProposeNetworkRevision)
export const cancelNetworkRevisionVerb = bind(runCancelNetworkRevision)
export const resendNetworkRevisionVerb = bind(runResendNetworkRevision)
export const applyNetworkRevisionVerb = bind(runApplyNetworkRevision)
