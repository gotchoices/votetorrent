/**
 * candidate-details.ts — what tells two identity-matched registrants apart on the device-change review
 * (finding 12, run 2026-12-08: two identical "Emu Voter" candidates, one of them a duplicate registration whose
 * device request the one-device rule refused, and nothing on screen to separate them).
 *
 * The engine (vote-engine reassociation/driver.ts describeCandidates) adds to each candidate its approved
 * registration's dates, its current device keys and its newest own device request. They are optional on
 * vote-core's ReassociationCandidate, so they are read structurally here: an engine that predates them simply
 * shows no details. Pure; never throws.
 *
 * Why rejected registrants are not filtered out: the engine only ever offers APPROVED registrations of ACTIVE
 * registrants (evidence.ts listApprovedRegistrations), so a rejected registration never reaches this list. The
 * duplicate in the run was an approved registrant whose DEVICE request was rejected; it is still a valid
 * registrant the officer may need to pick, so it is kept, marked, and listed last.
 */
import type { ReassociationReview } from "@votetorrent/vote-core";

export type CandidateDetails = {
	registeredAt?: string;
	approvedAt?: string;
	deviceKeys?: readonly string[];
	latestDeviceRequest?: { status: string; submittedAt: string; decidedAt?: string };
};

export type DescribedCandidate = ReassociationReview["candidates"][number] & CandidateDetails;

export type CandidateDeviceState =
	/** the registrant holds a device now */
	| { kind: "has-device"; deviceKeys: readonly string[] }
	/** no device, and its newest own device request was rejected */
	| { kind: "rejected"; at?: string }
	/** no device, and its newest own device request is still open (pending or challenge issued) */
	| { kind: "pending"; since: string }
	/** no device and no device request */
	| { kind: "no-device" }
	/** the engine did not say */
	| { kind: "unknown" };

export function candidateDeviceState(candidate: DescribedCandidate): CandidateDeviceState {
	const keys = candidate.deviceKeys;
	if (keys !== undefined && keys.length > 0) return { kind: "has-device", deviceKeys: keys };
	const latest = candidate.latestDeviceRequest;
	if (latest?.status === "r") return { kind: "rejected", at: latest.decidedAt ?? latest.submittedAt };
	if (latest?.status === "p" || latest?.status === "c") return { kind: "pending", since: latest.submittedAt };
	if (keys !== undefined) return { kind: "no-device" };
	return { kind: "unknown" };
}

const RANK: Record<CandidateDeviceState["kind"], number> = {
	"has-device": 0,
	pending: 1,
	"no-device": 1,
	unknown: 1,
	rejected: 2,
};

/** The candidate holding a device first, rejected ones last; otherwise the engine's ranking (stable). */
export function orderCandidates(candidates: readonly DescribedCandidate[]): DescribedCandidate[] {
	return candidates
		.map((candidate, index) => ({ candidate, index, rank: RANK[candidateDeviceState(candidate).kind] }))
		.sort((a, b) => a.rank - b.rank || a.index - b.index)
		.map((entry) => entry.candidate);
}

/** An ISO time as local date-time text, or undefined when it does not parse. */
export function formatCandidateTime(iso: string | undefined): string | undefined {
	if (iso === undefined) return undefined;
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? new Date(ms).toLocaleString() : undefined;
}
