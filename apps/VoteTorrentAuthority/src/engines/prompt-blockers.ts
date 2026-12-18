/**
 * prompt-blockers.ts — keeps fingerprint and Face ID prompts that the user did not start (the
 * key-generation runner's) from opening while one of the app's own full-screen modals is up.
 *
 * On Android a React Native `<Modal>` is its own dialog window, above the activity; the system
 * fingerprint dialog attaches to the activity, so it would open UNDER the modal, unseen, and wait
 * there until it times out. Each modal in this app marks itself with `useBlocksRunnerPrompts(visible)`;
 * the runner waits with `waitUntilRunnerMayPrompt()` before a step that may prompt. Prompts the user
 * starts from inside a modal are not affected (they never wait here).
 *
 * Counted, like keep-awake.ts. Renders nothing; no native code.
 */
import { useEffect } from "react";

let blockers = 0;
let waiters: Array<() => void> = [];

/** Blocks runner prompts until the returned release is called (calling it twice releases once). */
export function blockRunnerPrompts(): () => void {
	blockers += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		blockers = Math.max(0, blockers - 1);
		if (blockers === 0) {
			const ready = waiters;
			waiters = [];
			for (const resolve of ready) resolve();
		}
	};
}

/** Blocks runner prompts while the calling component is mounted and `active` is true. */
export function useBlocksRunnerPrompts(active: boolean = true): void {
	useEffect(() => (active ? blockRunnerPrompts() : undefined), [active]);
}

/** Resolves at once when no modal is up, else when the last one closes. Never rejects. */
export function waitUntilRunnerMayPrompt(): Promise<void> {
	if (blockers === 0) return Promise.resolve();
	return new Promise<void>((resolve) => {
		waiters.push(resolve);
	});
}

/** Test seam: the number of current blockers. */
export function runnerPromptBlockers(): number {
	return blockers;
}

/** Test seam: clears every blocker and waiter. */
export function __resetPromptBlockersForTests(): void {
	blockers = 0;
	const ready = waiters;
	waiters = [];
	for (const resolve of ready) resolve();
}
