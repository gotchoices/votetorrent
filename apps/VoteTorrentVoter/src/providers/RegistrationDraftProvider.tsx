import React, { createContext, useContext, useState, useCallback } from 'react';
import type { PropsWithChildren } from 'react';

/**
 * RegistrationDraftProvider — the APP-SCOPED (Phase 59, D-22), in-memory multi-step draft
 * Context for the registration form (REG-03). Mirrors the Authority app's
 * `BallotDraftProvider` structurally (createContext + useContext + hook-with-throw + Provider)
 * but holds a FLAT `RegistrationDraft` object with a single generic `updateField(field, value)`
 * setter, instead of BallotDraftProvider's per-entity add/update/remove set — the registration
 * draft is flat, not a nested array (see 41-RESEARCH.md Pattern 2).
 *
 * D-22 correction: an earlier decision draft claimed this provider was `AsyncStorage`-backed —
 * false. It is, and always was, pure in-memory `useState`/`useCallback` with ZERO persistence
 * (see below) — which is exactly why lifting it above `Tab.Navigator` (mounted once via
 * `AppStateProviders` in `navigation/index.tsx`, not per-stack) was necessary: with no
 * persistence layer, two mounted instances have no mechanism to ever reconverge, so a draft
 * begun from the Vote tab's `HomeScreen` and one reached via 59-10's duplicate `RegistrationHome`
 * Timeline route would silently diverge forever, not just temporarily. See
 * `__tests__/provider-scope.test.tsx` for the committed gate enforcing exactly one instance
 * app-wide.
 *
 * Held in-memory React state ONLY — never persisted to AsyncStorage/SecureStore/disk, and
 * never logged. The draft is cleared on an app restart (no resume-across-restart) and on an
 * explicit `clearDraft()` call (the canonical name; `resetDraft` is kept as a backward-compatible
 * alias — both reset in-memory state only). Encrypted-at-rest, resume-across-restart draft
 * persistence (D-06) is DEFERRED to a future feature — this keeps the voter app aligned with
 * `BallotSelectionProvider`'s T-42-01 no-PII-to-disk posture with no exception needed.
 *
 * App-local only — does NOT import from `vote-core` (D-04) and does NOT call
 * `useVoterApp()` (this is a provider, not a screen; it intentionally lives outside
 * the `src/screens/` scan root exercised by `__tests__/no-inline-mock-imports.test.ts`).
 *
 * Pattern reference: apps/VoteTorrentAuthority/src/screens/ballots/providers/BallotDraftProvider.tsx
 */

export interface RegistrationDraft {
	firstName: string;
	lastName: string;
	dob: string; // freeform text, no parsed Date — mock-permissive (D-02)
	email: string;
	phone: string;
	addressLine1: string;
	addressLine2: string; // optional, may be empty string
	addressLine3: string; // optional, may be empty string
	// Stable party KEY ('democratic'|'republican'|'independent'|'other'), or '' if unselected.
	// Manual-QA gap-closure (Phase 41 re-verification): previously stored the LOCALIZED LABEL
	// captured at selection time, so switching languages left stale-language text in the
	// review/identity-line display sites. Storing the key instead keeps the draft
	// locale-independent — display sites resolve `t('form.party.' + party)` at render time.
	party: string;
	// The election's district, when its registration policy asks for one.
	district: string;
	// Answers to the election's own registration fields (any field the app has no dedicated input
	// for), keyed by the field name as the authority's policy spells it.
	extraFields: Readonly<Record<string, string>>;
}

/** The draft's plain string fields (everything but `extraFields`). */
export type RegistrationDraftField = Exclude<keyof RegistrationDraft, 'extraFields'>;

export const EMPTY_DRAFT: RegistrationDraft = {
	firstName: '',
	lastName: '',
	dob: '',
	email: '',
	phone: '',
	addressLine1: '',
	addressLine2: '',
	addressLine3: '',
	party: '',
	district: '',
	extraFields: {},
};

export interface RegistrationDraftContextType {
	draft: RegistrationDraft;
	updateField: (field: RegistrationDraftField, value: string) => void;
	/** Sets the answer to one of the election's own registration fields, by its policy name. */
	updateExtraField: (fieldName: string, value: string) => void;
	/** Resets the in-memory draft to EMPTY_DRAFT. Canonical name — called by the 44-08 submit-success flow. */
	clearDraft: () => void;
	/** @deprecated alias for `clearDraft` — kept for backward compatibility. */
	resetDraft: () => void;
}

const RegistrationDraftContext = createContext<RegistrationDraftContextType | null>(null);

export function useRegistrationDraft(): RegistrationDraftContextType {
	const context = useContext(RegistrationDraftContext);
	if (!context) {
		throw new Error('useRegistrationDraft must be used within a RegistrationDraftProvider');
	}
	return context;
}

export function RegistrationDraftProvider({ children }: PropsWithChildren) {
	const [draft, setDraft] = useState<RegistrationDraft>(EMPTY_DRAFT);

	const updateField = useCallback((field: RegistrationDraftField, value: string) => {
		setDraft((prev) => ({ ...prev, [field]: value }));
	}, []);

	const updateExtraField = useCallback((fieldName: string, value: string) => {
		setDraft((prev) => ({ ...prev, extraFields: { ...prev.extraFields, [fieldName]: value } }));
	}, []);

	const clearDraft = useCallback(() => setDraft(EMPTY_DRAFT), []);
	// `resetDraft` is a backward-compatible alias — same in-memory-only reset, no persistence.
	const resetDraft = clearDraft;

	return (
		<RegistrationDraftContext.Provider value={{ draft, updateField, updateExtraField, clearDraft, resetDraft }}>
			{children}
		</RegistrationDraftContext.Provider>
	);
}
