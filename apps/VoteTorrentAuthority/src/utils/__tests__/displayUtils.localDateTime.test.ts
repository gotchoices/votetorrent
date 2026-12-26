import { formatLocalDateTime, formatLocalDateTimeSeconds } from "../displayUtils";

describe("formatLocalDateTime", () => {
	it("formats the phone's local date and 24-hour time", () => {
		const d = new Date(2026, 11, 25, 19, 7, 30);
		expect(formatLocalDateTime(d.getTime())).toBe("2026-12-25 19:07");
		expect(formatLocalDateTime(new Date(2026, 0, 5, 3, 4).getTime())).toBe("2026-01-05 03:04");
	});

	it("returns N/A for a missing or unrepresentable value", () => {
		expect(formatLocalDateTime(undefined)).toBe("N/A");
		expect(formatLocalDateTime(null)).toBe("N/A");
		expect(formatLocalDateTime(Number.NaN)).toBe("N/A");
	});
});

describe("formatLocalDateTimeSeconds", () => {
	it("formats an ISO string or epoch ms as local date and time to the second", () => {
		const d = new Date(2026, 11, 26, 20, 39, 57);
		expect(formatLocalDateTimeSeconds(d.toISOString())).toBe("2026-12-26 20:39:57");
		expect(formatLocalDateTimeSeconds(d.getTime())).toBe("2026-12-26 20:39:57");
	});

	it("returns text that is not a date unchanged", () => {
		expect(formatLocalDateTimeSeconds("not a date")).toBe("not a date");
	});
});
