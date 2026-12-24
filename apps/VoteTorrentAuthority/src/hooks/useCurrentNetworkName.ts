/**
 * useCurrentNetworkName — the open network's name for the tab header.
 *
 * Two sources, on every focus (so a network picked in Networks > Select shows on return):
 *  - the recent-networks list (local storage, read at once): its first entry is the open network,
 *    because opening a network moves it to the front;
 *  - the network's own row (`INetworkEngine.getDetails`), which wins when it arrives (a rename).
 * The header used to wait for the second alone. That is a strand read, and on a slow phone it queues
 * behind sync and the other screens' reads: on a Redmi 8 the header said "Select Network" well after
 * the elections list had appeared (2026-12-07).
 *
 * The recent entry is shown only when it names a different network than the one already shown, and
 * only until the network's own row lands in this focus, so a refocus after a rename never flashes the
 * old name.
 */
import { useCallback, useRef, useState } from "react";
import { useFocusEffect } from "@react-navigation/native";
import type { INetworkEngine } from "@votetorrent/vote-core";
import { useApp } from "../providers/AppProvider";

export function useCurrentNetworkName(): string | null {
	const { hasNetwork, getEngine, networksEngine } = useApp();
	const [networkName, setNetworkName] = useState<string | null>(null);
	const shownHashRef = useRef<string | undefined>(undefined);

	useFocusEffect(
		useCallback(() => {
			if (!hasNetwork) {
				shownHashRef.current = undefined;
				setNetworkName(null);
				return;
			}
			let detailsLanded = false;

			void (async () => {
				try {
					const recent = (await networksEngine?.getRecentNetworks())?.[0];
					if (detailsLanded || !recent?.name || recent.hash === shownHashRef.current) return;
					shownHashRef.current = recent.hash;
					setNetworkName(recent.name);
				} catch {
					// the network's own row still answers
				}
			})();

			void (async () => {
				try {
					const engine = await getEngine<INetworkEngine>("network");
					if (!engine) return;
					const details = await engine.getDetails();
					detailsLanded = true;
					setNetworkName(details.network.name);
				} catch (error) {
					console.error("Error fetching network details:", error);
				}
			})();
		}, [hasNetwork, getEngine, networksEngine])
	);

	return networkName;
}
