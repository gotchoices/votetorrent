// The officer REST REGISTRATION BRIDGE verbs (RestBridgeConfigCard, BulkImportSyncScreen's REST leg),
// over the shared @votetorrent/workflows/authority registration-bridge.ts, on the intake verb deps.
//   `bridge-config`   read: the saved bridge URL and the policy revision
//   `set-bridge-url`  'vrg', approval-class: save the https bridge URL (`saved` or `co-sign-required`)
//   `set-reassociation-mode`  'vrg', approval-class: `--mode manual|automatic` (the Registration Policy
//                     screen's device-change review toggle); `saved`, or `co-sign-required` above a 'vrg'
//                     threshold of 1. Automatic lets a serving daemon approve code-matched device
//                     changes (`serving-pass`, schema version 7).
//   `bridge-sync`     one REST sync pass: import staged requests, post decisions back, then the REST
//                     association pass (staged association requests and answers; challenges and
//                     decisions posted back). It loads vote-engine's RestRegistrationTransport through
//                     the package export; until that export exists it refuses `transport-unavailable`.
//   `bridge-fs-sync`  one drop-folder sync over `--dir <bridge root>` (its `registration/` and
//                     `association/` sub-folders): the same two passes, route 'filesystem'.
//   `bridge-fs-unpack` writes a phone officer's decision bundle (`--file`) into `--dir` as the
//                     transports' own decision files: `{ written, alreadyPresent }`.
//   `bridge-fs-export` the phone's "Share decisions" from the CLI: every current decision on a request
//                     that came in over the drop folder, as one bundle file written NEW into `--out`
//                     (an existing directory), mode 0600: `{ file, registration, association }`. The
//                     bundle carries the full authority id; the reply does not.
//
// Like `peer-sync`, the token is OPTIONAL on the two sync verbs: without one they import and post what
// needs no signature, and each association step that must sign fails (`token-absent`) and is counted
// in `signingRefused`.

import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import {
  readRegistrationBridgeConfig,
  saveRegistrationBridgeUrl,
  createRestRegistrationSyncBinding,
  createFilesystemBridgeSyncBinding,
  buildFilesystemDecisionExport,
  isSaveableBridgeUrl,
  type RestRegistrationTransportCtor
} from '@votetorrent/workflows/authority'
import type { SignCallback } from '@votetorrent/workflows/platform'
import { BridgeBundleError, openFilesystemBridge, parseDecisionBundle, unpackDecisionBundle } from '@votetorrent/vote-engine/filesystem-bridge'
import { ApprovalRefusal, CALL_APPROVAL_ARG_KEYS, hasCallApproval } from '../../approval/call-approval.js'
import { elapsedMs, refuse, startedNow } from './election-deps.js'
import { assertIntakeTestParty, bindIntakeVerb, pickIntakeArgs, requireAuthorityArg, requireNetworkArg, withIntakeApproval, type IntakeDeps } from './intake-deps.js'

function base(deps: IntakeDeps, args: Record<string, unknown>, extra: readonly string[]): Record<string, string | boolean> {
  const a = pickIntakeArgs(args, ['network', 'authority', ...extra])
  assertIntakeTestParty(deps.partyId)
  requireNetworkArg(a)
  requireAuthorityArg(a)
  return a
}

export async function runBridgeConfig(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  base(deps, args, [])
  const net = await deps.open()
  const config = await readRegistrationBridgeConfig({ getEngine: deps.getEngine }, net.authorityId)
  return { savedUrl: config.savedUrl, revision: config.revision ?? null, ms: elapsedMs(t0) }
}

export async function runSetBridgeUrl(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['url', 'expectedRevision', 'tokenFile', 'approvalToken'])
  if (typeof a.url !== 'string' || !isSaveableBridgeUrl(a.url)) refuse('url-invalid')
  if (a.expectedRevision !== undefined && (typeof a.expectedRevision !== 'string' || !/^\d{1,9}$/.test(a.expectedRevision))) refuse('bad-arg')
  const url = a.url
  return withIntakeApproval(deps, args, async ({ sign }) => {
    const net = await deps.open()
    const r = await saveRegistrationBridgeUrl({ getEngine: deps.getEngine }, net.authorityId, url, sign, typeof a.expectedRevision === 'string' ? Number(a.expectedRevision) : undefined)
    if (r.outcome !== 'saved' && r.outcome !== 'co-sign-required') refuse(`bridge-${r.outcome}`)
    return { outcome: r.outcome, savedUrl: r.config?.savedUrl ?? null, revision: r.config?.revision ?? null, ms: elapsedMs(t0) }
  })
}

async function loadTransport(): Promise<RestRegistrationTransportCtor> {
  const mod = (await import('@votetorrent/vote-engine/rn')) as unknown as { RestRegistrationTransport?: RestRegistrationTransportCtor }
  if (typeof mod.RestRegistrationTransport !== 'function') refuse('transport-unavailable')
  return mod.RestRegistrationTransport
}

/**
 * Runs `body` with the officer signer: the approved one when the call carries a token, else a signer
 * that refuses `token-absent` and counts each refusal (the `peer-sync` rule).
 */
async function withOptionalSigner(
  deps: IntakeDeps,
  args: Record<string, unknown>,
  body: (createSigner: () => Promise<SignCallback>, signingRefused: () => number) => Promise<Record<string, unknown>>
): Promise<Record<string, unknown>> {
  if (hasCallApproval(args)) return withIntakeApproval(deps, args, ({ sign }) => body(async () => sign, () => 0))
  let refused = 0
  const absent = async (): Promise<SignCallback> => {
    refused++
    throw new ApprovalRefusal('token-absent')
  }
  return body(absent, () => refused)
}

export async function runBridgeSync(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  base(deps, args, [...CALL_APPROVAL_ARG_KEYS])
  return withOptionalSigner(deps, args, async (createSigner, signingRefused) => {
    const net = await deps.open()
    const Transport = await loadTransport()
    const binding = createRestRegistrationSyncBinding({ getEngine: deps.getEngine, loadTransport: () => Transport, createSigner })
    const report = await binding.syncNow({ authorityId: net.authorityId })
    return { imported: report.imported, pending: report.pending, errors: report.errorItemIds.length, signingRefused: signingRefused(), syncedAt: report.syncedAt, ms: elapsedMs(t0) }
  })
}

/** `--dir` (or `--out`): an absolute path to an existing directory. */
function requireBridgeDir(a: Record<string, string | boolean>, key: 'dir' | 'out' = 'dir'): string {
  const dir = a[key]
  if (typeof dir !== 'string' || dir.length === 0) refuse(`${key}-required`)
  if (!isAbsolute(dir)) refuse(`${key}-not-absolute`)
  let isDir = false
  try {
    isDir = statSync(dir).isDirectory()
  } catch {
    isDir = false
  }
  if (!isDir) refuse(`${key}-missing`)
  return dir
}

export async function runBridgeFsSync(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['dir', ...CALL_APPROVAL_ARG_KEYS])
  const dir = requireBridgeDir(a)
  return withOptionalSigner(deps, args, async (createSigner, signingRefused) => {
    const net = await deps.open()
    const binding = createFilesystemBridgeSyncBinding({ getEngine: deps.getEngine, openBridge: () => openFilesystemBridge(dir), createSigner })
    const report = await binding.syncNow({ authorityId: net.authorityId })
    return { imported: report.imported, pending: report.pending, errors: report.errorItemIds.length, signingRefused: signingRefused(), syncedAt: report.syncedAt, ms: elapsedMs(t0) }
  })
}

/** A decision bundle larger than this is refused unread (a bundle holds one short entry per request). */
export const BRIDGE_BUNDLE_MAX_BYTES = 16 * 1024 * 1024

export async function runBridgeFsUnpack(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['dir', 'file'])
  const dir = requireBridgeDir(a)
  const file = a.file
  if (typeof file !== 'string' || file.length === 0) refuse('file-required')
  if (!isAbsolute(file)) refuse('file-not-absolute')
  let size: number
  try {
    size = statSync(file).size
  } catch {
    refuse('file-unreadable')
  }
  if (size > BRIDGE_BUNDLE_MAX_BYTES) refuse('bundle-too-large')
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    refuse('file-unreadable')
  }
  let authorityId: string
  try {
    authorityId = parseDecisionBundle(text).authorityId
  } catch (err) {
    if (err instanceof BridgeBundleError) refuse(`bundle-${err.code}`)
    throw err
  }
  const net = await deps.open()
  if (authorityId !== net.authorityId) refuse('bundle-other-authority')
  const r = await unpackDecisionBundle(dir, text, { expectAuthorityId: net.authorityId })
  return { written: r.written, alreadyPresent: r.alreadyPresent, ms: elapsedMs(t0) }
}

export async function runBridgeFsExport(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['out'])
  const out = requireBridgeDir(a, 'out')
  const net = await deps.open()
  const r = await buildFilesystemDecisionExport({ getEngine: deps.getEngine }, net.authorityId)
  const file = join(out, r.fileName)
  try {
    // 'wx': never overwrite a bundle already shared from this folder.
    writeFileSync(file, r.text, { mode: 0o600, flag: 'wx' })
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') refuse('file-exists')
    throw err
  }
  return { file, registration: r.registrationCount, association: r.associationCount, ms: elapsedMs(t0) }
}

interface ReassociationModeIntake {
  setIntakePolicy(
    input: { authorityId: string, reassociationMode: 'manual' | 'automatic', expectedRevision?: number },
    sign: (digest: Uint8Array) => Promise<unknown>
  ): Promise<{ reassociationMode: string, revision: number, pendingProposal?: unknown }>
}

export async function runSetReassociationMode(deps: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = base(deps, args, ['mode', 'expectedRevision', 'tokenFile', 'approvalToken'])
  if (a.mode !== 'manual' && a.mode !== 'automatic') refuse('mode-invalid')
  if (a.expectedRevision !== undefined && (typeof a.expectedRevision !== 'string' || !/^\d{1,9}$/.test(a.expectedRevision))) refuse('bad-arg')
  const mode = a.mode as 'manual' | 'automatic'
  return withIntakeApproval(deps, args, async ({ sign }) => {
    const net = await deps.open()
    const intake = await deps.getEngine<ReassociationModeIntake>('intake')
    const written = await intake.setIntakePolicy({
      authorityId: net.authorityId,
      reassociationMode: mode,
      ...(typeof a.expectedRevision === 'string' ? { expectedRevision: Number(a.expectedRevision) } : {})
    }, sign)
    return {
      outcome: written.pendingProposal !== undefined ? 'co-sign-required' : 'saved',
      reassociationMode: written.reassociationMode,
      revision: written.revision,
      ms: elapsedMs(t0)
    }
  })
}

export const OFFICER_BRIDGE_VERBS = Object.freeze({
  'bridge-config': bindIntakeVerb(runBridgeConfig),
  'set-bridge-url': bindIntakeVerb(runSetBridgeUrl),
  'bridge-sync': bindIntakeVerb(runBridgeSync),
  'bridge-fs-sync': bindIntakeVerb(runBridgeFsSync),
  'bridge-fs-unpack': bindIntakeVerb(runBridgeFsUnpack),
  'bridge-fs-export': bindIntakeVerb(runBridgeFsExport),
  'set-reassociation-mode': bindIntakeVerb(runSetReassociationMode)
})
