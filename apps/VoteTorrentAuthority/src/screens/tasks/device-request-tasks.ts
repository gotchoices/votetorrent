/**
 * device-request-tasks.ts — device-change requests waiting on this officer, as Tasks-tab entries.
 *
 * administration.md: approvals are administrators' signatures, and the Tasks tab is where an officer
 * finds what waits on them. A device-change (re-association) request becomes a signature task only
 * when more than one officer must co-sign; at a threshold of 1 it is reachable only from the
 * Registration Inbox. This lists the pending ones for every authority where this device's user is
 * an officer holding 'vrg' (the scope a device decision needs), read the same way the inbox's
 * ReassociationQueueSection reads them: a read-only peer review session per authority.
 *
 * Never throws: an authority whose roster, peer session or queue cannot be read contributes
 * nothing (the inbox still shows its queue and its error). Never logs: a registrant name is display
 * data with one destination, the card title.
 */
import type { IReassociationEngine } from "@votetorrent/vote-core";
import { officerAuthoritiesWithScope } from "../../engines/authority-presence";
import {
	openPeerReviewSession,
	readOnlyReviewSign,
	reassociationRegistrantLabel,
	type PeerReviewDeps,
	type PeerReviewSession,
} from "../registration/continuity-review";

export interface DeviceRequestTask {
	type: "device-request";
	requestId: string;
	authorityId: string;
	authorityName: string;
	/** The registrant the device would be associated with, as the inbox labels it. */
	registrantLabel: string;
}

export type DeviceRequestTaskDeps = {
	getEngine: PeerReviewDeps["getEngine"];
	/** Absent when the app has no peer network: then there is nothing to list. */
	createPeerStagingTransports?: PeerReviewDeps["createPeerStagingTransports"];
};

export async function loadDeviceRequestTasks(deps: DeviceRequestTaskDeps): Promise<DeviceRequestTask[]> {
	if (!deps.createPeerStagingTransports) return [];
	const out: DeviceRequestTask[] = [];
	for (const authority of await officerAuthoritiesWithScope(deps.getEngine, "vrg")) {
		let session: PeerReviewSession | undefined;
		try {
			session = await openPeerReviewSession({
				getEngine: deps.getEngine,
				createPeerStagingTransports: deps.createPeerStagingTransports,
				authorityId: authority.id,
				sign: readOnlyReviewSign,
			});
			const engine = await deps.getEngine<IReassociationEngine>("association");
			const reviews = await engine.listPendingReassociations(authority.id, session.association, session.opener);
			for (const review of reviews) {
				out.push({
					type: "device-request",
					requestId: review.requestId,
					authorityId: authority.id,
					authorityName: authority.name,
					registrantLabel: reassociationRegistrantLabel(review),
				});
			}
		} catch {
			// No peer network, or the queue could not be read: nothing from this authority.
		} finally {
			if (session) await session.close().catch(() => undefined);
		}
	}
	return out;
}
