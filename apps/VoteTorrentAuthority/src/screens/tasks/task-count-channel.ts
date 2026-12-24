/**
 * task-count-channel.ts — keeps the Tasks tab badge equal to the Tasks list (finding 16, run 2026-12-08: the
 * iPhone officer's badge read 1 over an empty list two minutes after approving a device change).
 *
 * Both already counted the same population with the same loaders (keys to release, renderable signature tasks,
 * device-change requests). They diverged on WHEN they loaded:
 *   - the badge (useTaskCount, in the tab navigator) loaded only on mount and when the root stack regained
 *     focus, kept its last count when a load failed, and let a slow load overwrite a newer result;
 *   - the list (TasksScreen) loaded on Tasks focus and on App.Task strand changes, which never reached the badge.
 * A device-change load opens a peer review session per authority and can take many seconds, so a badge load
 * started before the approval could land after the list had already reloaded empty, and nothing corrected it.
 *
 * The fix: one count, fed by every load in the order the loads STARTED.
 *   - While TasksScreen is mounted it owns the load. It registers its reload here; the badge's refresh triggers
 *     run that reload instead of a load of their own, and every list load publishes the count it renders.
 *   - With no list mounted (Tasks never opened yet) the badge loads by itself and publishes the same way.
 *   - Every load takes a ticket when it starts; a load that finishes after a later-started one was applied is
 *     stale and dropped, so an old answer can never overwrite a newer one.
 */

type Listener = (count: number) => void;

let lastStarted = 0;
let lastApplied = 0;
const listeners = new Set<Listener>();
let listRefresher: (() => void) | undefined;

/** Take a ticket at the START of a task load. */
export function beginTaskLoad(): number {
	lastStarted += 1;
	return lastStarted;
}

/**
 * Publish the count a load produced. Ignored (returns false) when a load that started later has already
 * published: its data is newer.
 */
export function publishTaskCount(ticket: number, count: number): boolean {
	if (ticket < lastApplied) return false;
	lastApplied = ticket;
	for (const listener of [...listeners]) listener(count);
	return true;
}

/** Receive every applied count; returns the unsubscribe function. */
export function subscribeTaskCount(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** TasksScreen registers its reload while mounted; returns the unregister function. */
export function registerTaskListRefresher(refresh: () => void): () => void {
	listRefresher = refresh;
	return () => {
		if (listRefresher === refresh) listRefresher = undefined;
	};
}

/** The mounted Tasks list's reload, if there is one. */
export function taskListRefresher(): (() => void) | undefined {
	return listRefresher;
}
