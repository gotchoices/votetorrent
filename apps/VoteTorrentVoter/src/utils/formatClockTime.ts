/**
 * The clock time of an instant in the reader's language and time zone ("7:07 PM", "19:07").
 * Election stages can be minutes apart on the same day, so a date alone does not tell them apart.
 * Returns '' for a missing or unrepresentable instant, or when Intl cannot format it: the caller
 * then shows the date only.
 */
const MAX_TIME_VALUE_MS = 8.64e15;

export function formatClockTime(instantMs: number | null | undefined, language: string, timeZone?: string): string {
	if (typeof instantMs !== 'number' || !Number.isFinite(instantMs) || Math.abs(instantMs) > MAX_TIME_VALUE_MS) return '';
	try {
		return new Intl.DateTimeFormat(language, {hour: 'numeric', minute: '2-digit', ...(timeZone ? {timeZone} : {})}).format(new Date(instantMs));
	} catch {
		return '';
	}
}
