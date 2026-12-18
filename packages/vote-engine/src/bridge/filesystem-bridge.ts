/**
 * filesystem-bridge.ts — the Node-only entry for the filesystem bridge
 * (`@votetorrent/vote-engine/filesystem-bridge`).
 *
 * It re-exports the two drop-folder transports and adds what a desktop officer (the vt CLI) or
 * the registrar's own tooling needs around them: opening one bridge root (its `registration/` and
 * `association/` sub-folders) and unpacking a decision bundle a phone officer exported.
 *
 * NOT for React Native: this module reaches `node:fs` through the transports. It is in no barrel
 * the apps load; only this package-export subpath reaches it.
 */
import { join } from 'node:path'
import { FilesystemRegistrationTransport } from '../registration/transport/filesystem-registration-transport.js'
import { FilesystemAssociationTransport } from '../association/transport/filesystem-association-transport.js'
import { BRIDGE_ASSOCIATION_DIR, BRIDGE_REGISTRATION_DIR, parseDecisionBundle } from './bridge-files.js'

export { FilesystemRegistrationTransport } from '../registration/transport/filesystem-registration-transport.js'
export type { DecisionDocument, StagedRequest, StagedRequestDocument, IRegistrationRequestIntake } from '../registration/transport/filesystem-registration-transport.js'
export { FilesystemAssociationTransport } from '../association/transport/filesystem-association-transport.js'
export { computeRegistrationRequestDigest } from '../registration/transport/registration-request-digest.js'
export { computeAssociationRequestDigest, computeAssociationAttestationDigest } from '../association/transport/association-request-digest.js'
export type {
  AssociationDecisionDocument,
  IAssociationRequestIntake,
  StagedAssociationRequest,
  StagedAttestation
} from '../association/transport/filesystem-association-transport.js'
export * from './bridge-files.js'

export interface FilesystemBridge {
  registration: FilesystemRegistrationTransport
  association: FilesystemAssociationTransport
}

/** The two authority-side transports over one bridge root. Creates nothing until first use. */
export function openFilesystemBridge (rootDir: string): FilesystemBridge {
  return {
    registration: new FilesystemRegistrationTransport({ rootDir: join(rootDir, BRIDGE_REGISTRATION_DIR) }),
    association: new FilesystemAssociationTransport({ rootDir: join(rootDir, BRIDGE_ASSOCIATION_DIR) })
  }
}

export interface UnpackReport {
  /** Decision files written. */
  written: number
  /** Decisions already in the folder with the same status, so not written again. */
  alreadyPresent: number
}

/**
 * Writes every decision in a phone-exported bundle into the bridge root as the transports' own
 * decision files. A decision the folder already holds with the same status is skipped, so
 * unpacking the same bundle twice writes nothing the second time. Refuses a bundle for another
 * authority when `expectAuthorityId` is given. Throws `BridgeBundleError` for a malformed bundle.
 */
export async function unpackDecisionBundle (rootDir: string, bundleText: string, options?: { expectAuthorityId?: string }): Promise<UnpackReport> {
  const bundle = parseDecisionBundle(bundleText)
  if (options?.expectAuthorityId !== undefined && bundle.authorityId !== options.expectAuthorityId) {
    throw new Error('decision bundle is for a different authority')
  }
  const bridge = openFilesystemBridge(rootDir)
  const present = (notices: ReadonlyArray<{ requestId: string, status: string }>): Set<string> =>
    new Set(notices.map((n) => `${n.requestId}\u0000${n.status}`))

  let written = 0
  let alreadyPresent = 0
  const regSeen = present(await bridge.registration.pollDecisions())
  for (const d of bundle.registration) {
    if (regSeen.has(`${d.requestId}\u0000${d.status}`)) { alreadyPresent++; continue }
    await bridge.registration.publishDecision(d)
    regSeen.add(`${d.requestId}\u0000${d.status}`)
    written++
  }
  const assocSeen = present(await bridge.association.pollDecisions())
  for (const d of bundle.association) {
    if (assocSeen.has(`${d.requestId}\u0000${d.status}`)) { alreadyPresent++; continue }
    await bridge.association.publishDecision(d)
    assocSeen.add(`${d.requestId}\u0000${d.status}`)
    written++
  }
  return { written, alreadyPresent }
}
