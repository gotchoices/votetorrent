/**
 * bridge-files.ts — the filesystem bridge's documents, without the filesystem.
 *
 * The filesystem bridge's two transports (`filesystem-registration-transport.ts`,
 * `filesystem-association-transport.ts`) read and write a drop folder through `node:fs`, so a
 * phone cannot load them. A phone officer instead PICKS staged files the registrar handed over
 * and EXPORTS one decision bundle for the registrar to unpack into its folder. This module is the
 * part both sides share, and it imports nothing at runtime: it parses one staged file into the
 * same document shape the transports read, and it builds and parses the decision bundle.
 *
 * Folder layout the bundle and the vt CLI agree on: one bridge root holding `registration/`
 * (the registration transport's `requests/` and `decisions/`) and `association/` (the association
 * transport's `requests/`, `attestations/` and `decisions/`).
 *
 * Like the transports, this module verifies nothing. A parsed staged document conveys no
 * authority: the requester's own signature, checked by the schema at INSERT, is the only gate.
 * The checks here are shape checks only, so a malformed file is reported instead of half-read.
 * Error results carry a fixed reason code, never file content (staged files hold registrant PII).
 */
import type { AssociationAttestationAnswer, AssociationRequestInit, RegistrationRequestInit, Signature } from '@votetorrent/vote-core'
import type { DecisionDocument, StagedRequest } from '../registration/transport/filesystem-registration-transport.js'
import type { AssociationDecisionDocument, StagedAssociationRequest, StagedAttestation } from '../association/transport/filesystem-association-transport.js'

/** The sub-folder of a bridge root that each transport owns. */
export const BRIDGE_REGISTRATION_DIR = 'registration'
export const BRIDGE_ASSOCIATION_DIR = 'association'

/** Same rule as the transports' own filename-safety check. */
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/

function isSafeIdentifier (value: unknown): value is string {
  return typeof value === 'string' && SAFE_IDENTIFIER_PATTERN.test(value) && !value.includes('..')
}

function isRecord (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSignature (value: unknown): value is Signature {
  return isRecord(value) && typeof value.signature === 'string' && typeof value.signerKey === 'string'
}

/** Why a picked file was not read. Fixed codes only. */
export type BridgeFileRefusal = 'not-json' | 'unknown-version' | 'unrecognized' | 'bad-request-id' | 'missing-member'

export type ParsedBridgeFile =
  | { kind: 'registration-request', doc: StagedRequest }
  | { kind: 'association-request', doc: StagedAssociationRequest }
  | { kind: 'association-attestation', doc: StagedAttestation }
  | { kind: 'refused', reason: BridgeFileRefusal, requestId?: string }

/**
 * Reads one staged bridge file. Which of the three documents it is follows from its members:
 * an `answer` is an association attestation, an `init` with a `payload` a registration request,
 * an `init` with a `deviceKey` an association request. `cursor` is the file's sequence prefix
 * when `fileName` carries one, else the empty string (a picked file has no folder order).
 */
export function parseBridgeStagedFile (text: string, fileName?: string): ParsedBridgeFile {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return { kind: 'refused', reason: 'not-json' }
  }
  if (!isRecord(body)) return { kind: 'refused', reason: 'unrecognized' }
  if (body.version !== 1) return { kind: 'refused', reason: 'unknown-version' }
  const requestId = body.requestId
  if (!isSafeIdentifier(requestId)) return { kind: 'refused', reason: 'bad-request-id' }
  const cursor = fileName !== undefined ? (/^(\d{16})-/.exec(fileName)?.[1] ?? '') : ''
  const common = (): { requesterKey: string, signature: Signature, stagedAt: string } | undefined => {
    if (typeof body.requesterKey !== 'string' || !isSignature(body.signature) || typeof body.stagedAt !== 'string') return undefined
    return { requesterKey: body.requesterKey, signature: body.signature, stagedAt: body.stagedAt }
  }

  if (isRecord(body.answer)) {
    const answer = body.answer
    if (answer.requestId !== requestId || typeof answer.nonce !== 'string' || !isRecord(answer.attestation)) {
      return { kind: 'refused', reason: 'missing-member', requestId }
    }
    const c = common()
    if (!c) return { kind: 'refused', reason: 'missing-member', requestId }
    return { kind: 'association-attestation', doc: { version: 1, requestId, answer: answer as unknown as AssociationAttestationAnswer, ...c, cursor } }
  }

  if (isRecord(body.init)) {
    const init = body.init
    if (init.id !== requestId) return { kind: 'refused', reason: 'bad-request-id', requestId }
    if (typeof init.authorityId !== 'string' || typeof init.submittedAt !== 'string') {
      return { kind: 'refused', reason: 'missing-member', requestId }
    }
    const c = common()
    if (!c) return { kind: 'refused', reason: 'missing-member', requestId }
    if (isRecord(init.payload)) {
      return { kind: 'registration-request', doc: { version: 1, requestId, init: init as unknown as RegistrationRequestInit, ...c, cursor } }
    }
    if (typeof init.deviceKey === 'string' && typeof init.registrantId === 'string') {
      return { kind: 'association-request', doc: { version: 1, requestId, init: init as unknown as AssociationRequestInit, ...c, cursor } }
    }
  }
  return { kind: 'refused', reason: 'unrecognized', requestId }
}

export const BRIDGE_DECISION_BUNDLE_KIND = 'votetorrent-bridge-decisions'

export type BridgeRegistrationDecision = Omit<DecisionDocument, 'version'>
export type BridgeAssociationDecision = Omit<AssociationDecisionDocument, 'version'>

/**
 * One exported file carrying every decision a phone officer hands back over the filesystem
 * bridge. A phone can save only one file at a time on Android, so the decisions travel together;
 * `unpackDecisionBundle` (the Node-only `filesystem-bridge` entry, and `vt officer
 * bridge-fs-unpack`) writes each one into the bridge root as the transports' own decision files.
 */
export interface BridgeDecisionBundle {
  version: 1
  kind: typeof BRIDGE_DECISION_BUNDLE_KIND
  authorityId: string
  exportedAt: string
  registration: BridgeRegistrationDecision[]
  association: BridgeAssociationDecision[]
}

const REGISTRATION_STATUSES = new Set(['p', 'a', 'r'])
const ASSOCIATION_STATUSES = new Set(['p', 'c', 'a', 'r'])

/** Builds the bundle and the file name to save it under. */
export function formatDecisionBundle (input: {
  authorityId: string
  registration: readonly BridgeRegistrationDecision[]
  association: readonly BridgeAssociationDecision[]
  now?: Date
}): { fileName: string, text: string, bundle: BridgeDecisionBundle } {
  const now = input.now ?? new Date()
  const bundle: BridgeDecisionBundle = {
    version: 1,
    kind: BRIDGE_DECISION_BUNDLE_KIND,
    authorityId: input.authorityId,
    exportedAt: now.toISOString(),
    registration: [...input.registration],
    association: [...input.association]
  }
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  return { fileName: `votetorrent-decisions-${stamp}.json`, text: JSON.stringify(bundle, null, 2), bundle }
}

export class BridgeBundleError extends Error {
  readonly code: 'not-json' | 'not-a-bundle' | 'bad-entry'
  constructor (code: 'not-json' | 'not-a-bundle' | 'bad-entry') {
    super(`decision bundle refused: ${code}`)
    this.name = 'BridgeBundleError'
    this.code = code
  }
}

function checkDecision (d: unknown, statuses: ReadonlySet<string>): void {
  if (!isRecord(d) || !isSafeIdentifier(d.requestId) || typeof d.status !== 'string' || !statuses.has(d.status) || typeof d.decidedAt !== 'string') {
    throw new BridgeBundleError('bad-entry')
  }
  for (const key of ['reason', 'challengeNonce']) {
    if (d[key] !== undefined && typeof d[key] !== 'string') throw new BridgeBundleError('bad-entry')
  }
}

/** Parses and shape-checks a bundle. Throws `BridgeBundleError` (a fixed code, no content). */
export function parseDecisionBundle (text: string): BridgeDecisionBundle {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new BridgeBundleError('not-json')
  }
  if (!isRecord(body) || body.version !== 1 || body.kind !== BRIDGE_DECISION_BUNDLE_KIND || typeof body.authorityId !== 'string' ||
    !Array.isArray(body.registration) || !Array.isArray(body.association)) {
    throw new BridgeBundleError('not-a-bundle')
  }
  for (const d of body.registration) checkDecision(d, REGISTRATION_STATUSES)
  for (const d of body.association) checkDecision(d, ASSOCIATION_STATUSES)
  return body as unknown as BridgeDecisionBundle
}
