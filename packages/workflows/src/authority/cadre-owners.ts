/**
 * cadre-owners.ts — more than one owner per network (tester item 7, 2026-11-28).
 *
 * The phone that creates a network becomes its cadre's owner at its first voter invitation
 * (`ensureVoterInviteOwner`), and only an owner can admit machines or mint voter invitations. With
 * one owner, losing or uninstalling that phone ended both for good. This module lets any owner add
 * another owner key and remove one, over cadre-core's own owner-key API
 * (`CadreNode.listOwnerKeys / addOwner / planOwnerKeyRemoval / removeOwner`), which enforces the
 * rules itself:
 *   - only an owner signs an add or a removal (`not-an-owner`);
 *   - the last owner can never be removed (`last-owner`, the control schema's MinOneOwner);
 *   - an owner cannot remove its own key (`self`): another owner does it;
 *   - an add, or a removal that must re-vouch rows, is refused while no other member is reachable
 *     (`alone`): the row would stay on this phone.
 * This module adds nothing to those rules. It reads them back as typed outcomes for the screen and,
 * on removal, re-vouches every row the removed key vouched, so machines and owners it admitted stay
 * members.
 *
 * The other phone's owner key is the ed25519 public key `getIdentityOwnerKey().publicKeyB64`
 * (base64url, 43 chars), shown on that phone by `readOwners(...).thisPhoneKey`. Never logs a key.
 */

/** One owner key as the screen shows it. */
export interface CadreOwnerView {
  key: string
  label: string | null
  /** This phone's own owner key. */
  isThisPhone: boolean
}

/** Why a removal is not offered, or was refused. */
export type OwnerRemovalBlock = 'last-owner' | 'self' | 'not-an-owner' | 'unknown' | 'alone'

export interface CadreOwnersView {
  owners: CadreOwnerView[]
  /** This phone's owner key, for another owner to add. */
  thisPhoneKey: string
  /** This phone holds one of the owner keys, so it may add and remove. */
  thisPhoneIsOwner: boolean
}

/** The structural slice of a cadre-core `CadreNode` this module uses. */
export interface CadreOwnersNode {
  getIdentityOwnerKey(): { publicKeyB64: string; privateKeyB64: string }
  getSeedBootstrapService(): { canAuthorize(): boolean } | null
  initializeSeedBootstrap(ownerPrivateKey: string): Promise<void>
  listOwnerKeys(): Promise<Array<{ key: string; label: string | null; heldHere: boolean }>>
  addOwner(ownerPublicKeyB64: string, options?: { label?: string }): Promise<boolean>
  planOwnerKeyRemoval(ownerPublicKeyB64: string): Promise<{
    refusal: string | null
    dependents: { owners: string[]; peers: string[] }
  }>
  removeOwner(
    ownerPublicKeyB64: string,
    options?: { revouch?: { owners?: readonly string[]; peers?: readonly string[] } },
  ): Promise<{ removed: boolean }>
}

const OWNER_KEY_RE = /^[A-Za-z0-9_-]{43}$/
const MAX_LABEL = 64

/** A pasted or scanned owner key, trimmed; undefined unless it is a 32-byte base64url key. */
export function parseOwnerKey(raw: string): string | undefined {
  const key = raw.trim()
  return OWNER_KEY_RE.test(key) ? key : undefined
}

export async function readOwners(node: CadreOwnersNode): Promise<CadreOwnersView> {
  const thisPhoneKey = node.getIdentityOwnerKey().publicKeyB64
  const rows = await node.listOwnerKeys()
  const owners = rows
    .map((r) => ({ key: r.key, label: r.label, isThisPhone: r.key === thisPhoneKey || r.heldHere }))
    // This phone first, then by label, so the list does not reshuffle between reads.
    .sort((a, b) => Number(b.isThisPhone) - Number(a.isThisPhone) || (a.label ?? '').localeCompare(b.label ?? '') || a.key.localeCompare(b.key))
  return { owners, thisPhoneKey, thisPhoneIsOwner: owners.some((o) => o.isThisPhone) }
}

/**
 * Whether the screen offers Remove for `owner`, without a network read: never for the last owner
 * or this phone's own key, and never from a phone that is not an owner. cadre-core re-checks all
 * of it at removal time.
 */
export function removalBlock(view: CadreOwnersView, owner: CadreOwnerView): OwnerRemovalBlock | null {
  if (view.owners.length <= 1) return 'last-owner'
  if (owner.isThisPhone) return 'self'
  if (!view.thisPhoneIsOwner) return 'not-an-owner'
  return null
}

/** The signer that writes owner rows must be wired; an owner phone may not have wired it yet. */
async function ensureOwnerSigner(node: CadreOwnersNode): Promise<void> {
  if (!node.getSeedBootstrapService()?.canAuthorize()) {
    await node.initializeSeedBootstrap(node.getIdentityOwnerKey().privateKeyB64)
  }
}

export type AddOwnerOutcome =
  | { ok: true; added: boolean }
  | { ok: false; reason: 'invalid-key' | 'not-an-owner' | 'alone' | 'failed' }

/** Adds `rawKey` as an owner, signed by this phone's owner key. `added: false` = already an owner. */
export async function addCadreOwner(node: CadreOwnersNode, rawKey: string, label?: string): Promise<AddOwnerOutcome> {
  const key = parseOwnerKey(rawKey)
  if (!key) return { ok: false, reason: 'invalid-key' }
  try {
    const view = await readOwners(node)
    if (!view.thisPhoneIsOwner) return { ok: false, reason: 'not-an-owner' }
    await ensureOwnerSigner(node)
    const trimmed = label?.trim().slice(0, MAX_LABEL)
    const added = await node.addOwner(key, trimmed ? { label: trimmed } : {})
    return { ok: true, added }
  } catch (error) {
    if (refusalCode(error) === 'alone') return { ok: false, reason: 'alone' }
    console.warn('[cadre-owners] add failed:', describeOwnerFailure(error))
    return { ok: false, reason: 'failed' }
  }
}

export type RemoveOwnerOutcome =
  | { ok: true; removed: boolean }
  | { ok: false; reason: OwnerRemovalBlock | 'failed' }

/**
 * Removes `key`, re-vouching every owner and machine it vouched under this phone's key first, so
 * nothing it admitted drops out of the network with it.
 *
 * The signer is wired BEFORE the plan is read: cadre-core's plan judges "this node is an owner" by
 * the wired signer, so an owner phone with none wired yet (added as an owner while its app ran, or a
 * boot re-anchor that timed out) would otherwise be refused `not-an-owner`. Wiring is offered only
 * to a phone whose key is a live owner row, as for an add.
 */
export async function removeCadreOwner(node: CadreOwnersNode, key: string): Promise<RemoveOwnerOutcome> {
  try {
    const view = await readOwners(node)
    if (!view.thisPhoneIsOwner) return { ok: false, reason: 'not-an-owner' }
    await ensureOwnerSigner(node)
    const plan = await node.planOwnerKeyRemoval(key)
    if (plan.refusal !== null) return { ok: false, reason: asBlock(plan.refusal) }
    const result = await node.removeOwner(key, {
      revouch: { owners: plan.dependents.owners, peers: plan.dependents.peers },
    })
    return { ok: true, removed: result.removed }
  } catch (error) {
    const code = refusalCode(error)
    if (code !== undefined) return { ok: false, reason: asBlock(code) }
    console.warn('[cadre-owners] remove failed:', describeOwnerFailure(error))
    return { ok: false, reason: 'failed' }
  }
}

function asBlock(code: string): OwnerRemovalBlock | 'failed' {
  return code === 'last-owner' || code === 'self' || code === 'not-an-owner' || code === 'unknown' || code === 'alone'
    ? code
    : 'failed'
}

/** cadre-core's by-name refusals carry `code`; checked structurally so module duplication cannot hide one. */
function refusalCode(error: unknown): string | undefined {
  const e = error as { name?: unknown; code?: unknown } | null
  if (!e || typeof e.code !== 'string') return undefined
  return e.name === 'OwnerKeyAddRefusedError' || e.name === 'OwnerKeyRemovalRefusedError' ? e.code : undefined
}

/** A key, signature, stamp or peer id: any base64, base64url or hex run of 20 or more characters. */
const KEY_MATERIAL_RE = /[A-Za-z0-9+/_=-]{20,}/g
const MAX_DETAIL = 240

/**
 * The error's class and message (and its cause's), with anything key-shaped cut out, so a logged
 * failure names the CHECK constraint that refused it (`ConstraintError: CHECK constraint failed:
 * Authorized`) without logging a key.
 */
export function describeOwnerFailure(error: unknown): string {
  if (!(error instanceof Error)) return typeof error
  const scrub = (text: string): string => text.replace(KEY_MATERIAL_RE, '<redacted>').slice(0, MAX_DETAIL)
  const cause = error.cause instanceof Error ? ` (cause ${error.cause.name}: ${scrub(error.cause.message)})` : ''
  return `${error.name}: ${scrub(error.message)}${cause}`
}

// ---------------------------------------------------------------------------------------------
// Officer cohorts (scaling-optimization, 2026-12-20): every 'vrg' officer can mint voter codes.
//
// Minting a voter code needs a cadre owner (`ensureVoterInviteOwner`), and a device that joined by
// invitation can never become the cadre's first owner. Before this, a second officer could mint only
// after the founder ran `add-owner` with a key file the second officer had exported. Now the officer
// that sends a 'vrg' officer invitation can mint a cadre-core owner grant beside it: a single-use bearer
// credential, live no longer than the invitation, that the invitee redeems once it has accepted. The
// grant travels inside the invitation's share text and is exactly as secret.
// ---------------------------------------------------------------------------------------------

/** The longest an officer's owner grant lives, whatever the invitation's own expiration says. */
export const OFFICER_OWNER_GRANT_MAX_MS = 7 * 24 * 60 * 60 * 1000

/** The owner slice that mints a grant (an owner phone's `CadreNode`). */
export interface OwnerGrantMintNode {
  createOwnerGrant(options?: { label?: string; expiresInMs?: number | null; uses?: number }): Promise<{ encoded: string; reach: string }>
}

/** The slice that redeems one: the invitee's own node with its identity owner signer. */
export interface OwnerGrantRedeemNode {
  getIdentityOwnerSigner(): unknown
  redeemOwnerGrant(bundle: unknown, signer: unknown): Promise<{ ownerKey: string; alreadyOwner: boolean }>
  wireOwnKeyIfOwner(signer?: unknown): Promise<boolean>
}

export type OfficerOwnerGrantRefusal = 'invite-expired' | 'invite-expiration-invalid'

export class OfficerOwnerGrantError extends Error {
  readonly reason: OfficerOwnerGrantRefusal
  constructor(reason: OfficerOwnerGrantRefusal) {
    super('officer-owner-grant: refused')
    this.name = 'OfficerOwnerGrantError'
    this.reason = reason
  }
}

/** How long the grant lives: until the invitation expires, at most {@link OFFICER_OWNER_GRANT_MAX_MS}. */
export function officerOwnerGrantLifetimeMs(inviteExpiration: string, nowMs: number = Date.now()): number {
  const raw = inviteExpiration.trim()
  const at = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : `${raw}Z`)
  if (!Number.isFinite(at)) throw new OfficerOwnerGrantError('invite-expiration-invalid')
  const left = at - nowMs
  if (left <= 0) throw new OfficerOwnerGrantError('invite-expired')
  return Math.min(left, OFFICER_OWNER_GRANT_MAX_MS)
}

/** Mint the single-use owner grant for a 'vrg' officer invitation. The encoded bundle is a secret. */
export async function mintOfficerOwnerGrant(
  node: OwnerGrantMintNode,
  args: { label: string; inviteExpiration: string; nowMs?: number },
): Promise<{ encoded: string; reach: string; expiresInMs: number }> {
  const expiresInMs = officerOwnerGrantLifetimeMs(args.inviteExpiration, args.nowMs)
  const label = args.label.trim().slice(0, MAX_LABEL)
  const minted = await node.createOwnerGrant({ uses: 1, expiresInMs, ...(label !== '' ? { label } : {}) })
  return { encoded: minted.encoded, reach: minted.reach, expiresInMs }
}

/**
 * Redeem an officer's owner grant on the invitee's node, then wire its identity owner key so this node
 * signs invitations (cadre-core wires nothing itself). `decode` is cadre-core's `decodeOwnerGrant`,
 * which refuses anything that is not a grant. Returns whether this node now holds an owner key.
 */
export async function redeemOfficerOwnerGrant(
  node: OwnerGrantRedeemNode,
  encoded: string,
  decode: (encoded: string) => unknown,
): Promise<{ ownerKey: string; alreadyOwner: boolean; wired: boolean }> {
  const bundle = decode(encoded.trim())
  const signer = node.getIdentityOwnerSigner()
  const redeemed = await node.redeemOwnerGrant(bundle, signer)
  const wired = await node.wireOwnKeyIfOwner(signer)
  return { ownerKey: redeemed.ownerKey, alreadyOwner: redeemed.alreadyOwner, wired }
}

/** The slice that lists and withdraws grants (an owner phone's `CadreNode`). */
export interface OwnerGrantWithdrawNode {
  listOwnerGrants(): Promise<ReadonlyArray<{ grant: { key: string; label?: string | null }; live: boolean; usesRecorded: number }>>
  withdrawOwnerGrant(key: string): Promise<boolean>
}

/**
 * Withdraw every live, unused owner grant minted for an officer of this name (the grant's label). Two open
 * invitations to the same name lose both: the wrong direction to fail is leaving one redeemable. Never
 * throws; `left` counts the grants still live, and an unreadable grant list counts as one.
 */
export async function withdrawOfficerOwnerGrants(node: OwnerGrantWithdrawNode, name: string): Promise<{ withdrawn: number; left: number }> {
  const label = name.trim().slice(0, MAX_LABEL)
  let withdrawn = 0
  let left = 0
  try {
    for (const { grant, live, usesRecorded } of await node.listOwnerGrants()) {
      if (!live || usesRecorded > 0 || (grant.label ?? '') !== label) continue
      try {
        await node.withdrawOwnerGrant(grant.key)
        withdrawn++
      } catch {
        left++
      }
    }
  } catch {
    left++
  }
  return { withdrawn, left }
}
