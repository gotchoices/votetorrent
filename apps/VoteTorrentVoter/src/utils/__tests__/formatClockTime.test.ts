import {formatClockTime} from '../formatClockTime';

describe('formatClockTime', () => {
	const instant = Date.UTC(2026, 11, 25, 13, 22, 0); // 19:07 in Kathmandu (UTC+05:45)

	it('formats the clock time in the given time zone', () => {
		expect(formatClockTime(instant, 'en', 'UTC')).toMatch(/1:22/);
		expect(formatClockTime(instant, 'en', 'Asia/Kathmandu')).toMatch(/7:07/);
	});

	it('returns an empty string for a missing or unrepresentable instant', () => {
		expect(formatClockTime(null, 'en', 'UTC')).toBe('');
		expect(formatClockTime(undefined, 'en', 'UTC')).toBe('');
		expect(formatClockTime(Number.NaN, 'en', 'UTC')).toBe('');
		expect(formatClockTime(9e15, 'en', 'UTC')).toBe('');
	});

	it('returns an empty string when the time zone is not valid', () => {
		expect(formatClockTime(instant, 'en', 'Not/AZone')).toBe('');
	});
});
