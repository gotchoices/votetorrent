/**
 * network-reach-context.ts — the debounced "can this phone reach the network" state on its own,
 * without the provider's imports, so the banner renders anywhere (NetworkHeader stays renderable
 * with no provider: it reads 'online' and shows nothing). NetworkReachProvider fills it.
 */
import {createContext, useContext} from 'react';
import type {NetworkReach} from '../engines/network-reach';

export const NetworkReachContext = createContext<NetworkReach>('online');

/** 'offline', 'no-peers' or 'online' (also outside a provider). See engines/network-reach.ts. */
export function useNetworkReach(): NetworkReach {
	return useContext(NetworkReachContext);
}
