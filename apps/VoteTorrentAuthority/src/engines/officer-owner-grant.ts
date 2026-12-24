/**
 * officer-owner-grant.ts — binding for officer cohorts: an officer invitation can carry a cadre owner grant,
 * so the officer's phone can make voter join codes. The flow (mint into the share, redeem after the accept,
 * withdraw with the invitation) is `@votetorrent/workflows/authority` invite-send.ts, the code the vt CLI
 * runs; this file only supplies this phone's node and cadre-core's decoder.
 */
import {
	voterInviteCapability,
	type OfficerGrantRedeemer,
	type OwnerGrantWithdrawNode,
	type SendOfficerInviteParams,
	type VoterInviteNode,
} from '@votetorrent/workflows/authority';
import { lazyCadreCore } from './lazy-cadre-invitation-codec';

/** This phone's node when it can put owner access in an invitation (an owner, or a cadre with none yet), else undefined. */
export async function ownerGrantSender(node: unknown): Promise<SendOfficerInviteParams['ownerGrantNode']> {
	const capability = await voterInviteCapability(node as VoterInviteNode | null);
	return capability === 'ready' || capability === 'needs-owner-setup' ? (node as SendOfficerInviteParams['ownerGrantNode']) : undefined;
}

/** Redeems the owner access in an accepted invitation on this phone's node; undefined before the node is up. */
export function ownerGrantRedeemer(node: unknown): OfficerGrantRedeemer | undefined {
	if (!node) return undefined;
	return { node: node as OfficerGrantRedeemer['node'], decode: (encoded) => lazyCadreCore().decodeOwnerGrant(encoded) };
}

/** The node that withdraws unused owner access with its invitation; null before the node is up. */
export function ownerGrantWithdrawer(node: unknown): OwnerGrantWithdrawNode | null {
	return (node as OwnerGrantWithdrawNode | null) ?? null;
}
