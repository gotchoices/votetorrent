/**
 * resolve-election-timeline.ts: Phase 59 plan 04 (D-16), the single, shared construction site for a
 * ten-event `ElectionRevision.Timeline`, used by BOTH `CreateElectionScreen` and `EditElectionScreen`
 * (and, through the shared `createElection`, the CLI) so their signed write paths cannot drift apart
 * again the way R2 let them (see the R2 regression pin in the Authority's co-located test).
 *
 * Moved verbatim from `apps/VoteTorrentAuthority/src/screens/elections/resolve-election-timeline.ts`
 * (whole file) by phase 67 plan 10; that path is now a binding over this module. Pure: no logging, no
 * clock read, no key material. The only non-verbatim line is the `typeof` guard on the load-time
 * `Object.values(ElectionEvent)` derivation below (wave-3 load-time rule: every workflows subpath index
 * evaluates this module, and an app test double of `@votetorrent/vote-core` must not crash it at load;
 * the real entry always carries the enum, so the exported constants are unchanged).
 *
 * `now` is an explicit parameter and this module never reads the wall clock
 * itself (T-59-04-02 in the plan's threat model), a signing-path digest-
 * parity control, not a style choice: two independently-timed calls would
 * sign a different blob than is stored.
 *
 * The seven pre-existing events keep defaulting RELATIVE TO `votingStarts`,
 * not to `now`, exactly as both screens did before this extraction: pushing
 * the voting date out keeps `votingStarts < accruingVotes < hashingVotes <
 * releasingKeys < tallyingStarts < validation < certificationStarts < closed`
 * satisfied (the ordering guard both screens preserve inline, per
 * `<wave_seam_note>`) regardless of how far out an officer sets it.
 */

import { ElectionEvent } from '@votetorrent/vote-core'

const DAY_MS = 24 * 60 * 60 * 1000

/** The enum as the loaded vote-core entry provides it; empty only under a test double without it. */
const ELECTION_EVENTS: readonly ElectionEvent[] =
  typeof ElectionEvent === 'object' && ElectionEvent !== null ? Object.values(ElectionEvent) : []

/** The ten `ElectionEvent` members, in D-09 chronological order, derived
 * from the enum itself (never a hand-typed literal) so this constant cannot
 * drift from `vote-core`. */
export const TIMELINE_FIELD_ORDER: readonly ElectionEvent[] = ELECTION_EVENTS

/**
 * The ten date-string fields a screen's revision form must supply. Not
 * imported from `ElectionRevisionFormValue`: this module stays independent
 * of the form component; the form value is structurally assignable to this
 * interface, which is all a caller needs.
 */
export interface TimelineFormDates {
  registrationEnds: string
  ballotsFinal: string
  votingStarts: string
  accruingVotes: string
  hashingVotes: string
  releasingKeys: string
  tallyingStarts: string
  validation: string
  certificationStarts: string
  closed: string
}

/** Front-half blank-form fallback offsets, in whole days from `now`. */
export interface TimelineFallbackDays {
  registrationEnds: number
  ballotsFinal: number
  votingStarts: number
}

/** Lifted verbatim from `CreateElectionScreen`'s pre-extraction literals. */
export const CREATE_FALLBACK_DAYS: TimelineFallbackDays = {
  registrationEnds: 2,
  ballotsFinal: 5,
  votingStarts: 10,
}

/** Lifted verbatim from `EditElectionScreen`'s pre-extraction literals. */
export const EDIT_FALLBACK_DAYS: TimelineFallbackDays = {
  registrationEnds: 3,
  ballotsFinal: 6,
  votingStarts: 11,
}

/**
 * Preserves today's `s.trim() ? new Date(s).getTime() || fallbackMs :
 * fallbackMs` semantics exactly, including that a parsed value of `0`
 * falls back, because `0` is falsy.
 */
function parseDateOrFallback(s: string, fallbackMs: number): number {
  return s.trim() ? new Date(s).getTime() || fallbackMs : fallbackMs
}

/**
 * Resolves a form's ten date strings into the full `ElectionEvent` ->
 * instant map both screens sign. `now` is an explicit parameter (see module
 * header); the module never reads the wall clock itself.
 */
export function resolveElectionTimeline(
  form: TimelineFormDates,
  now: number,
  fallbackDays: TimelineFallbackDays
): Record<ElectionEvent, number> {
  const votingStarts = parseDateOrFallback(form.votingStarts, now + fallbackDays.votingStarts * DAY_MS)
  return timelineFrom(
    form,
    parseDateOrFallback(form.registrationEnds, now + fallbackDays.registrationEnds * DAY_MS),
    parseDateOrFallback(form.ballotsFinal, now + fallbackDays.ballotsFinal * DAY_MS),
    votingStarts
  )
}

/**
 * Create Election's timeline once the election date is known: a blank field follows the election's
 * own dates instead of fixed days from now, so an election sooner than ten days away (even later
 * today) gets a timeline voters' apps accept. Registration ends and ballots are final at the ballot
 * deadline, voting starts at the election date, and every later event keeps its usual offset from
 * the start of voting. A field the officer filled is used as is. This satisfies the engine's
 * timeline rules (election/timeline-rules.ts): ballotsFinal is not after the ballot deadline, the
 * preparation events and votingStarts fall within election day, and `closed` is after the date.
 */
export function resolveElectionTimelineForDate(
  form: TimelineFormDates,
  election: { date: number; ballotDeadline: number }
): Record<ElectionEvent, number> {
  return timelineFrom(
    form,
    parseDateOrFallback(form.registrationEnds, election.ballotDeadline),
    parseDateOrFallback(form.ballotsFinal, election.ballotDeadline),
    parseDateOrFallback(form.votingStarts, election.date)
  )
}

/** The full map from the three front-half instants; later blanks fall back to days after votingStarts. */
function timelineFrom(
  form: TimelineFormDates,
  registrationEnds: number,
  ballotsFinal: number,
  votingStarts: number
): Record<ElectionEvent, number> {
  return {
    [ElectionEvent.registrationEnds]: registrationEnds,
    [ElectionEvent.ballotsFinal]: ballotsFinal,
    [ElectionEvent.votingStarts]: votingStarts,
    [ElectionEvent.accruingVotes]: parseDateOrFallback(form.accruingVotes, votingStarts + 1 * DAY_MS),
    [ElectionEvent.hashingVotes]: parseDateOrFallback(form.hashingVotes, votingStarts + 2 * DAY_MS),
    [ElectionEvent.releasingKeys]: parseDateOrFallback(form.releasingKeys, votingStarts + 3 * DAY_MS),
    [ElectionEvent.tallyingStarts]: parseDateOrFallback(form.tallyingStarts, votingStarts + 4 * DAY_MS),
    [ElectionEvent.validation]: parseDateOrFallback(form.validation, votingStarts + 5 * DAY_MS),
    [ElectionEvent.certificationStarts]: parseDateOrFallback(
      form.certificationStarts,
      votingStarts + 6 * DAY_MS
    ),
    [ElectionEvent.closed]: parseDateOrFallback(form.closed, votingStarts + 7 * DAY_MS),
  } as Record<ElectionEvent, number>
}

/**
 * The two preparation events, referenced through the enum (never as string
 * literals) so a rename in `vote-core` is a compile error here rather than a
 * silent mismatch. They are deliberately NOT part of the strict chain below:
 * an officer may legitimately set `ballotsFinal` after `votingStarts`, and
 * `timeline-core.js` (the voter/public source of truth) likewise keeps them
 * in its own `PREPARATION` list, outside `STRICT_CHAIN`.
 */
const PREPARATION_EVENTS: readonly ElectionEvent[] =
  ELECTION_EVENTS.length > 0 ? [ElectionEvent.registrationEnds, ElectionEvent.ballotsFinal] : []

/**
 * The eight events that must strictly increase, in D-09 chronological order:
 * `votingStarts < accruingVotes < hashingVotes < releasingKeys <
 * tallyingStarts < validation < certificationStarts < closed`.
 *
 * DERIVED from `TIMELINE_FIELD_ORDER` (itself `Object.values(ElectionEvent)`)
 * minus the preparation pair, never hand-typed, so an eleventh `ElectionEvent`
 * joins the chain automatically instead of opening the exact hole CR-02 found:
 * every one of the five ordering-guard sites had silently skipped `validation`
 * for as long as it existed, letting an officer sign an out-of-order,
 * IMMUTABLE timeline that the voter's stricter `parseTimeline` then flags
 * `OUT_OF_ORDER`, collapsing the whole ten-row rail into the D-03
 * indeterminate state. `Timeline` carries no DB CHECK constraint at all
 * (`votetorrent.qsql` still has its `--TODO constrain Timeline`), so these
 * client-side guards are the only defense that exists.
 */
export const TIMELINE_STRICT_CHAIN: readonly ElectionEvent[] = Object.freeze(
  TIMELINE_FIELD_ORDER.filter((event) => !PREPARATION_EVENTS.includes(event))
)

/** The adjacent pair that failed, in chain order. */
export interface TimelineOrderViolation {
  before: ElectionEvent
  after: ElectionEvent
}

/**
 * The single ordering guard both screens call before handing a resolved
 * timeline to a builder / `adjustElection`. Returns the FIRST adjacent pair
 * that is not strictly increasing, or `null` when the whole chain holds.
 *
 * `>=` (not `>`) is preserved verbatim from the inline chains this replaced:
 * two events sharing an instant is itself a violation.
 */
export function findTimelineOrderViolation(
  timeline: Record<ElectionEvent, number>
): TimelineOrderViolation | null {
  for (let i = 0; i < TIMELINE_STRICT_CHAIN.length - 1; i += 1) {
    const before = TIMELINE_STRICT_CHAIN[i]!
    const after = TIMELINE_STRICT_CHAIN[i + 1]!
    if (timeline[before] >= timeline[after]) {
      return { before, after }
    }
  }
  return null
}
