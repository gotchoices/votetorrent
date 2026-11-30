/**
 * device-request-tasks.ts — Authority binding. The loader moved to
 * `packages/workflows/src/authority/device-request-tasks.ts` (so TasksScreen, useTaskCount and
 * `vt officer tasks` list the same population); this path keeps the screens' imports and supplies the
 * app's peer review session (continuity-review.ts: the native-wrapped vault) and the device user's
 * 'vrg' authorities.
 */
import {
	loadDeviceRequestTasks as loadShared,
	type DeviceRequestTask,
} from "@votetorrent/workflows/authority";
import { officerAuthoritiesWithScope } from "../../engines/authority-presence";
import { openPeerReviewSession, type PeerReviewDeps } from "../registration/continuity-review";

export type { DeviceRequestTask };

export type DeviceRequestTaskDeps = {
	getEngine: PeerReviewDeps["getEngine"];
	/** Absent when the app has no peer network: then there is nothing to list. */
	createPeerStagingTransports?: PeerReviewDeps["createPeerStagingTransports"];
};

export async function loadDeviceRequestTasks(deps: DeviceRequestTaskDeps): Promise<DeviceRequestTask[]> {
	const { getEngine, createPeerStagingTransports } = deps;
	return loadShared({
		getEngine,
		openReviewSession: createPeerStagingTransports
			? ({ authorityId, sign }) => openPeerReviewSession({ getEngine, createPeerStagingTransports, authorityId, sign })
			: undefined,
		vrgAuthorities: () => officerAuthoritiesWithScope(getEngine, "vrg"),
	});
}
