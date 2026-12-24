/**
 * keyholder-dkg-runner.ts — the app-level loop that keeps key generation moving for every keyholder
 * seat this phone holds, wherever the keyholder is in the app and while the app is in the background.
 *
 * Key generation runs in rounds, and each round needs the other keyholders' previous round. This
 * loop used to live in KeyholderScreen's focus effect, so it stopped as soon as the keyholder opened
 * another screen. It now lives here, once per app process:
 *  - Seats come from `listSeats`: this phone's keyholder identities whose signing key is in the vault
 *    (`hasSecret`, never prompts), then one cheap engine read (`listKeyholderSeats`) for their seats
 *    on each election's current revision without a published key. No identity means no engine read.
 *  - While any seat is active it drives each one in turn every `DKG_POLL_INTERVAL_MS` through
 *    `driveKeyholderDkg` (a check with nothing due never prompts; at most one prompt per drive, the
 *    keyholder session), one drive at a time, and holds background work ('key-generation'). While every
 *    active seat is only waiting on other people ('pending') it re-checks every `DKG_IDLE_POLL_INTERVAL_MS`
 *    instead, and `nudge()` (a key-generation table changed) re-checks at once.
 *  - Each drive writes one `[dkg]` line to the device log (`trace`): phase, why it waits, counts, the
 *    drive's length. Closed tokens and counts only, never an id.
 *  - A seat stops on a terminal state (complete, failed, a threshold that can never run) and after a
 *    declined prompt. `resume()` (the Keyholder page or the Tasks tab opening) wakes declined seats.
 *  - The Keyholder page `watch`es its seat: a fresh drive on every open, and the page shows this
 *    runner's state; there is no second loop. A watched seat this phone does not hold (an officer
 *    following someone else's seat) is driven, read-only, only while it is watched.
 *  - Before each drive it waits while one of the app's full-screen modals is up (prompt-blockers.ts):
 *    a fingerprint dialog would open under it, unseen. Prompts are one at a time process-wide and wait
 *    for the app when it is in the background (attestation-native background-hold.ts).
 *
 * The module holds one runner (`keyholderDkgRunner()`), like the strand change hub. Tests build their
 * own with `createKeyholderDkgRunner` or reset the shared one.
 */
import type { IKeyholderDkgEngine, KeyholderDkgStatus } from "@votetorrent/vote-core";
import { holdBackgroundWork } from "@votetorrent/workflows";
import { driveKeyholderDkg, keyholderDkgRowState, type KeyholderDkgDriverOutcome, type KeyholderDkgRowState } from "../screens/keyholder/keyholder-dkg-driver";
import { DKG_IDLE_POLL_INTERVAL_MS, DKG_POLL_INTERVAL_MS, keyholderDkgKeepsPolling } from "../screens/keyholder/keyholder-dkg-poll";
import { diagnosticTrace } from "../utils/diagnosticTrace";
import { resolveKeyholderKeyVault } from "./keyholder-vault";
import { keyholderSigningKeyAlias, listKeyholderIdentities } from "./keyholder-identity";
import { waitUntilRunnerMayPrompt } from "./prompt-blockers";

export type GetEngine = <T>(name: string) => Promise<T>;

export interface KeyholderSeat {
	electionId: string;
	userId: string;
	/** The election revision the seat is on, when discovery found it. */
	revision?: number;
}

/** What the Keyholder page shows for one seat. */
export interface KeyholderDkgSeatView {
	electionId: string;
	userId: string;
	/** 'loading' until the first drive; null when the status could not be read (the error alone shows). */
	rowState: KeyholderDkgRowState | null;
	status: KeyholderDkgStatus | null;
	error?: { code: string; authDenied: boolean };
	/** Whether the loop still drives this seat. */
	running: boolean;
}

export interface KeyholderDkgRunnerDeps {
	drive: (seat: KeyholderSeat, getEngine: GetEngine) => Promise<KeyholderDkgDriverOutcome>;
	/** This phone's open seats. Must never prompt; [] when there is nothing to do. */
	listSeats: (getEngine: GetEngine) => Promise<KeyholderSeat[]>;
	/** Holds background work while any seat is active. */
	hold: () => () => void;
	/** Resolves when a drive may start (no full-screen modal up). */
	mayDrive: () => Promise<void>;
	intervalMs: number;
	/** The re-check interval while every active seat is 'pending' (waiting on others); default `intervalMs`. */
	idleIntervalMs?: number;
	/** One diagnostic line per drive (counts and closed tokens only). */
	trace?: (line: string) => void;
}

export interface KeyholderDkgRunner {
	/** The engine accessor the drives and discovery use (the newest one wins). */
	setGetEngine(getEngine: GetEngine): void;
	/** Finds this phone's seats; new or re-revisioned seats start. Declined seats stay stopped. */
	discover(): Promise<void>;
	/** Like discover, and wakes seats stopped by a declined prompt (the Keyholder page or Tasks tab opened). */
	resume(): Promise<void>;
	/** A key-generation table changed: drive the active seats now (no-op when none is active). */
	nudge(): Promise<void>;
	/** The Keyholder page's seat: driven now, and kept running while watched. Returns the unwatch. */
	watch(electionId: string, userId: string | undefined): () => void;
	view(electionId: string, userId: string | undefined): KeyholderDkgSeatView | undefined;
	subscribe(listener: () => void): () => void;
	/** Stops every loop and lets go of the hold (the app shell unmounting, tests). */
	shutdown(): void;
	/** Test seam: resolves when the drives queued so far have finished. */
	idle(): Promise<void>;
}

interface SeatRecord {
	electionId: string;
	userId: string;
	revision?: number;
	discovered: boolean;
	watchers: number;
	stopped?: "terminal" | "declined";
	/** Order of the decline, so a resume wakes only seats declined before it was asked for. */
	declinedSeq?: number;
	view: KeyholderDkgSeatView;
}

const NO_USER = "";

function keyOf(electionId: string, userId: string | undefined): string {
	return `${electionId}|${userId ?? NO_USER}`;
}

export function createKeyholderDkgRunner(deps: KeyholderDkgRunnerDeps): KeyholderDkgRunner {
	const seats = new Map<string, SeatRecord>();
	const listeners = new Set<() => void>();
	let getEngine: GetEngine | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let timerMs: number | undefined;
	let releaseHold: (() => void) | undefined;
	let running: Promise<void> | undefined;
	let again = false;
	let discovering: Promise<void> | undefined;
	let shutDown = false;
	let declineSeq = 0;

	const emit = () => {
		for (const l of [...listeners]) {
			try {
				l();
			} catch {
				// a listener never breaks the loop
			}
		}
	};

	const isActive = (s: SeatRecord) => (s.discovered || s.watchers > 0) && s.stopped === undefined;

	const setView = (s: SeatRecord, patch: Partial<KeyholderDkgSeatView>) => {
		s.view = { ...s.view, ...patch, running: isActive(s) };
	};

	const record = (electionId: string, userId: string | undefined): SeatRecord => {
		const key = keyOf(electionId, userId);
		let s = seats.get(key);
		if (!s) {
			s = {
				electionId,
				userId: userId ?? NO_USER,
				discovered: false,
				watchers: 0,
				view: { electionId, userId: userId ?? NO_USER, rowState: "loading", status: null, running: false },
			};
			seats.set(key, s);
		}
		return s;
	};

	/** Every active seat is waiting on other people: nothing this phone does can move it. */
	const onlyWaiting = () => {
		const active = [...seats.values()].filter(isActive);
		return active.length > 0 && active.every((s) => s.view.rowState === "pending" && !s.view.error);
	};

	/** Starts or stops the interval and the hold to match the seats; the interval follows `onlyWaiting`. */
	const settle = () => {
		const any = !shutDown && [...seats.values()].some(isActive);
		if (any) {
			const wantMs = onlyWaiting() ? deps.idleIntervalMs ?? deps.intervalMs : deps.intervalMs;
			if (timer !== undefined && timerMs !== wantMs) {
				clearInterval(timer);
				timer = undefined;
			}
			if (timer === undefined) {
				timer = setInterval(() => void tick(false), wantMs);
				timerMs = wantMs;
			}
			if (releaseHold === undefined) releaseHold = deps.hold();
		} else {
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
			timerMs = undefined;
			releaseHold?.();
			releaseHold = undefined;
		}
		for (const s of seats.values()) {
			if (s.view.running !== isActive(s)) setView(s, {});
		}
	};

	const driveOne = async (s: SeatRecord) => {
		const engine = getEngine;
		if (!engine) return;
		const started = Date.now();
		let outcome: KeyholderDkgDriverOutcome | undefined;
		try {
			outcome = await deps.drive({ electionId: s.electionId, userId: s.userId, revision: s.revision }, engine);
		} catch (err) {
			const code = (err as { code?: unknown } | null)?.code;
			outcome = { status: null, advanced: false, actions: [], error: { code: typeof code === "string" ? code : "unknown", authDenied: false } };
		}
		// The driver never throws and always answers; anything else counts as an unknown failure.
		if (!outcome || typeof outcome !== "object") {
			outcome = { status: null, advanced: false, actions: [], error: { code: "unknown", authDenied: false } };
		}
		// Per the page's contract: an unknown status WITH an error shows no row, only the error.
		const rowState = outcome.status === null && outcome.error ? null : keyholderDkgRowState(outcome.status);
		const authDenied = outcome.error?.authDenied === true;
		if (!keyholderDkgKeepsPolling(rowState, authDenied)) {
			s.stopped = authDenied ? "declined" : "terminal";
			if (authDenied) s.declinedSeq = ++declineSeq;
		}
		setView(s, { rowState, status: outcome.status, error: outcome.error });
		if (deps.trace) {
			try {
				deps.trace(dkgTraceLine(outcome, rowState, Date.now() - started));
			} catch {
				// diagnostics only
			}
		}
		emit();
	};

	/**
	 * One pass over the active seats, one drive at a time. An interval tick while a pass is running is
	 * dropped (a check never starts while the previous one is running); a requested pass (`queue`) runs
	 * right after the current one.
	 */
	const tick = (queue: boolean): Promise<void> => {
		if (running) {
			if (queue) again = true;
			return running;
		}
		running = (async () => {
			try {
				do {
					again = false;
					for (const s of [...seats.values()]) {
						if (shutDown || !isActive(s)) continue;
						await deps.mayDrive();
						if (shutDown || !isActive(s)) continue;
						await driveOne(s);
					}
				} while (again && !shutDown);
			} finally {
				running = undefined;
				settle();
				emit();
			}
		})();
		return running;
	};

	/** `wakeUpTo`: wake seats declined at or before this point (undefined: wake none). */
	const discoverInner = async (wakeUpTo: number | undefined) => {
		const engine = getEngine;
		if (!engine) return;
		let found: KeyholderSeat[];
		try {
			found = await deps.listSeats(engine);
		} catch {
			return; // no network open yet, or a read failed: the next trigger tries again
		}
		const live = new Set<string>();
		// Only a change asks for a pass now: a new seat, a new revision, or a woken seat. Otherwise the
		// interval carries on (a page that just opened has already driven its seat through `watch`).
		let changed = false;
		for (const seat of found) {
			const key = keyOf(seat.electionId, seat.userId);
			const known = seats.get(key);
			const s = record(seat.electionId, seat.userId);
			live.add(key);
			if (!known || !known.discovered) changed = true;
			if (seat.revision !== undefined && s.revision !== undefined && seat.revision !== s.revision) {
				// A new revision runs key generation again.
				s.stopped = undefined;
				setView(s, { rowState: "loading", status: null, error: undefined });
				changed = true;
			}
			s.revision = seat.revision ?? s.revision;
			s.discovered = true;
		}
		for (const [key, s] of seats) {
			// Not listed any more: its key is published, or the seat is gone.
			if (!live.has(key)) s.discovered = false;
			// A decline that came after this resume was asked for (the page's own first drive) stays declined:
			// the keyholder is never asked twice for one opening.
			const wake = wakeUpTo !== undefined && (s.declinedSeq ?? 0) <= wakeUpTo;
			if (wake && s.stopped === "declined" && (s.discovered || s.watchers > 0)) {
				s.stopped = undefined;
				changed = true;
			}
		}
		settle();
		emit();
		if (changed) void tick(true);
	};

	/** Discoveries run one after another; each sees the result of the one before. */
	const discover = (wakeDeclined: boolean): Promise<void> => {
		if (shutDown) return Promise.resolve();
		const wakeUpTo = wakeDeclined ? declineSeq : undefined;
		const next = (discovering ?? Promise.resolve()).then(() => discoverInner(wakeUpTo));
		const tracked: Promise<void> = next
			.catch(() => undefined)
			.finally(() => {
				if (discovering === tracked) discovering = undefined;
			});
		discovering = tracked;
		return next;
	};

	return {
		setGetEngine(next) {
			getEngine = next;
		},
		discover: () => discover(false),
		resume: () => discover(true),
		nudge() {
			if (shutDown || ![...seats.values()].some(isActive)) return Promise.resolve();
			return tick(true);
		},
		watch(electionId, userId) {
			if (shutDown) return () => undefined;
			const s = record(electionId, userId);
			s.watchers += 1;
			// Every open of the page drives the seat afresh, as the page always did.
			s.stopped = undefined;
			settle();
			emit();
			void tick(true);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				s.watchers = Math.max(0, s.watchers - 1);
				settle();
				emit();
			};
		},
		view(electionId, userId) {
			return seats.get(keyOf(electionId, userId))?.view;
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		shutdown() {
			shutDown = true;
			settle();
		},
		async idle() {
			while (running || discovering) {
				await (running ?? discovering);
			}
		},
	};
}

/**
 * The `[dkg]` device-log line for one drive: the phase, why it waits (blocked / waiting reason), the
 * revision's threshold, how many keyholders are seated, how many are in the roster and awaited, whether
 * this phone drives the seat as a participant, what the drive did, and how long it took. Counts and
 * closed tokens only (never a user, election or strand id). Read it with
 * `adb logcat -s ReactNativeJS | grep '\[dkg\]'`.
 */
export function dkgTraceLine(outcome: KeyholderDkgDriverOutcome, rowState: KeyholderDkgRowState | null, ms: number): string {
	const st = outcome.status;
	// A closed token (blocked / waiting / failed reason), never error text.
	const why = st?.blockedReason ?? st?.waitingReason ?? st?.failedReason ?? "-";
	const self = st?.self === undefined ? "none" : st.self.isDisqualified ? "disqualified" : st.self.isParticipant ? "participant" : "observer";
	const n = (v: readonly unknown[] | undefined) => (v === undefined ? "?" : String(v.length));
	return (
		`[dkg] drive state=${rowState ?? "none"} phase=${st?.phase ?? "unknown"} reason=${why}` +
		` threshold=${st?.threshold ?? "?"} seated=${n(st?.liveRoster)} roster=${n(st?.roster)} awaiting=${n(st?.awaitingUserIds)}` +
		` attempt=${st?.currentAttempt ?? "-"} round=${st?.currentRound ?? "-"} self=${self}` +
		` advanced=${outcome.advanced} actions=${outcome.actions.length} error=${outcome.error?.code ?? "none"}` +
		(outcome.error?.errorClass !== undefined ? ` errorClass=${outcome.error.errorClass}` : "") +
		` ms=${ms}`
	);
}

/**
 * This phone's open seats: its keyholder identities whose signing key is in the vault (`hasSecret`,
 * never prompts), then their seats without a published key. No identity, or no network: [] and no
 * engine read.
 */
export async function listLocalKeyholderSeats(getEngine: GetEngine): Promise<KeyholderSeat[]> {
	const identities = await listKeyholderIdentities();
	if (identities.length === 0) return [];
	const vault = resolveKeyholderKeyVault();
	const userIds: string[] = [];
	for (const identity of identities) {
		if (await vault.hasSecret(keyholderSigningKeyAlias(identity.userId))) userIds.push(identity.userId);
	}
	if (userIds.length === 0) return [];
	const dkg = await getEngine<IKeyholderDkgEngine>("keyholderDkg");
	if (typeof dkg?.listKeyholderSeats !== "function") return [];
	return dkg.listKeyholderSeats(userIds);
}

function createAppRunner(): KeyholderDkgRunner {
	return createKeyholderDkgRunner({
		drive: (seat, getEngine) =>
			driveKeyholderDkg({ getEngine, vault: resolveKeyholderKeyVault() }, seat.electionId, seat.userId || undefined),
		listSeats: listLocalKeyholderSeats,
		hold: () => holdBackgroundWork("key-generation"),
		mayDrive: waitUntilRunnerMayPrompt,
		intervalMs: DKG_POLL_INTERVAL_MS,
		idleIntervalMs: DKG_IDLE_POLL_INTERVAL_MS,
		trace: diagnosticTrace,
	});
}

let shared: KeyholderDkgRunner | undefined;

/** The app's one runner. */
export function keyholderDkgRunner(): KeyholderDkgRunner {
	if (!shared) shared = createAppRunner();
	return shared;
}

/** Test seam: shuts the shared runner down and starts the next call with a fresh one. */
export function __resetKeyholderDkgRunnerForTests(): void {
	shared?.shutdown();
	shared = undefined;
}
