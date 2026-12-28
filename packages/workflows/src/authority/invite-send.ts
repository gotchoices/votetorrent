/**
 * invite-send.ts: send and answer officer ('of') and authority ('au') invitations.
 *
 * Moved from `apps/VoteTorrentAuthority/src/screens/admin/AdministratorInvitationScreen.tsx`
 * (`sendInvitation`, `respond`), `screens/authorities/AuthorityInvitationScreen.tsx` (the same pair) and
 * `engines/officer-accept-provisioning.ts` (the provisioning record), so the screens and the vt CLI make
 * the same engine calls in the same order and write the same share text.
 *
 * Secrecy contract: nothing here logs. The share text carries the one-time invite private key; it is
 * returned to the caller exactly once and never kept. The signer arrives as a callback.
 */
import type {
  IAuthorityEngine,
  IInvitationEngine,
  OfficerAcceptProvisioning,
  OfficerInit,
  Scope,
  User
} from '@votetorrent/vote-core'
import type { SignCallback } from '../platform/signer.js'
import {
  mintOfficerOwnerGrant,
  redeemOfficerOwnerGrant,
  withdrawOfficerOwnerGrants,
  type OwnerGrantMintNode,
  type OwnerGrantRedeemNode,
  type OwnerGrantWithdrawNode
} from './cadre-owners.js'
import { parseInviteShare, resolveInviteFromShare, withInviteLookupTimeout, withOwnerGrant } from './invite-share.js'
import { ensureVoterInviteOwner, type VoterInviteNode } from './voter-invite.js'

/** The scopes a founding officer holds (AddNetworkScreen) and the default for an invited officer. */
export const FOUNDING_OFFICER_SCOPES: readonly Scope[] = Object.freeze([
  'rn',
  'rad',
  'vrg', // registrant, association, challenge and polling-device administration
  'iad',
  'uai',
  'ceb',
  'mel',
  'cap', // authority-peer configuration
  'ik'
] as Scope[])

export interface SendOfficerInviteParams {
  authorityEngine: Pick<IAuthorityEngine, 'createOfficerInvite' | 'saveInviteWithSigning'>
  init: OfficerInit
  sign: SignCallback
  /**
   * Officer cohorts: this owner's node, to put a single-use cadre owner grant in the share so the invitee
   * can mint voter codes once it has accepted. Needs 'vrg' among the scopes; both that and an owner (the
   * cadre's first owner is seated here, as at a first voter code) are settled before the invite is written.
   */
  ownerGrantNode?: OwnerGrantMintNode & VoterInviteNode
}

/** What became of the owner grant asked for. A failed mint leaves a valid invitation without one. */
export type SentOwnerGrant = { ok: true; reach: string; expiresInMs: number } | { ok: false; error: unknown }

export interface SentOfficerInviteShare {
  shareText: string
  /** Present only when a grant was asked for. */
  ownerGrant?: SentOwnerGrant
}

/**
 * Mint the one-time officer invite, save it signed under 'rad' (the engine computes the digest), and
 * return the share text the invitee pastes. The field set and order are the screen's: invitePrivate,
 * inviteKey, inviteSignature, expiration, type, name, title.
 */
export async function sendOfficerInvite(params: SendOfficerInviteParams): Promise<SentOfficerInviteShare> {
  const node = params.ownerGrantNode
  if (node !== undefined) {
    if (!params.init.scopes.includes('vrg' as Scope)) throw coded('officer-invite: an owner grant needs the vrg scope', 'grant-needs-vrg')
    await ensureVoterInviteOwner(node)
  }
  const invite = params.authorityEngine.createOfficerInvite(params.init)
  await params.authorityEngine.saveInviteWithSigning(invite, 'rad' as Scope, params.sign)
  const shareText = JSON.stringify({
    invitePrivate: invite.invitePrivate,
    inviteKey: invite.inviteKey,
    inviteSignature: invite.inviteSignature,
    expiration: invite.expiration,
    type: invite.type,
    name: invite.name,
    title: invite.title
  })
  if (node === undefined) return { shareText }
  // The invitation is written: from here a failure must not cost the caller the only copy of the share.
  try {
    const grant = await mintOfficerOwnerGrant(node, { label: params.init.name, inviteExpiration: String(invite.expiration) })
    return { shareText: withOwnerGrant(shareText, grant.encoded), ownerGrant: { ok: true, reach: grant.reach, expiresInMs: grant.expiresInMs } }
  } catch (error) {
    return { shareText, ownerGrant: { ok: false, error } }
  }
}

export interface SendAuthorityInviteParams {
  authorityEngine: Pick<IAuthorityEngine, 'createAuthorityInvite' | 'saveInviteWithSigning'>
  name: string
  sign: SignCallback
}

/** The authority-invite counterpart: saved signed under 'iad'; the share has no title. */
export async function sendAuthorityInvite(params: SendAuthorityInviteParams): Promise<{ shareText: string }> {
  const invite = params.authorityEngine.createAuthorityInvite(params.name)
  await params.authorityEngine.saveInviteWithSigning(invite, 'iad' as Scope, params.sign)
  const shareText = JSON.stringify({
    invitePrivate: invite.invitePrivate,
    inviteKey: invite.inviteKey,
    inviteSignature: invite.inviteSignature,
    expiration: invite.expiration,
    type: invite.type,
    name: invite.name
  })
  return { shareText }
}

function coded(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/**
 * 66.1-07 (D-12): what an officer's Accept sends so the officer's User and UserKey exist on the network.
 * `userId` is the stored device user id (officer standing is matched on it) and `signingKey` is the
 * CURRENT signing key, `activeKeys[0]`, the key every later officer signature is attributed to. A
 * missing user or key is `NO_KEY_PROVISIONED`, the code the app routes to secure signing setup.
 */
export function officerAcceptProvisioningFrom(user: Pick<User, 'id' | 'name' | 'activeKeys'> | null | undefined): OfficerAcceptProvisioning {
  if (!user) throw coded('officer-accept-provisioning: no device signing key provisioned', 'NO_KEY_PROVISIONED')
  const current = user.activeKeys?.[0]
  if (!current || typeof current.key !== 'string' || current.key.length === 0) {
    throw coded('officer-accept-provisioning: device user has no active key', 'NO_KEY_PROVISIONED')
  }
  return {
    userId: user.id,
    name: user.name,
    signingKey: { key: current.key, type: current.type, expiration: current.expiration }
  }
}

type InviteLookupEngine = Pick<IInvitationEngine, 'resolveInviteSlot' | 'getKeyholderInvite' | 'getOfficerInvite' | 'getAuthorityInvite' | 'respondToInvite'>

export interface AnswerOfficerInviteParams {
  invitations: InviteLookupEngine
  shareText: string
  accept: boolean
  /** Read BEFORE any engine call on accept (a phone with no key goes to signing setup); never read on decline. */
  provisioning?: () => Promise<OfficerAcceptProvisioning>
  lookupTimeoutMs?: number
  /** Redeems an owner grant the share carries, once the accept is written. A decline never redeems it. */
  ownerGrant?: OfficerGrantRedeemer
}

/** This device's node and cadre-core's `decodeOwnerGrant`. */
export interface OfficerGrantRedeemer {
  node: OwnerGrantRedeemNode
  decode: (encoded: string) => unknown
}

/** What became of the grant in an accepted share; the accept itself stands either way. */
export type RedeemedOfficerGrant = { ok: true; ownerKey: string; alreadyOwner: boolean; wired: boolean } | { ok: false; error: unknown }

/** Redeem the owner grant `shareText` carries: at the accept, or again after a failure. Undefined when it carries none. */
export async function redeemOfficerInviteGrant(shareText: string, redeemer: OfficerGrantRedeemer): Promise<RedeemedOfficerGrant | undefined> {
  const encoded = parseInviteShare(shareText)?.ownerGrant
  if (encoded === undefined) return undefined
  try {
    return { ok: true, ...(await redeemOfficerOwnerGrant(redeemer.node, encoded, redeemer.decode)) }
  } catch (error) {
    return { ok: false, error }
  }
}

/**
 * Answer an officer invitation. The slot is re-resolved from the share at call time (a resend made in
 * between is answered on the live head); the lookup is bounded, the write is not. Accept carries the
 * officer's provisioning with invokedId = its user id; decline carries nothing.
 */
export async function answerOfficerInvite(params: AnswerOfficerInviteParams): Promise<{ ownerGrant?: RedeemedOfficerGrant }> {
  const officer = params.accept ? await requireProvisioning(params.provisioning) : undefined
  const target = await withInviteLookupTimeout(resolveInviteFromShare(params.invitations, params.shareText, 'of'), params.lookupTimeoutMs)
  if (officer) {
    await params.invitations.respondToInvite(target.slotCid, true, target.invitePrivate, undefined, officer.userId, undefined, officer)
    const ownerGrant = params.ownerGrant === undefined ? undefined : await redeemOfficerInviteGrant(params.shareText, params.ownerGrant)
    return ownerGrant === undefined ? {} : { ownerGrant }
  }
  await params.invitations.respondToInvite(target.slotCid, false, target.invitePrivate)
  return {}
}

export interface CancelOfficerInviteParams {
  authorityEngine: Pick<IAuthorityEngine, 'cancelInvite'>
  invitations: Pick<IInvitationEngine, 'getOfficerInvite'>
  slotCid: string
  /** An owner's node, to withdraw the owner grant that went out with the invitation; null skips it. */
  node: OwnerGrantWithdrawNode | null
}

/**
 * Withdraw an officer invitation, then the unused owner grants minted for the same name: the grant is a
 * credential of its own, so withdrawing only the slot would leave it redeemable until it expired.
 * `grantsLeft` counts the ones that could not be withdrawn (this phone is no owner, or is alone);
 * `withdrawOfficerOwnerGrants` tries them again.
 */
export async function cancelOfficerInvite(params: CancelOfficerInviteParams): Promise<{ name?: string; grantsWithdrawn: number; grantsLeft: number }> {
  const name = params.node === null ? undefined : (await params.invitations.getOfficerInvite(params.slotCid).catch(() => undefined))?.invite?.name
  await params.authorityEngine.cancelInvite(params.slotCid)
  if (params.node === null || name === undefined) return { grantsWithdrawn: 0, grantsLeft: 0 }
  const { withdrawn, left } = await withdrawOfficerOwnerGrants(params.node, name)
  return { name, grantsWithdrawn: withdrawn, grantsLeft: left }
}

async function requireProvisioning(read: (() => Promise<OfficerAcceptProvisioning>) | undefined): Promise<OfficerAcceptProvisioning> {
  if (read === undefined) throw coded('officer-accept-provisioning: no provisioning source', 'NO_KEY_PROVISIONED')
  return read()
}

export interface AnswerAuthorityInviteParams {
  invitations: InviteLookupEngine
  shareText: string
  accept: boolean
  lookupTimeoutMs?: number
}

/** Answer an authority invitation: the same bounded re-resolve, then the signed respondToInvite. */
export async function answerAuthorityInvite(params: AnswerAuthorityInviteParams): Promise<void> {
  const target = await withInviteLookupTimeout(resolveInviteFromShare(params.invitations, params.shareText, 'au'), params.lookupTimeoutMs)
  await params.invitations.respondToInvite(target.slotCid, params.accept, target.invitePrivate)
}

export interface DeclineKeyholderInvitationParams {
  invitations: InviteLookupEngine
  shareText: string
  lookupTimeoutMs?: number
}

/**
 * KeyholderInvitationScreen's Decline: re-resolve the seat from the share (bounded lookup), then the SAME
 * signed respondToInvite path as accept (D-09), answering no. No keyholder key is provisioned for a decline.
 */
export async function declineKeyholderInvitation(params: DeclineKeyholderInvitationParams): Promise<void> {
  const { slotCid, invitePrivate } = await withInviteLookupTimeout(resolveInviteFromShare(params.invitations, params.shareText, 'k'), params.lookupTimeoutMs)
  await params.invitations.respondToInvite(slotCid, false, invitePrivate)
}
