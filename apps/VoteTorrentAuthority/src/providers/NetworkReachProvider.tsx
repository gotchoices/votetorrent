/**
 * NetworkReachProvider — one app-wide, debounced "can this phone reach the network" state
 * (run 2026-12-08, findings 21-25). Reads the CadreNode's own libp2p connections through
 * engines/network-reach.ts; the banner (components/OfflineBanner) and the SyncChip read it through
 * network-reach-context.ts.
 *
 * Mounted once in App.tsx, between CadreNodeProvider and AppProvider, so the delay's clock starts at
 * launch, the boot screens AppProvider draws before the navigator can show it (BootOfflineBanner),
 * and every screen shows the same state. Reads the node with `useCadreNodeIfAny`, so a tree with no
 * node provider (a test) simply stays 'online'.
 */
import React, { useEffect, useRef, useState } from "react";
import type { PropsWithChildren } from "react";
import { AppState } from "react-native";
import bootstrapConfigDoc from "../../bootstrap.config.json";
import { readBootstrapConfig } from "../config/bootstrap-config";
import {
	ReachDebouncer,
	readNetworkReach,
	relayPeerIdsOf,
	watchNetworkReach,
	type NetworkReach,
	type ReachNode,
} from "../engines/network-reach";
import { useCadreNodeIfAny } from "./cadre-node-context";
import type { AuthorityCadreNode } from "./CadreNodeProvider";
import { NetworkReachContext } from "./network-reach-context";

// The context types the node loosely, so check here that the real one has the surface
// network-reach.ts reads: a cadre-core rename fails the typecheck instead of the banner going quiet.
type AssertReachNode<T extends ReachNode> = T;
export type AuthorityNodeIsReachNode = AssertReachNode<AuthorityCadreNode>;

/** The relays this build dials (the same list CadreNodeProvider gives the node). */
const RELAY_PEER_IDS = relayPeerIdsOf(readBootstrapConfig(bootstrapConfigDoc).addrs);

export function NetworkReachProvider({ children }: PropsWithChildren) {
	const node = useCadreNodeIfAny() as ReachNode | null;
	const [reach, setReach] = useState<NetworkReach>("online");
	// One per mount: its clocks start now, at launch.
	const debouncerRef = useRef<ReachDebouncer | null>(null);
	if (!debouncerRef.current) debouncerRef.current = new ReachDebouncer(setReach);

	useEffect(() => {
		const debouncer = debouncerRef.current!;
		if (!node) {
			debouncer.setSource(() => "starting");
			debouncer.update();
			return;
		}
		const watch = watchNetworkReach(node, () => debouncer.update());
		debouncer.setSource(() => {
			watch.refresh();
			return readNetworkReach(node, RELAY_PEER_IDS);
		});
		debouncer.update();
		return () => {
			watch.stop();
			debouncer.stop();
			debouncer.setSource(() => "starting");
		};
	}, [node]);

	useEffect(() => {
		const debouncer = debouncerRef.current!;
		// 'inactive' is not the background: iOS reports it while Face ID or a system sheet is up.
		const subscription = AppState.addEventListener("change", (state) => {
			if (state === "background") debouncer.pause();
			else if (state === "active") debouncer.resume();
		});
		return () => {
			subscription?.remove();
			debouncer.stop();
		};
	}, []);

	return <NetworkReachContext.Provider value={reach}>{children}</NetworkReachContext.Provider>;
}
