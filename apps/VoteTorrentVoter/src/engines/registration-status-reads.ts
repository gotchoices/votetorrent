/**
 * registration-status-reads.ts — one registration status read at a time, shared by every caller that
 * waits for an outcome (the Confirmation screen's poll and strand-change reads, and the runner's
 * app-level outcome check).
 *
 * Why (Redmi 8, 1,000-voter network, 2026-12-22): one status read took 25–45 s on that phone, and the
 * screen started a new read every 10 s whether or not the last one had finished. Strand changes and the
 * runner's check added more. By 15:34 NPT about 45 reads were queued on the strand database lock, each
 * taking 60–300 s, and the read that could have seen the officer's decision waited behind all of them:
 * the screen showed "registered" minutes late.
 *
 * The rule: per election, at most one read runs. A request made while a read runs does not join it (that
 * read may have started before the change the caller wants to see), and it does not start another: it
 * waits for ONE follow-up read that starts when the running one ends, shared by every request made in
 * the meantime. So each caller gets a read that started after its request, and at most two reads exist.
 */
import {resolveRegistrationStatus} from './registration-status';
import type {RegistrationStatusDeps, RegistrationStatusResult} from './registration-status';

interface ElectionReads {
	running: Promise<RegistrationStatusResult> | null;
	next: {deps: RegistrationStatusDeps; promise: Promise<RegistrationStatusResult>} | null;
}

const byElection = new Map<string, ElectionReads>();

function start(key: string, reads: ElectionReads, deps: RegistrationStatusDeps): Promise<RegistrationStatusResult> {
	const promise = Promise.resolve().then(() => resolveRegistrationStatus(deps));
	reads.running = promise;
	const done = () => {
		if (reads.running === promise) reads.running = null;
		if (reads.running === null && reads.next === null && byElection.get(key) === reads) byElection.delete(key);
	};
	promise.then(done, done);
	return promise;
}

/** The status read, shared as described in this file's header. Rejects as the underlying read does. */
export function readRegistrationStatusShared(deps: RegistrationStatusDeps): Promise<RegistrationStatusResult> {
	const key = deps.electionId ?? '';
	let reads = byElection.get(key);
	if (!reads) {
		reads = {running: null, next: null};
		byElection.set(key, reads);
	}
	if (reads.running === null && reads.next === null) return start(key, reads, deps);
	if (reads.next) {
		// The newest caller's deps are used: they carry the latest engine lookup.
		reads.next.deps = deps;
		return reads.next.promise;
	}
	const current = reads;
	const after = current.running ?? Promise.resolve();
	const next: NonNullable<ElectionReads['next']> = {
		deps,
		promise: after.then(
			() => undefined,
			() => undefined,
		).then(() => {
			current.next = null;
			return start(key, current, next.deps);
		}),
	};
	current.next = next;
	return next.promise;
}

/** Test seam: forgets every read (a read still running settles unobserved). */
export function __resetRegistrationStatusReadsForTests(): void {
	byElection.clear();
}
