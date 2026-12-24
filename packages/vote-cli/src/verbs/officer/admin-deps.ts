// The binding from the daemon's verb context to the officer ADMINISTRATION verbs (signature tasks,
// officer and authority invitations, administration changes): the election verbs' refusal class, argument
// allow-list, party gate, token-gated signer and write chain (election-deps.ts), plus this group's
// engines over one opened network and the create-once secret files a share is handed over in.
//
// Ids in replies are the 8-char prefixes this package always shows (a user id is a UUID, so its prefix
// is hex); a verb that takes an id takes the same 8-char prefix and resolves it against the list the
// engine returns, refusing an absent or ambiguous match. Nothing here logs.

import type { IAuthorityEngine, IInvitationEngine, INetworksEngine, ISignatureTasksEngine, User } from '@votetorrent/vote-core'
import { InvitationEngine, SignatureTasksEngine } from '@votetorrent/vote-engine/rn'
import type { ApprovalScopedVault } from '../../approval/signer.js'
import { loadAuthorityUser } from '../../network/authority-user.js'
import { officerEngine, readSecretSource, writeSecretFile, type OfficerVerbContext } from '../../network/network-verb-support.js'
import type { SecretRegistry } from '../../secrecy/redact.js'
import { ensurePrivateDir } from '../../vault/private-file.js'
import { officerElectionDeps, openOfficerNetwork, refuse, type OfficerIdentity, type OpenedOfficerNetwork } from './election-deps.js'
import { electionNow } from '@votetorrent/vote-engine/rn'

export const ID8_RE = /^[0-9a-f]{8}$/
export const SLOT_CID_RE = /^[A-Za-z0-9]{8,128}$/

export type TasksEngineFull = Pick<ISignatureTasksEngine, 'getRequestedSignatures' | 'getSignatureDigest' | 'completeSignature' | 'getTaskSigningStatus'>

export interface OpenedAdminNetwork extends OpenedOfficerNetwork {
  /** A FRESH authority engine per call (the promotion outcome is read from the instance proposeAdmin ran on). */
  openAuthority(): Promise<IAuthorityEngine>
  invitations: IInvitationEngine
  tasksEngine: TasksEngineFull
}

export interface OfficerAdminDeps {
  readonly partyId: string
  readonly secretsDir: string
  readonly secrets: SecretRegistry
  readonly vault: ApprovalScopedVault
  /** Refuses `identity-absent` / `identity-corrupt` until `found`/`join` provisioned the officer. */
  readonly officer: OfficerIdentity
  /** The public User record of this peer (`node/user.json`), or null. */
  user(): Promise<User | null>
  /** Replace the public User record (after a key replacement). */
  saveUser(user: User): Promise<void>
  /** The role's NetworksEngine (founding-bundle export, inspect and import). */
  networks(): INetworksEngine
  now(): number
  /** This daemon's CadreNode: its peer id and live connections (the authority-presence reads). */
  readonly node: unknown
  readonly writeKey: object
  openNetwork(hash: unknown): Promise<OpenedAdminNetwork>
  /** Register `text` as a secret, then write it create-once 0600 under a `secrets` dir. Returns the path. */
  writeSecret(path: unknown, text: string): string
  /** Read a 0600 secret file of this uid (trimmed). */
  readSecret(path: unknown): string
}

export function officerAdminDeps(ctx: OfficerVerbContext): OfficerAdminDeps {
  ensurePrivateDir(ctx.secretsDir)
  const base = officerElectionDeps(ctx)
  return {
    partyId: base.partyId,
    secretsDir: base.secretsDir,
    secrets: base.secrets,
    vault: base.vault,
    get officer() {
      return base.officer
    },
    user: () => loadAuthorityUser(ctx),
    saveUser: (user: User) => ctx.saveUser(user),
    networks: () => officerEngine(ctx) as unknown as INetworksEngine,
    now: electionNow,
    node: ctx.node,
    writeKey: ctx,
    async openNetwork(hash: unknown) {
      const opened = await openOfficerNetwork(ctx, hash)
      return {
        ...opened,
        openAuthority: async () => (await opened.network.openAuthority(opened.authorityId)) as IAuthorityEngine,
        invitations: new InvitationEngine(opened.est),
        tasksEngine: new SignatureTasksEngine(opened.ref, opened.est)
      }
    },
    writeSecret(path: unknown, text: string) {
      if (typeof path !== 'string') refuse('secret-path-relative')
      registerShareSecret(ctx.secrets, text)
      return writeSecretFile(path, text)
    },
    readSecret(path: unknown) {
      if (typeof path !== 'string') refuse('secret-path-relative')
      const text = readSecretSource(path)
      registerShareSecret(ctx.secrets, text)
      return text
    }
  }
}

/**
 * Register a handed-over secret. An invitation share is JSON whose field names are ordinary text, so
 * the whole share is masked as a unit and only its one-time private key is masked by every 16-char
 * window too. Any other text is masked whole and by window.
 */
export function registerShareSecret(secrets: SecretRegistry, text: string): void {
  let invitePrivate: unknown
  try {
    invitePrivate = (JSON.parse(text) as { invitePrivate?: unknown } | null)?.invitePrivate
  } catch {
    invitePrivate = undefined
  }
  if (typeof invitePrivate === 'string') {
    secrets.add(text)
    secrets.add(invitePrivate, { windows: true })
  } else {
    secrets.add(text, { windows: true })
  }
}

/** The 8-char prefix of an id, as every reply shows it. */
export const id8 = (id: string): string => id.slice(0, 8)

/** The single id in `ids` whose prefix is `prefix`: `<what>-unknown` when none, `<what>-ambiguous` when several. */
export function matchId8(ids: readonly string[], prefix: unknown, what: string): string {
  if (typeof prefix !== 'string' || !ID8_RE.test(prefix)) refuse(`${what}-required`)
  const hits = [...new Set(ids.filter((id) => id.slice(0, 8) === prefix))]
  if (hits.length === 0) refuse(`${what}-unknown`)
  if (hits.length > 1) refuse(`${what}-ambiguous`)
  return hits[0]!
}

/** A comma list or a repeated flag, as `buildVerbArgs` hands it over. */
export function listArg(v: unknown): string[] {
  if (v === undefined) return []
  const parts = (Array.isArray(v) ? v : [v]).flatMap((x) => (typeof x === 'string' ? x.split(',') : [String(x)]))
  return parts.map((p) => p.trim()).filter((p) => p.length > 0)
}
