/**
 * authority-presence.ts — the authority's presence on the network through its peers
 * (registration.md: "The authority will have a presence as one or more peers on the Election
 * Network, and the list of its peers will be published and amended in AuthorityPeers").
 *
 * An Authority phone kept open (Settings > Keep screen on) can serve its authority: its control
 * node's peer id is listed in AuthorityPeers. This module answers, without throwing:
 *  - this phone's peer id;
 *  - whether each listed peer is this phone, connected now, or not reachable;
 *  - which authorities this device's officer holds a given scope in.
 */
import type { INetworkEngine, IAuthorityConfigEngine } from "@votetorrent/vote-core";
import { getOrCreateDeviceUser } from "./device-user";

type GetEngine = <T>(name: string) => Promise<T>;

function str(value: unknown): string | undefined {
	if (value === undefined || value === null) return undefined;
	try {
		const text = String(value);
		return text.length > 0 ? text : undefined;
	} catch {
		return undefined;
	}
}

/** This phone's peer id (its control node's), or undefined before the node has started. */
export function ownPeerId(node: unknown): string | undefined {
	try {
		return str((node as { peerId?: unknown } | null)?.peerId);
	} catch {
		return undefined;
	}
}

/** Peer ids this phone's control node holds a live connection to. Never throws. */
export function connectedPeerIds(node: unknown): Set<string> {
	const out = new Set<string>();
	try {
		const getControl = (node as { getControlNode?: () => unknown } | null)?.getControlNode;
		const control = typeof getControl === "function" ? getControl.call(node) : null;
		const getConnections = (control as { getConnections?: () => unknown } | null)?.getConnections;
		if (typeof getConnections !== "function") return out;
		const conns = getConnections.call(control);
		if (!Array.isArray(conns)) return out;
		for (const c of conns) {
			const peer = str((c as { remotePeer?: unknown } | null)?.remotePeer);
			if (peer) out.add(peer);
		}
	} catch {
		// no live connections known
	}
	return out;
}

export type PeerPresence = "this-phone" | "reachable" | "unreachable";

/** Where each listed authority peer stands from this phone. */
export function peerPresence(node: unknown, peerIds: readonly string[]): Record<string, PeerPresence> {
	const self = ownPeerId(node);
	const connected = connectedPeerIds(node);
	const out: Record<string, PeerPresence> = {};
	for (const id of peerIds) out[id] = id === self ? "this-phone" : connected.has(id) ? "reachable" : "unreachable";
	return out;
}

/** True when at least one listed peer is this phone or connected now. An empty list is false. */
export function anyPeerPresent(presence: Record<string, PeerPresence>): boolean {
	return Object.values(presence).some((p) => p !== "unreachable");
}

export interface OfficerAuthority {
	id: string;
	name: string;
}

/** The authorities where this device's user is an officer holding `scope`. Never throws. */
export async function officerAuthoritiesWithScope(getEngine: GetEngine, scope: string): Promise<OfficerAuthority[]> {
	try {
		const user = await getOrCreateDeviceUser("Device User");
		const network = await getEngine<INetworkEngine>("network");
		const listed = (await network.getAuthoritiesByName(undefined)).buffer;
		const out: OfficerAuthority[] = [];
		for (const authority of listed) {
			try {
				const admin = await (await network.openAuthority(authority.id)).getAdminDetails();
				const officer = admin.admin.officers.find((o: { userId?: string }) => o.userId === user.id) as
					| { scopes?: string[] }
					| undefined;
				if (officer?.scopes?.includes(scope)) out.push({ id: authority.id, name: authority.name });
			} catch {
				// Unreadable roster: this authority contributes nothing.
			}
		}
		return out;
	} catch {
		return [];
	}
}

/** The authority's listed peer ids. Throws on a read failure (callers show their own error). */
export async function listAuthorityPeerIds(getEngine: GetEngine, authorityId: string): Promise<string[]> {
	const engine = await getEngine<IAuthorityConfigEngine>("authorityConfig");
	return (await engine.getAuthorityPeers(authorityId)).map((p: { peerId: string }) => p.peerId);
}
