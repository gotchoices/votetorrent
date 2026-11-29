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
import { resolveInviteFromShare, withInviteLookupTimeout } from './invite-share.js'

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
}

/**
 * Mint the one-time officer invite, save it signed under 'rad' (the engine computes the digest), and
 * return the share text the invitee pastes. The field set and order are the screen's: invitePrivate,
 * inviteKey, inviteSignature, expiration, type, name, title.
 */
export async function sendOfficerInvite(params: SendOfficerInviteParams): Promise<{ shareText: string }> {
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
  return { shareText }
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
}

/**
 * Answer an officer invitation. The slot is re-resolved from the share at call time (a resend made in
 * between is answered on the live head); the lookup is bounded, the write is not. Accept carries the
 * officer's provisioning with invokedId = its user id; decline carries nothing.
 */
export async function answerOfficerInvite(params: AnswerOfficerInviteParams): Promise<void> {
  const officer = params.accept ? await requireProvisioning(params.provisioning) : undefined
  const target = await withInviteLookupTimeout(resolveInviteFromShare(params.invitations, params.shareText, 'of'), params.lookupTimeoutMs)
  if (officer) {
    await params.invitations.respondToInvite(target.slotCid, true, target.invitePrivate, undefined, officer.userId, undefined, officer)
  } else {
    await params.invitations.respondToInvite(target.slotCid, false, target.invitePrivate)
  }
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
