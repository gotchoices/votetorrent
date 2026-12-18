import { classifyPeerReadFailure } from "../engines/peer-read-unavailable";
import { isDeviceSigningError, mapDeviceSigningError } from "./deviceSigningError";
import { errorToken } from "./errorCopy";

/**
 * diagnosticErrorToken: a closed, log-safe description of a caught error, for `diagnosticTrace` lines.
 *
 * `errorToken` alone gives the class name, and almost every failure here is a plain `Error`, so a
 * phone log read `pass failed (Error)` and nothing more. This adds, at each level of the `cause` chain
 * (at most four), the own string code and ONE fixed category word when the error's text matches a
 * known failure shape. The text itself is never returned: it can carry ids, peer text or row data.
 * The peer-unavailable and device-signing classifications come first, as their own tokens.
 *
 * Not `errorLogSummary`: that logs the scrubbed message, and the registration screens' never-log rule
 * (a name or a typed search term can sit unquoted in an engine message) allows closed tokens only.
 *
 * Examples: `peer:cohort-unreachable`, `signing:cancellation`, `Error/timeout`,
 * `P2pStagingError:read-failed<-Error/missing-block`. Never throws.
 */

const MAX_DEPTH = 4;

/** Ordered: the first match names the level. Each word is fixed here, never taken from the text. */
const CATEGORIES: ReadonlyArray<readonly [RegExp, string]> = [
	[/missing block/i, "missing-block"],
	[/timed? ?out|timeout|too long/i, "timeout"],
	[/abort/i, "aborted"],
	[/not (?:yet )?synced|first sync/i, "not-synced"],
	[/constraint|check (?:failed|violat)/i, "constraint"],
	[/no such table|not found|does not exist/i, "not-found"],
	[/dial|connection|econn|stream (?:reset|closed)|no peers|unreachable/i, "connection"],
	[/closed|not open|stopped/i, "closed"],
	[/signature|signer/i, "signature"],
	[/permission|not authori[sz]ed|scope/i, "not-authorized"],
];

function categoryOf(value: object): string | undefined {
	let text: unknown;
	try {
		text = (value as { message?: unknown }).message;
	} catch {
		return undefined;
	}
	if (typeof text !== "string") return undefined;
	for (const [re, word] of CATEGORIES) if (re.test(text)) return word;
	return undefined;
}

export function diagnosticErrorToken(err: unknown): string {
	try {
		if (isDeviceSigningError(err)) return `signing:${mapDeviceSigningError(err)}`;
		const peer = classifyPeerReadFailure(err);
		if (peer) return `peer:${peer.reason}`;

		const parts: string[] = [];
		const seen = new Set<unknown>();
		let current: unknown = err;
		for (let depth = 0; depth < MAX_DEPTH && current !== undefined && current !== null; depth++) {
			if (seen.has(current)) break;
			seen.add(current);
			if (typeof current !== "object") {
				parts.push(typeof current);
				break;
			}
			const token = errorToken(current);
			const name = (current as { name?: unknown }).name;
			// errorToken prefers the code; keep the class name too when both exist.
			const head = typeof name === "string" && name !== token && /^[A-Za-z0-9_.:-]{1,64}$/.test(name) ? `${name}:${token}` : token;
			const category = categoryOf(current);
			parts.push(category ? `${head}/${category}` : head);
			current = (current as { cause?: unknown }).cause;
		}
		return parts.length > 0 ? parts.join("<-") : typeof err;
	} catch {
		return "unknown";
	}
}
