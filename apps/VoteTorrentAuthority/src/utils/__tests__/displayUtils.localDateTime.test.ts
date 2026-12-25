import { formatLocalDateTime } from "../displayUtils";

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
