/**
 * timestamp-sweeper.ts: the Authority's run of the vote-block timestamp sweeper (vote-engine
 * src/timestamp/sweeper.ts, the same copy the vote-cli officer daemon runs). On a network that requires
 * timestamps, a vote block counts only when enough timestamp authorities saw it before the voting close.
 * Voter phones ask through each authority's proxy when they commit, but that is best effort; this loop
 * stamps every block of every election whose voting is under way, calling each TSA's url directly, so a
 * block is covered even when its phone got no token. On a network that requires none it costs one policy
 * read a minute per open network and nothing else.
 *
 * It only stamps while this app is running. React Native JS timers do not fire while the OS has the app
 * suspended; the next tick runs when it resumes. The vote-cli officer daemon is the always-on stamper, and
 * this is a second, best-effort one on the officer's phone.
 *
 * It reads only networks this phone already has open (`getEstablishedContext`) among the ones it joined
 * (`getRecentNetworks`); it never opens one. Its log lines carry counts and closed tokens only, never a
 * network hash, an election id or a block cid.
 */
import {
	startTimestampSweeper,
	type TimestampFetch,
	type TimestampSweeper,
	type TimestampSweeperDeps,
	type TimestampSweepReport,
} from "@votetorrent/vote-engine/rn";
import { diagnosticTrace } from "../utils/diagnosticTrace";
import { diagnosticErrorToken } from "../utils/diagnosticErrorToken";

/** The two reads the sweeper needs from the networks engine (`NetworksEngine` has both). */
export interface SweepNetworkSource {
	getRecentNetworks: () => Promise<Array<{ hash?: unknown }>>;
	getEstablishedContext: (networkHash: string) => { db: unknown } | undefined;
}

/**
 * Whether `engine` can back the sweeper. The app context types its networks engine as vote-core's
 * `INetworksEngine`, which does not declare `getEstablishedContext`; the instance AppProvider hands out
 * is vote-engine's `NetworksEngine`, which does.
 */
export function isSweepNetworkSource(engine: unknown): engine is SweepNetworkSource {
	if (engine === null || typeof engine !== "object") return false;
	const e = engine as Partial<Record<keyof SweepNetworkSource, unknown>>;
	return typeof e.getRecentNetworks === "function" && typeof e.getEstablishedContext === "function";
}

/** The status line for one tick, or null when the tick stamped nothing and nothing failed. */
export function sweepReportLine(r: TimestampSweepReport): string | null {
	if (r.tokens === 0 && r.failures === 0) return null;
	return `[timestamp-sweeper] networks=${r.networks} elections=${r.elections} blocks=${r.blocks} tokens=${r.tokens} failures=${r.failures}`;
}

export interface AuthorityTimestampSweeperOptions {
	/** Default: the global fetch, bound (React Native's fetch throws when called unbound). */
	fetch?: TimestampFetch;
	/** Default: `diagnosticTrace` (the device log, silent under Jest). */
	log?: (line: string) => void;
	now?: () => number;
	intervalMs?: number;
}

const NOOP_SWEEPER: TimestampSweeper = { stop: async () => undefined };

/**
 * Start sweeping the open networks of `source`. A failure is logged once until a tick passes without
 * it, so a network whose read keeps failing does not write a line every few seconds.
 */
export function startAuthorityTimestampSweeper(
	source: SweepNetworkSource,
	opts: AuthorityTimestampSweeperOptions = {},
): TimestampSweeper {
	const log = opts.log ?? diagnosticTrace;
	let fetch = opts.fetch;
	if (fetch === undefined) {
		if (typeof globalThis.fetch !== "function") {
			log("[timestamp-sweeper] not started: no fetch");
			return NOOP_SWEEPER;
		}
		fetch = globalThis.fetch.bind(globalThis) as unknown as TimestampFetch;
	}
	let loggedLastTick = new Set<string>();
	let thisTick = new Set<string>();
	const deps: TimestampSweeperDeps = {
		networkHashes: async () =>
			(await source.getRecentNetworks())
				.map((n) => n?.hash)
				.filter((h): h is string => typeof h === "string"),
		dbOf: (hash) => (source.getEstablishedContext(hash)?.db ?? null) as ReturnType<TimestampSweeperDeps["dbOf"]>,
		fetch,
		now: opts.now ?? (() => Date.now()),
		record: (where, err) => {
			const key = `${where} ${diagnosticErrorToken(err)}`;
			if (!loggedLastTick.has(key) && !thisTick.has(key)) log(`[timestamp-sweeper] failed at=${key}`);
			thisTick.add(key);
		},
	};
	return startTimestampSweeper(deps, {
		...(opts.intervalMs !== undefined ? { intervalMs: opts.intervalMs } : {}),
		onTick: (r) => {
			loggedLastTick = thisTick;
			thisTick = new Set();
			const line = sweepReportLine(r);
			if (line !== null) log(line);
		},
	});
}
