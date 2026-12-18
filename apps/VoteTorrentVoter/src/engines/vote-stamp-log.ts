/**
 * vote-stamp-log.ts: the device-log line for one landed vote block's timestamps. On a network that
 * requires timestamps the sending port asks each authority's proxy for a token while the block commits
 * (workflows `vote-sending-port.ts`); this writes how that went, so a phone that got no token says why.
 *
 * Read it with `adb logcat -s ReactNativeJS | grep vote-stamp`. Counts and closed codes only: never a
 * proxy url, a block cid or a token.
 */
import type { VoteStampReport } from '@votetorrent/workflows/voter'
import { diagnosticTrace } from '../utils/diagnosticTrace'

const CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/

/** `[vote-stamp] asked=1 tokens=0 stored=0 failed=tsa.0:http-503`; `failed=none` when nothing failed. */
export function voteStampLine(r: VoteStampReport): string {
	const failed = r.failed.map((f) => `tsa.${Number.isInteger(f.index) ? f.index : '?'}:${CODE_RE.test(f.code) ? f.code : 'other'}`)
	return `[vote-stamp] asked=${r.asked} tokens=${r.tokens} stored=${r.stored} failed=${failed.length > 0 ? failed.join(',') : 'none'}`
}

export function logVoteStamp(r: VoteStampReport): void {
	diagnosticTrace(voteStampLine(r))
}
