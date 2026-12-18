/**
 * election-error-messages.networkCause.test.ts — a failed election save names its cause (finding 8, run
 * 2026-12-08; finding 2, run 2026-12-07). Validation keeps its date copy; a network or quorum failure says the
 * member phones could not be reached; anything else is a generic "couldn't save", never "review the dates".
 */
import { isElectionNetworkFailure, mapElectionError } from "../election-error-messages";

const t = (key: string) => key;
const named = (name: string, message: string) => Object.assign(new Error(message), { name });
const SHORTFALL = "Failed to get super-majority: 1/2 approvals (needed 2, 0 rejections)";

describe("mapElectionError: network and quorum failures", () => {
	it.each([
		["the 12-07 offline keyholder (PromiseShortfallError)", named("PromiseShortfallError", SHORTFALL)],
		["the shortfall text without its class", new Error(SHORTFALL)],
		["a dial timeout", named("DialTimeoutError", "dial timed out")],
		["a response timeout", named("ResponseTimeoutError", "no response")],
		["no coordinator", named("FindCoordinatorError", "all candidates excluded")],
		["a missing block", new Error("Missing block (abc123)")],
		["an unreachable cohort", named("BlockUnavailableError", "Block abc is unavailable (cohort-unreachable)")],
		["a generic timeout", new Error("operation timed out")],
		["a coordinator's shortfall answer", { success: false, reason: "x", shortfall: { approvals: 1, peerCount: 2 } }],
	])("%s -> member phones unreachable", (_label, err) => {
		expect(isElectionNetworkFailure(err)).toBe(true);
		expect(mapElectionError(err, t)).toBe("errElectionNetworkUnreachable");
	});

	it("finds the network cause under a wrapping error (cause chain)", () => {
		const wrapped = Object.assign(new Error("QuereusError: commit failed"), { name: "QuereusError", cause: named("PromiseShortfallError", SHORTFALL) });
		expect(mapElectionError(wrapped, t)).toBe("errElectionNetworkUnreachable");
	});

	it("is not fooled by timeline wording: a timeline refusal is still a timeline refusal", () => {
		expect(isElectionNetworkFailure(new Error("tallyingStarts"))).toBe(false);
		expect(mapElectionError(new Error("tallyingStarts"), t)).toBe("errTimelineOrder");
	});
});

describe("mapElectionError: validation keeps its date copy", () => {
	it("builder and timeline refusals are unchanged", () => {
		const builder = { name: "BuilderValidationError", errors: [{ path: "election.date", code: "INVALID", message: "m" }] };
		expect(mapElectionError(builder, t)).toBe("errElectionDateInvalid");
		const timeline = { code: "timeline-invalid", conflicts: [{ code: "OUT_OF_ORDER", event: "votingStarts" }] };
		expect(mapElectionError(timeline, t)).toBe("errTimelineOrder");
	});

	it.each(["DateValid", "RevisionDeadlineValid", "BeforeRevisionDeadline", "RevisionTimestampValid"])(
		"a %s CHECK refusal says to review the dates",
		(name) => {
			expect(mapElectionError(named("ConstraintError", `CHECK constraint failed: ${name}`), t)).toBe("errElectionDatesRefused");
		},
	);

	it("before signing, a validation refusal still wins over the network reading", () => {
		const builder = { name: "BuilderValidationError", errors: [{ path: "election.revisionDeadline", code: "INVALID", message: "m" }] };
		expect(mapElectionError(builder, t, { beforeSigning: true })).toBe("errRevisionDeadlineInvalid");
		expect(mapElectionError(named("ConstraintError", "CHECK constraint failed: SignerKeyValid"), t, { beforeSigning: true })).toBe(
			"errElectionSignerNotOfficer",
		);
	});
});

describe("mapElectionError: unknown causes", () => {
	it("an unknown error is a generic 'couldn't save' (the copy no longer says 'review the dates')", () => {
		expect(mapElectionError(new Error("disk corrupt"), t)).toBe("errCouldNotSaveElection");
	});

	it("an unknown error after the signer was ready and before anything was signed is the network's", () => {
		expect(mapElectionError(new Error("Transaction aborted"), t, { beforeSigning: true })).toBe("errElectionNetworkUnreachable");
	});
});
