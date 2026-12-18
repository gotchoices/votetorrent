import { refusalSummary } from "../refusalSummary";

describe("refusalSummary", () => {
	it("names the refusing CHECK and the Quereus code, never the message", () => {
		const err = new Error("Quereus error (code 19): CHECK constraint failed: UserValid on ballot-abc123secret");
		expect(refusalSummary(err)).toBe("kind=Error check=UserValid quereus=19");
	});

	it("names the engine method and a string code from the engine rethrow", () => {
		const err = Object.assign(new Error("ElectionEngine.submitBallotForConfirmation: signer refused for user u-1"), {
			code: "KEY_INVALIDATED_REASSOCIATE",
		});
		expect(refusalSummary(err)).toBe("kind=Error code=KEY_INVALIDATED_REASSOCIATE at=ElectionEngine.submitBallotForConfirmation");
	});

	it("reads the bare '<name> constraint failed' form", () => {
		expect(refusalSummary(new Error("NOT_NULL constraint failed"))).toBe("kind=Error check=NOT_NULL");
	});

	it("is the error class alone for free text, and the type for a non-Error", () => {
		expect(refusalSummary(new TypeError("SECRET-engine-text-requestId=zzz"))).toBe("kind=TypeError");
		expect(refusalSummary("boom")).toBe("kind=string");
	});

	it("drops a code that is not a plain token", () => {
		expect(refusalSummary(Object.assign(new Error("x"), { code: "has spaces and ids" }))).toBe("kind=Error");
	});
});
