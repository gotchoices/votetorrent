/**
 * ServeAuthorityHold — while this phone serves an authority (its peer id is in the authority's
 * AuthorityPeer list), keep the app running in the background, so voters can still reach the
 * authority through it after the officer locks the phone.
 *
 * App-level (mounted once under AppProvider in App.tsx), not in Settings: leaving the Settings screen
 * must not end the hold. It re-reads on every AuthorityPeer or Officer change on the open network,
 * which includes this phone's own Serve switch. Renders nothing; a failed read holds nothing.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useApp } from "../providers/AppProvider";
import { useCadreNodeIfAny } from "../providers/cadre-node-context";
import type { IAuthorityConfigEngine, INetworkEngine } from "@votetorrent/vote-core";
import { loadServedAuthorities, ownPeerId } from "@votetorrent/workflows/authority";
import { getDeviceUser } from "../engines/device-user";
import { strandChanges } from "../engines/strand-changes";
import { useBackgroundHold } from "../engines/background-sync";

const SERVE_TABLES = ["App.AuthorityPeer", "App.Officer"];

export function ServeAuthorityHold() {
	const { getEngine: currentGetEngine } = useApp();
	// Read through a ref: a provider may hand out a new getEngine on every render.
	const getEngineRef = useRef(currentGetEngine);
	getEngineRef.current = currentGetEngine;
	const getEngine = useCallback(<T,>(name: string) => getEngineRef.current<T>(name), []);
	const self = ownPeerId(useCadreNodeIfAny());
	const [serving, setServing] = useState(false);

	useEffect(() => {
		if (!self) {
			setServing(false);
			return;
		}
		let live = true;
		const load = async () => {
			try {
				// Read-only: never creates a device user (a fresh install has none until onboarding).
				const user = await getDeviceUser();
				if (!user) {
					if (live) setServing(false);
					return;
				}
				const network = await getEngine<INetworkEngine>("network");
				const config = await getEngine<IAuthorityConfigEngine>("authorityConfig");
				const rows = await loadServedAuthorities({ network, config, userId: user.id, self });
				if (live) setServing(rows.some((a) => a.serving));
			} catch {
				// No network open yet, or a read failed: hold nothing until the next change.
			}
		};
		void load();
		const unsubscribe = strandChanges.subscribe(SERVE_TABLES, () => void load(), { label: "serve-authority-hold" });
		return () => {
			live = false;
			unsubscribe();
		};
	}, [self, getEngine]);

	useBackgroundHold(serving, "serve-authority");
	return null;
}
