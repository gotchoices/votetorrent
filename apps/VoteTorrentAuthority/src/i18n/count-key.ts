/**
 * The copy key for a count: `<key>One` when the count is exactly 1, otherwise `<key>`.
 *
 * Both keys exist in every language (`1 file could not be read` / `2 files could not be read`).
 * i18next's own plural suffixes are not used: they depend on `Intl.PluralRules`, which this app
 * has never relied on, and an engine without it would silently show the plural form.
 */
export function countKey(key: string, count: number): string {
	return count === 1 ? `${key}One` : key;
}
