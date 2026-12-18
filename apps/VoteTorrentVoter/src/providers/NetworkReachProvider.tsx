/**
 * NetworkReachProvider — one app-wide, debounced "can this phone reach the network" state
 * (run 2026-12-08, findings 21-25). Reads the CadreNode's own libp2p connections through
 * engines/network-reach.ts; the banner (components/OfflineBanner, under NetworkHeader) reads it
 * through network-reach-context.ts. Mirrors the Authority's provider.
 *
 * Mounted once, inside CadreNodeProvider (navigation/index.tsx), so the delay's clock starts at
 * launch and every screen shows the same state. Outside a node provider it stays 'online'.
 */
import React, {useEffect, useRef, useState} from 'react';
import type {PropsWithChildren} from 'react';
import {AppState} from 'react-native';
import type {CadreNode} from '@serfab/cadre-core';
import bootstrapConfigDoc from '../../bootstrap.config.json';
import {readBootstrapConfig} from '../config/bootstrap-config';
import {
	ReachDebouncer,
	readNetworkReach,
	relayPeerIdsOf,
	watchNetworkReach,
	type NetworkReach,
	type ReachNode,
} from '../engines/network-reach';
import {useCadreNode} from './CadreNodeProvider';
import {NetworkReachContext} from './network-reach-context';

// The real node has the surface network-reach.ts reads: a cadre-core rename fails the typecheck
// here instead of the banner going quiet.
type AssertReachNode<T extends ReachNode> = T;
export type VoterNodeIsReachNode = AssertReachNode<InstanceType<typeof CadreNode>>;

/** The relays this build dials (CadreNodeProvider's CONTROL_RELAY_ADDRS come from the same list). */
const RELAY_PEER_IDS = relayPeerIdsOf(readBootstrapConfig(bootstrapConfigDoc).addrs);

/** The live node, or null before it started (and outside a provider, where useCadreNode throws). */
function useNodeIfAny(): ReachNode | null {
	try {
		return (useCadreNode().node as ReachNode | null | undefined) ?? null;
	} catch {
		return null;
	}
}

export function NetworkReachProvider({children}: PropsWithChildren) {
	const node = useNodeIfAny();
	const [reach, setReach] = useState<NetworkReach>('online');
	// One per mount: its clocks start now, at launch.
	const debouncerRef = useRef<ReachDebouncer | null>(null);
	if (!debouncerRef.current) debouncerRef.current = new ReachDebouncer(setReach);

	useEffect(() => {
		const debouncer = debouncerRef.current!;
		if (!node) {
			debouncer.setSource(() => 'starting');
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
			debouncer.setSource(() => 'starting');
		};
	}, [node]);

	useEffect(() => {
		const debouncer = debouncerRef.current!;
		// 'inactive' is not the background: iOS reports it while Face ID or a system sheet is up.
		const subscription = AppState.addEventListener('change', state => {
			if (state === 'background') debouncer.pause();
			else if (state === 'active') debouncer.resume();
		});
		return () => {
			subscription?.remove();
			debouncer.stop();
		};
	}, []);

	return <NetworkReachContext.Provider value={reach}>{children}</NetworkReachContext.Provider>;
}
