// The officer USER and FOUNDING-BUNDLE verbs (UserDetailsScreen, AddKeyScreen, RevokeKeyScreen,
// ReviseUserScreen, the recovery half of ProvisionSigningKeyScreen, FoundingBundleExportCard,
// ImportFoundingBundleScreen), over the shared @votetorrent/workflows/authority user-keys.ts,
// founding-bundle.ts and officer-intake-key.ts. The phone's hardware keys are replaced by the file
// vault's token-gated keys: the signing key under `vt.authority.signing`, the recovery key under
// `vt.authority.recovery`.
//   `user`                    read: this officer's user record (keys by their last 8 chars)
//   `add-key`                 approval-class: `--recovery` adds a vault-held recovery key; without it, a
//                             discarded mobile key exactly as AddKeyScreen does
//   `revoke-key`              approval-class: by the last 8 chars of the key, each over its own digest
//   `revise-user`             approval-class: `--name`, signed over the engine's revise digest
//   `replace-signing-key`     approval-class: regenerate the signing key, revoke the old one and add the
//                             new one under the recovery key, re-save the user, renew the intake key
//                             (`--authority` names the intake authority)
//   `renew-intake-key`        approval-class: the shared post-replacement intake renewal on its own
//   `export-founding-bundle`  approval-class: the bundle text and its fingerprint only into 0600 files
//                             (`--bundle-file`, `--fingerprint-file`)
//   `inspect-founding-bundle` read: the bundle's fingerprint and network name
//   `import-founding-bundle`  import the bundle from a 0600 file, confirmed by a 0600 `--fingerprint-file`

import { UserKeyType, type IUserEngine, type User } from '@votetorrent/vote-core'
import {
  addUserKey,
  foundingBundleExporterFrom,
  generateDiscardedMobileKey,
  isCompleteFingerprintInput,
  mapFoundingImportResult,
  renewOfficerIntakeKeyAfterKeyReplacement,
  replaceSigningKey,
  reviseUser,
  revokeUserKeys,
  userKeyRecord
} from '@votetorrent/workflows/authority'
import { CALL_APPROVAL_ARG_KEYS, withCallApproval } from '../../approval/call-approval.js'
import { assertTokenSigningKeyHeld, createTokenSigner, deleteTokenSigningKey, provisionTokenSigningKey, readTokenSigningPublicKey } from '../../approval/signer.js'
import type { ApprovalContext } from '../../approval/token.js'
import { AUTHORITY_SIGNING_ALIAS } from '../../network/authority-user.js'
import { assertSecretTarget, type OfficerVerbContext } from '../../network/network-verb-support.js'
import { officerAdminDeps, type OfficerAdminDeps } from './admin-deps.js'
import { assertTestParty, elapsedMs, officerSignerFactory, pickArgs, refuse, serializeOfficerWrite, startedNow } from './election-deps.js'
import { PERSON_TEXT_RE } from './invite-officer.js'
import { intakeDepsFor, type IntakeDeps } from './intake-deps.js'

export const AUTHORITY_RECOVERY_ALIAS = 'vt.authority.recovery'
const CURVE = 'secp256k1' as const
const TAIL_RE = /^[0-9a-f]{8}$/

const tail8 = (k: string): string => k.slice(-8)

async function userEngineOf(deps: OfficerAdminDeps, network: unknown): Promise<IUserEngine> {
  const net = await deps.openNetwork(network)
  const engine = await net.network.getCurrentUser()
  if (engine === undefined) refuse('user-unknown')
  return engine
}

function recoverySigner(deps: OfficerAdminDeps, approval: ApprovalContext, recoveryKey: string) {
  return createTokenSigner({ vault: deps.vault, token: approval, curve: CURVE, alias: AUTHORITY_RECOVERY_ALIAS, signerUserId: deps.officer.userId, signerKey: recoveryKey })
}

export async function runUser(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network'])
  assertTestParty(deps.partyId)
  const summary = await (await userEngineOf(deps, a.network)).getSummary()
  if (summary === undefined) refuse('user-unknown')
  const recovery = await readTokenSigningPublicKey({ vault: deps.vault, alias: AUTHORITY_RECOVERY_ALIAS })
  return {
    id8: summary.id.slice(0, 8),
    name: summary.name,
    keys: summary.activeKeys.map((k) => ({ key8: tail8(k.key), type: k.type, signing: k.key === deps.officer.signerKey, recovery: k.key === recovery })),
    ms: elapsedMs(t0)
  }
}

export async function runAddKey(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'recovery', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (a.recovery !== undefined && a.recovery !== true) refuse('bad-arg')
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const userEngine = await userEngineOf(deps, a.network)
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    let key
    if (a.recovery === true) {
      if ((await readTokenSigningPublicKey({ vault: deps.vault, alias: AUTHORITY_RECOVERY_ALIAS })) !== null) refuse('recovery-key-exists')
      const { publicKey } = await provisionTokenSigningKey({ vault: deps.vault, token: approval, curve: CURVE, alias: AUTHORITY_RECOVERY_ALIAS })
      key = userKeyRecord(publicKey, UserKeyType.mobile, deps.now())
    } else {
      key = generateDiscardedMobileKey(deps.now())
    }
    const summary = await userEngine.getSummary()
    const first = (summary?.activeKeys.length ?? 0) === 0
    await addUserKey({ userEngine, key, sign: first ? undefined : await signer.createSigner() })
    return { added: tail8(key.key), recovery: a.recovery === true, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runRevokeKey(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'key', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (typeof a.key !== 'string' || !TAIL_RE.test(a.key)) refuse('key-required')
  const tail = a.key
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const userEngine = await userEngineOf(deps, a.network)
    const summary = await userEngine.getSummary()
    const hits = (summary?.activeKeys ?? []).filter((k) => tail8(k.key) === tail)
    if (hits.length === 0) refuse('key-unknown')
    if (hits.length > 1) refuse('key-ambiguous')
    if (hits[0]!.key === deps.officer.signerKey) refuse('key-is-signing-key')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    await revokeUserKeys({ userEngine, keys: [hits[0]!.key], sign: await signer.createSigner() })
    return { revoked: tail, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runReviseUser(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'name', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (typeof a.name !== 'string' || !PERSON_TEXT_RE.test(a.name)) refuse('name-required')
  const name = a.name
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const userEngine = await userEngineOf(deps, a.network)
    const summary = await userEngine.getSummary()
    if (summary === undefined) refuse('user-unknown')
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    await reviseUser({ userEngine, name, imageRef: summary.imageRef, sign: await signer.createSigner(), nowMs: deps.now() })
    const local = await deps.user()
    if (local !== null) await deps.saveUser({ ...local, name })
    return { name, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runReplaceSigningKey(deps: OfficerAdminDeps, intake: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'authority', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const recoveryKey = await readTokenSigningPublicKey({ vault: deps.vault, alias: AUTHORITY_RECOVERY_ALIAS })
    if (recoveryKey === null) refuse('recovery-key-absent')
    const before = await userEngineOf(deps, a.network)
    const summary = await before.getSummary()
    if (summary === undefined) refuse('user-unknown')
    if (!summary.activeKeys.some((k) => k.key === recoveryKey)) refuse('recovery-key-unregistered')
    // Both keys are proven held under this token BEFORE the signing key is touched.
    await officerSignerFactory(deps, approval).preflight()
    await assertTokenSigningKeyHeld({ vault: deps.vault, token: approval, curve: CURVE, alias: AUTHORITY_RECOVERY_ALIAS, signerKey: recoveryKey }).catch(() => refuse('token-refused'))
    const recoverySign = recoverySigner(deps, approval, recoveryKey)
    const oldKey = summary.activeKeys.find((k) => k.key !== recoveryKey)?.key
    // The phone's step 2: a fresh signing key under the SAME alias (the old one is invalidated).
    await deleteTokenSigningKey({ vault: deps.vault, alias: AUTHORITY_SIGNING_ALIAS })
    const { publicKey } = await provisionTokenSigningKey({ vault: deps.vault, token: approval, curve: CURVE, alias: AUTHORITY_SIGNING_ALIAS })
    const newKey = userKeyRecord(publicKey, UserKeyType.mobile, deps.now())
    await replaceSigningKey({ before, after: () => userEngineOf(deps, a.network), oldKey, newKey, recoverySign })
    const local = await deps.user()
    if (local === null) refuse('identity-absent')
    const rest = local.activeKeys.filter((k) => k.key !== oldKey && k.key !== publicKey)
    await deps.saveUser({ ...local, activeKeys: [newKey, ...rest] } as User)
    const signer = officerSignerFactory(deps, approval)
    const renewal = await renewOfficerIntakeKeyAfterKeyReplacement({ getEngine: intake.getEngine, vault: intake.intakeVault, createSigner: () => signer.createSigner() })
    return { replaced: oldKey === undefined ? null : tail8(oldKey), signingKey: tail8(publicKey), intakeRenewal: renewal, ms: elapsedMs(t0) }
  }))
}

export async function runRenewIntakeKey(deps: OfficerAdminDeps, intake: IntakeDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  pickArgs(args, ['network', 'authority', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const renewal = await renewOfficerIntakeKeyAfterKeyReplacement({ getEngine: intake.getEngine, vault: intake.intakeVault, createSigner: () => signer.createSigner() })
    return { intakeRenewal: renewal, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runExportFoundingBundle(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['network', 'bundleFile', 'fingerprintFile', ...CALL_APPROVAL_ARG_KEYS])
  assertTestParty(deps.partyId)
  if (typeof a.bundleFile !== 'string') refuse('bundle-file-required')
  if (typeof a.fingerprintFile !== 'string') refuse('fingerprint-file-required')
  const bundleFile = assertSecretTarget(a.bundleFile)
  const fingerprintFile = assertSecretTarget(a.fingerprintFile)
  if (bundleFile === fingerprintFile) refuse('secret-path-same')
  return withCallApproval(args, (approval) => serializeOfficerWrite(deps.writeKey, async () => {
    const net = await deps.openNetwork(a.network)
    const signer = officerSignerFactory(deps, approval)
    await signer.preflight()
    const exporter = foundingBundleExporterFrom(await deps.user(), await signer.createSigner())
    const exported = await deps.networks().exportFoundingBundle(net.ref.hash, exporter)
    // The fingerprint is the network's anchor fingerprint, the value `mint` hands over by file only.
    deps.writeSecret(bundleFile, exported.text)
    deps.writeSecret(fingerprintFile, exported.fingerprint)
    return { bundleFile, fingerprintFile, signatures: signer.signatures(), ms: elapsedMs(t0) }
  }))
}

export async function runInspectFoundingBundle(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['bundleFile'])
  assertTestParty(deps.partyId)
  const text = deps.readSecret(a.bundleFile)
  const inspection = await deps.networks().inspectFoundingBundle(text) as unknown as Record<string, unknown>
  return { ok: inspection.ok ?? null, networkName: inspection.networkName ?? null, reason: inspection.reason ?? null, ms: elapsedMs(t0) }
}

export async function runImportFoundingBundle(deps: OfficerAdminDeps, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const t0 = startedNow()
  const a = pickArgs(args, ['bundleFile', 'fingerprintFile'])
  assertTestParty(deps.partyId)
  const fingerprint = deps.readSecret(a.fingerprintFile)
  if (!isCompleteFingerprintInput(fingerprint)) refuse('fingerprint-required')
  const text = deps.readSecret(a.bundleFile)
  return serializeOfficerWrite(deps.writeKey, async () => {
    const result = await deps.networks().importFoundingBundle(text, (await deps.user()) ?? undefined, { expectedFingerprint: fingerprint })
    const outcome = mapFoundingImportResult(result)
    if (outcome.state !== 'success' && outcome.state !== 'alreadyJoined') refuse(`import-${outcome.state}`)
    return { state: outcome.state, networkHash: outcome.networkRef.hash, ms: elapsedMs(t0) }
  })
}

const bind = (run: (deps: OfficerAdminDeps, args: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
  async (ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> => run(officerAdminDeps(ctx), args)
const bindIntake = (run: (deps: OfficerAdminDeps, intake: IntakeDeps, args: Record<string, unknown>) => Promise<Record<string, unknown>>) =>
  async (ctx: OfficerVerbContext, args: Record<string, unknown>): Promise<Record<string, unknown>> => run(officerAdminDeps(ctx), intakeDepsFor(ctx, args), args)

export const OFFICER_USER_VERBS = Object.freeze({
  user: bind(runUser),
  'add-key': bind(runAddKey),
  'revoke-key': bind(runRevokeKey),
  'revise-user': bind(runReviseUser),
  'replace-signing-key': bindIntake(runReplaceSigningKey),
  'renew-intake-key': bindIntake(runRenewIntakeKey),
  'export-founding-bundle': bind(runExportFoundingBundle),
  'inspect-founding-bundle': bind(runInspectFoundingBundle),
  'import-founding-bundle': bind(runImportFoundingBundle)
})

export const OFFICER_USER_VERB_NAMES: readonly string[] = Object.freeze(Object.keys(OFFICER_USER_VERBS))
