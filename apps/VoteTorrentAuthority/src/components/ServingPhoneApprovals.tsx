/**
 * ServingPhoneApprovals — schema version 5: while this phone serves an authority with its own key
 * recorded, it approves voters' automatic device changes itself (doc/design/automatic-device-
 * approvals.md, all recommended choices).
 *
 * Renders nothing. Once at start and then every few minutes while mounted, for each authority this
 * phone serves with its key recorded, it runs the shared serving-phone pass with the phone's peer
 * signer: import the staged device-change requests and answers, then the automatic re-association
 * pass. Everything else stays with officers, and the schema refuses the phone anywhere else.
 * Failures are silent (the next round retries); nothing is logged.
 */
import { useEffect, useRef } from "react";
import { runServingPhonePass } from "@votetorrent/workflows/authority";
import { useApp } from "../providers/AppProvider";
import { useCadreNodeIfAny } from "../providers/cadre-node-context";
import { loadServedAuthorities, ownPeerId } from "../engines/authority-presence";

/** How often a serving phone looks for device changes to approve. */
export const SERVING_PASS_INTERVAL_MS = 3 * 60_000;

export function ServingPhoneApprovals({ intervalMs = SERVING_PASS_INTERVAL_MS }: { intervalMs?: number }) {
	const { getEngine, createPeerStagingTransports } = useApp();
	const node = useCadreNodeIfAny();
	const self = ownPeerId(node);
	const deps = useRef({ getEngine, createPeerStagingTransports });
	deps.current = { getEngine, createPeerStagingTransports };

	useEffect(() => {
		if (!self) return;
		let stopped = false;
		let running = false;
		const round = async () => {
			if (running || stopped) return;
			running = true;
			try {
				const { getEngine: ge, createPeerStagingTransports: transports } = deps.current;
				if (!transports) return;
				// Loaded here, not at import: the vault initialises native secret wrapping.
				// eslint-disable-next-line @typescript-eslint/no-var-requires
				const { resolveAuthorityKeyVault } = require("../engines/key-vault") as typeof import("../engines/key-vault");
				// eslint-disable-next-line @typescript-eslint/no-var-requires
				const keys = require("../engines/peer-signing-key") as typeof import("../engines/peer-signing-key");
				const vault = resolveAuthorityKeyVault();
				const peerKey = await keys.readPeerSigningPublicKey(vault);
				if (peerKey === undefined) return;
				const getEngineAny = ge as <T>(name: string) => Promise<T>;
				for (const authority of await loadServedAuthorities(getEngineAny, self, peerKey)) {
					if (stopped) return;
					if (!authority.serving || !authority.approvesDeviceChanges) continue;
					try {
						const peerSign = await keys.createPhonePeerSigner(vault, authority.id, self);
						await runServingPhonePass(authority.id, {
							getEngine: getEngineAny,
							createTransports: transports,
							resolveVault: () => vault,
							peerSign,
						});
					} catch {
						// This authority's round failed (no peer strand, or refused): the next round retries.
					}
				}
			} catch {
				// No vault or no network yet: the next round retries.
			} finally {
				running = false;
			}
		};
		void round();
		const timer = setInterval(() => void round(), intervalMs);
		return () => {
			stopped = true;
			clearInterval(timer);
		};
	}, [self, intervalMs]);

	return null;
}
