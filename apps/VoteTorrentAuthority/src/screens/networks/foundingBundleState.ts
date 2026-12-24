/**
 * foundingBundleState.ts — import/export state unions and the exhaustive 62-16 result mapper
 * (D-35, D-36).
 *
 * `FoundingImportState` names the seven distinct bodies 62-UI-SPEC.md's Surface 2 import screen
 * renders (idle, picking, validating, invalidSignature, alreadyJoined, success, genericError).
 * `FoundingExportState` names the export card's six states (idle — "not mounted", owned by the
 * screen, not this card). `mapFoundingImportResult` is the ONE place 62-16's
 * `FoundingBundleImportResult` (see `62-16-SUMMARY.md`'s "Interfaces for downstream plans" /
 * `FOUNDING_FAILURE_CATEGORY`) is translated into a UI outcome:
 *   - `ok: true, outcome: 'replayed' | 'already-present'` -> `success` (carries `networkRef`)
 *   - `ok: false, category: 'already-joined'` -> `alreadyJoined` (carries `networkRef`)
 *   - `ok: false, category: 'invalid-bundle'` -> `invalidSignature`
 *   - `ok: false, category: 'error'` -> `genericError`
 * Every switch below ends in `assertNever`, so a future engine category addition fails
 * TYPECHECK here instead of silently falling through to an unhandled UI state.
 */

// The bodies live in @votetorrent/workflows/authority (founding-bundle.ts), verbatim, so the vt CLI's
// import-founding-bundle maps the engine result exactly as this screen does.
export {
	isCompleteFingerprintInput,
	mapFoundingImportResult,
	type FoundingExportState,
	type FoundingImportOutcome,
	type FoundingImportState,
} from '@votetorrent/workflows/authority'
