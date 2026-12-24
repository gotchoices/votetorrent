/**
 * authority-presence.ts — Authority binding. The presence logic moved to
 * `packages/workflows/src/authority/authority-presence.ts` (so the app and `vt` read an authority's
 * presence and serve it the same way); this path keeps the screens' imports and supplies the app's
 * engines and device user.
 */
import type { INetworkEngine, IAuthorityConfigEngine } from "@votetorrent/vote-core";
import {
	anyPeerPresent,
	connectedPeerIds,
	listAuthorityPeerIds as listShared,
	loadServedAuthorities as loadServedShared,
	officerAuthoritiesWithScope as officerAuthoritiesShared,
	ownPeerId,
	peerPresence,
	type OfficerAuthority,
	type PeerPresence,
	type ServedAuthority,
} from "@votetorrent/workflows/authority";
import { getOrCreateDeviceUser } from "./device-user";

type GetEngine = <T>(name: string) => Promise<T>;

export { anyPeerPresent, connectedPeerIds, ownPeerId, peerPresence };
export type { OfficerAuthority, PeerPresence, ServedAuthority };

/** The authorities where this device's user is an officer holding `scope`. Never throws. */
export async function officerAuthoritiesWithScope(getEngine: GetEngine, scope: string): Promise<OfficerAuthority[]> {
	try {
		const user = await getOrCreateDeviceUser("Device User");
		const network = await getEngine<INetworkEngine>("network");
		return await officerAuthoritiesShared(network, user.id, scope);
	} catch {
		return [];
	}
}

/** The authority's listed peer ids. Throws on a read failure (callers show their own error). */
export async function listAuthorityPeerIds(getEngine: GetEngine, authorityId: string): Promise<string[]> {
	return listShared(await getEngine<IAuthorityConfigEngine>("authorityConfig"), authorityId);
}

/** Settings > Serve: each 'cap' authority of this device's officer and whether this phone serves it. Never throws. */
export async function loadServedAuthorities(getEngine: GetEngine, self: string | undefined, peerKey?: string): Promise<ServedAuthority[]> {
	try {
		const user = await getOrCreateDeviceUser("Device User");
		const network = await getEngine<INetworkEngine>("network");
		const config = await getEngine<IAuthorityConfigEngine>("authorityConfig");
		return await loadServedShared({ network, config, userId: user.id, self, peerKey });
	} catch {
		return [];
	}
}
