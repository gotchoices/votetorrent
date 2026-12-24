// Friendly, user-facing error mapping for the election create/revise forms.
// Engines surface raw failures — structured BuilderValidationError objects and
// SQL CHECK-constraint messages (e.g. "BallotDeadlineValid") — that are useless to
// an organizer. This maps them to plain-language copy, with special care for the
// deadline/timeline rules that are easy to trip.

import { builderErrorLineCopy } from "../../utils/errorCopy";
import { classifyPeerReadFailure } from "../../engines/peer-read-unavailable";

/** Minimal translate signature — avoids importing i18next types into screens. */
export type Translate = (key: string, opts?: Record<string, unknown>) => string;

/** Shape of a single structured builder validation error (vote-core BuilderError). */
interface BuilderErrorLike {
	path: string;
	code: string;
	message: string;
}

/**
 * Duck-typed check for vote-core's BuilderValidationError. We avoid `instanceof`
 * because the error can cross bundle boundaries (RN/Metro) where identity breaks.
 */
function isBuilderValidationError(
	err: unknown
): err is { name: string; errors: BuilderErrorLike[] } {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { name?: unknown }).name === "BuilderValidationError" &&
		Array.isArray((err as { errors?: unknown }).errors)
	);
}

/** Map one structured builder error (by code, then path) to friendly copy. */
function friendlyBuilderError(e: BuilderErrorLike, t: Translate): string {
	switch (e.code) {
		case "THRESHOLD_EXCEEDS_KEYHOLDERS":
			return t("errThresholdExceedsKeyholders");
		case "TIMELINE_ORDER":
			return t("errTimelineOrder");
		case "TIMELINE_PREPARATION_AFTER_VOTING":
			return t("errTimelinePreparationAfterVoting");
		case "TIMELINE_BALLOTS_FINAL_AFTER_DEADLINE":
			return t("errTimelineBallotsFinalAfterDeadline");
		case "TIMELINE_AFTER_ELECTION_DAY":
			return t("errTimelineAfterElectionDay");
		case "TIMELINE_CLOSED_BEFORE_ELECTION_DATE":
			return t("errTimelineClosedBeforeElectionDate");
		case "TIMELINE_UNPARSEABLE":
			return t("errTimelineUnreadable");
		case "EMPTY":
		case "MISSING":
		case "INVALID":
			if (e.path.includes("revisionDeadline")) return t("errRevisionDeadlineInvalid");
			if (e.path.includes("date")) return t("errElectionDateInvalid");
			if (e.path.includes("title")) return t("errTitleRequired");
			return builderErrorLineCopy(e, t);
		default:
			return builderErrorLineCopy(e, t);
	}
}

/** The engine's `timeline-invalid` refusal (vote-engine TimelineInvalidError), duck-typed like the builder error. */
function timelineConflictsOf(err: unknown): Array<{ code: string; event: string }> | null {
	if (typeof err !== "object" || err === null) return null;
	const e = err as { code?: unknown; conflicts?: unknown };
	if (e.code !== "timeline-invalid" || !Array.isArray(e.conflicts)) return null;
	return e.conflicts as Array<{ code: string; event: string }>;
}

/** One engine timeline conflict to its copy key. Preparation events out of order get their own message. */
function timelineConflictKey(c: { code: string; event: string }): string {
	switch (c.code) {
		case "OUT_OF_ORDER":
			return c.event === "registrationEnds" || c.event === "ballotsFinal"
				? "errTimelinePreparationAfterVoting"
				: "errTimelineOrder";
		case "BALLOTS_FINAL_AFTER_DEADLINE":
			return "errTimelineBallotsFinalAfterDeadline";
		case "EVENT_AFTER_ELECTION_DATE":
			return "errTimelineAfterElectionDay";
		case "CLOSED_BEFORE_ELECTION_DATE":
			return "errTimelineClosedBeforeElectionDate";
		case "UNPARSEABLE":
			return "errTimelineUnreadable";
		default:
			return "errTimelineOrder";
	}
}

/**
 * Optimystic / libp2p failures that mean "the other member phones did not answer", by error name. A save is a
 * strand write that needs a super-majority of the cohort: one keyholder phone asleep or offline turns into a
 * PromiseShortfallError ("Failed to get super-majority: 1/2", run 2026-12-07), never into a date problem.
 */
const NETWORK_ERROR_NAMES = new Set([
	"PromiseShortfallError",
	"BlockUnavailableError",
	"BlockPossiblyStaleError",
	"DialTimeoutError",
	"ResponseTimeoutError",
	"FindCoordinatorError",
	"RequestBudgetExceededError",
	"PeersIncompleteError",
	"SyncRetryExhaustedError",
	"SyncRevisionStalledError",
	"CoordinatorRevisionStalledError",
	"OfflineCommitTimeoutError",
	"TimeoutError",
]);

/** The same failures by message, for an error that crossed a layer which kept the text but not the class. */
const NETWORK_MESSAGE_RE =
	/super-majority|\bMissing block\b|\btimed? ?out\b|\btimeout\b|\bunreachable\b|\bno (?:connected )?peers\b|not enough peers|ECONNRESET|ECONNREFUSED|connection (?:reset|refused|closed)/i;

const MAX_CAUSE_DEPTH = 5;

/**
 * True when `err` (or one of its first five causes) is a network or quorum failure: the cohort could not be
 * reached or did not agree in time. Structural, like classifyPeerReadFailure; never throws.
 */
export function isElectionNetworkFailure(err: unknown): boolean {
	if (classifyPeerReadFailure(err)) return true;
	const seen = new Set<unknown>();
	let current: unknown = err;
	for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth++) {
		if (current === null || typeof current !== "object" || seen.has(current)) return false;
		seen.add(current);
		try {
			const e = current as { name?: unknown; message?: unknown; shortfall?: unknown; cause?: unknown };
			if (typeof e.name === "string" && NETWORK_ERROR_NAMES.has(e.name)) return true;
			// A coordinator's shortfall refusal that crossed the repo protocol as an answer (db-core ShortfallFailure).
			if (typeof e.shortfall === "object" && e.shortfall !== null) return true;
			if (typeof e.message === "string" && NETWORK_MESSAGE_RE.test(e.message)) return true;
			current = e.cause;
		} catch {
			return false;
		}
	}
	return false;
}

/** Schema CHECKs on Election / ElectionRevision that refuse a date: the dates copy is the right advice. */
const DATE_CHECK_RE = /\b(DateValid|RevisionDeadlineValid|BeforeRevisionDeadline|RevisionTimestampValid)\b/;

export interface MapElectionErrorOptions {
	/**
	 * The failure happened after the device signer was ready but before anything was signed (no fingerprint
	 * or Face ID prompt yet). Past the builder's validation, the only work in that window is strand reads and
	 * the Tid reservation write (ElectionsEngine.peekNextTid -> allocateTid upserts TidHighWater, a cohort
	 * write), so an error there that is not a validation refusal is the network's, whatever its text.
	 */
	beforeSigning?: boolean;
}

/**
 * Convert any error thrown while proposing/adjusting an election into a single user-friendly string. Never
 * leaks a raw SQL constraint name or stack to the UI. Three kinds of cause, three kinds of copy:
 *   - validation (builder, engine timeline check, date CHECKs): the specific date/field message;
 *   - network or quorum (unreachable cohort, super-majority shortfall, timeouts, a missing block, or any
 *     non-validation failure before signing): "couldn't reach enough member phones";
 *   - anything else: a generic "couldn't save, try again", never "review the dates".
 */
export function mapElectionError(err: unknown, t: Translate, options: MapElectionErrorOptions = {}): string {
	const timelineConflicts = timelineConflictsOf(err);
	if (timelineConflicts !== null && timelineConflicts.length > 0) {
		return [...new Set(timelineConflicts.map((c) => t(timelineConflictKey(c))))].join("\n");
	}
	if (isBuilderValidationError(err)) {
		// De-dupe so repeated codes (e.g. two date paths) don't show twice.
		const seen = new Set<string>();
		const lines: string[] = [];
		for (const e of err.errors) {
			const msg = friendlyBuilderError(e, t);
			if (!seen.has(msg)) {
				seen.add(msg);
				lines.push(msg);
			}
		}
		return lines.join("\n");
	}

	if (isElectionNetworkFailure(err)) return t("errElectionNetworkUnreachable");

	const raw = err instanceof Error ? err.message : String(err);
	// Known DB CHECK constraints — especially the deadline ordering rules.
	if (/BallotDeadlineValid/i.test(raw)) return t("errBallotDeadlineAfterDate");
	if (/RevisionDeadline/i.test(raw) && /Date/i.test(raw)) {
		return t("errRevisionDeadlineAfterDate");
	}
	if (/timeline|votingStarts|tallyingStarts|certification/i.test(raw)) {
		return t("errTimelineOrder");
	}
	// OfficerSignature's signer checks: the signing key is not an officer key on this network
	// (A-9: a device that imported only the founding bundle). Not a date problem.
	if (/\b(SignerKeyValid|OfficerValid)\b/.test(raw)) return t("errElectionSignerNotOfficer");
	if (DATE_CHECK_RE.test(raw)) return t("errElectionDatesRefused");
	// Before any signature, past validation: a strand read or the Tid reservation failed (see the option).
	if (options.beforeSigning) return t("errElectionNetworkUnreachable");
	return t("errCouldNotSaveElection");
}
