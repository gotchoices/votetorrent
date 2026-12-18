/**
 * candidate-details.test.ts — what tells two same-named device-change candidates apart (finding 12, run
 * 2026-12-08), and their order: the one holding a device first, a rejected device request last.
 */
import { candidateDeviceState, formatCandidateTime, orderCandidates, type DescribedCandidate } from "../candidate-details";

const c = (registrantId: string, extra: Partial<DescribedCandidate> = {}): DescribedCandidate => ({
	registrantId,
	matchedFieldNames: ["lastName"],
	displayName: "Emu Voter",
	...extra,
});

describe("candidateDeviceState", () => {
	it("a current device wins over any request history", () => {
		expect(candidateDeviceState(c("r", { deviceKeys: ["02ab"], latestDeviceRequest: { status: "r", submittedAt: "x" } }))).toEqual({
			kind: "has-device",
			deviceKeys: ["02ab"],
		});
	});

	it("no device: a rejected request (with its decision time), an open one, or none", () => {
		expect(
			candidateDeviceState(c("r", { deviceKeys: [], latestDeviceRequest: { status: "r", submittedAt: "s", decidedAt: "d" } })),
		).toEqual({ kind: "rejected", at: "d" });
		expect(candidateDeviceState(c("r", { latestDeviceRequest: { status: "r", submittedAt: "s" } }))).toEqual({ kind: "rejected", at: "s" });
		expect(candidateDeviceState(c("r", { deviceKeys: [], latestDeviceRequest: { status: "p", submittedAt: "s" } }))).toEqual({
			kind: "pending",
			since: "s",
		});
		expect(candidateDeviceState(c("r", { deviceKeys: [], latestDeviceRequest: { status: "c", submittedAt: "s" } }))).toEqual({
			kind: "pending",
			since: "s",
		});
		expect(candidateDeviceState(c("r", { deviceKeys: [] }))).toEqual({ kind: "no-device" });
	});

	it("an engine that predates the details says nothing", () => {
		expect(candidateDeviceState(c("r"))).toEqual({ kind: "unknown" });
	});
});

describe("orderCandidates", () => {
	it("device holder first, rejected last, engine order otherwise (stable)", () => {
		const list = [
			c("dup", { deviceKeys: [], latestDeviceRequest: { status: "r", submittedAt: "s" } }),
			c("plain"),
			c("orig", { deviceKeys: ["02ab"] }),
			c("plain2", { deviceKeys: [] }),
		];
		expect(orderCandidates(list).map((x) => x.registrantId)).toEqual(["orig", "plain", "plain2", "dup"]);
		// the input is not mutated
		expect(list.map((x) => x.registrantId)).toEqual(["dup", "plain", "orig", "plain2"]);
	});
});

describe("formatCandidateTime", () => {
	it("formats a parseable ISO time and refuses anything else", () => {
		expect(formatCandidateTime("2026-12-08T08:12:00.000Z")).toBe(new Date("2026-12-08T08:12:00.000Z").toLocaleString());
		expect(formatCandidateTime("nonsense")).toBeUndefined();
		expect(formatCandidateTime(undefined)).toBeUndefined();
	});
});
