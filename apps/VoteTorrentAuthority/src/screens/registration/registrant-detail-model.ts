/**
 * registrant-detail-model.ts — the pure, renderer-free derivation module
 * behind `RegistrantDetailScreen` (D-10/D-12/D-13). Every decision that does
 * NOT require a render, an engine, a theme, or i18n resolution lives here:
 * the D-10 lifecycle action table and its no-op suppression, and the flat
 * display-row projections for the private and public tiers.
 *
 * This module is deliberately React-free, theme-free, engine-free and
 * i18n-free. Its only import is `import type` — no runtime value ever
 * crosses in from `@votetorrent/vote-core`, and nothing here resolves a
 * translation key; every `*Key` field below is an i18n key NAME the owning
 * screen resolves with `t()`.
 */
//
// The bodies live in @votetorrent/workflows/authority (registrant-model.ts), verbatim, so the vt CLI's
// registrant verbs offer exactly these lifecycle transitions.
export {
	type LifecycleActionId,
	type LifecycleActionMeta,
	LIFECYCLE_ACTIONS,
	isNoOpTransition,
	availableLifecycleActions,
	type DetailFieldRow,
	flattenPrivateDetails,
	toPublicTierRows,
	type PrivateTierReadState,
	privateTierReadState,
	PRIVATE_TIER_READ_STATE_COPY,
	type SelectiveTierReadState,
	selectiveTierReadState,
	SELECTIVE_TIER_READ_STATE_COPY,
} from "@votetorrent/workflows/authority";
