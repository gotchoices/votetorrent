/**
 * task-count-channel.test.ts — the one count the Tasks tab badge shows (finding 16, run 2026-12-08: badge 1 over
 * an empty list). Loads publish in the order they STARTED, so a slow, older load never overwrites a newer count.
 */
import {
	beginTaskLoad,
	publishTaskCount,
	registerTaskListRefresher,
	subscribeTaskCount,
	taskListRefresher,
} from "../task-count-channel";

describe("task-count-channel", () => {
	it("a load that started earlier but finished later is dropped (the stale badge of 14:13)", () => {
		const seen: number[] = [];
		const off = subscribeTaskCount((n) => seen.push(n));
		const slowBadgeLoad = beginTaskLoad(); // started before the approval: still sees the request
		const listLoad = beginTaskLoad(); // started after it: empty
		expect(publishTaskCount(listLoad, 0)).toBe(true);
		expect(publishTaskCount(slowBadgeLoad, 1)).toBe(false);
		expect(seen).toEqual([0]);
		off();
	});

	it("loads that finish in start order all apply; an unsubscribed listener hears nothing", () => {
		const seen: number[] = [];
		const off = subscribeTaskCount((n) => seen.push(n));
		const a = beginTaskLoad();
		const b = beginTaskLoad();
		publishTaskCount(a, 2);
		publishTaskCount(b, 3);
		off();
		publishTaskCount(beginTaskLoad(), 9);
		expect(seen).toEqual([2, 3]);
	});

	it("the mounted list's reload is the refresher until it unregisters; a replaced one cannot unregister its successor", () => {
		const first = jest.fn();
		const second = jest.fn();
		const offFirst = registerTaskListRefresher(first);
		expect(taskListRefresher()).toBe(first);
		const offSecond = registerTaskListRefresher(second);
		offFirst();
		expect(taskListRefresher()).toBe(second);
		offSecond();
		expect(taskListRefresher()).toBeUndefined();
	});
});
