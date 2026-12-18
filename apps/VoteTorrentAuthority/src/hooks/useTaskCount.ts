import { useCallback, useEffect, useState } from "react";
import type { IKeysTasksEngine, ISignatureTasksEngine } from "@votetorrent/vote-core";
import { useFocusEffect } from "@react-navigation/native";
import { useApp } from "../providers/AppProvider";
import { loadRenderableSignatureTasks } from "../screens/tasks/renderable-signature-tasks";
import { loadDeviceRequestTasks } from "../screens/tasks/device-request-tasks";
import { beginTaskLoad, publishTaskCount, subscribeTaskCount, taskListRefresher } from "../screens/tasks/task-count-channel";

/**
 * Return the total count of pending tasks (keys to release + requested signatures)
 * using the same engine queries as TasksScreen so the badge and the list share one
 * data source and can never diverge.
 *
 * Re-queries on screen focus so the badge stays in sync after task mutations
 * (stale-task fix D-06).
 *
 * Returns 0 while loading or when the network is not yet established.
 *
 * Finding 16 (run 2026-12-08, badge 1 over an empty list): the count comes through task-count-channel.ts. While
 * the Tasks list is mounted, a refresh here reloads THE LIST, and the badge shows the count the list rendered;
 * only with no list mounted does the badge load by itself. Every load publishes in start order, so a slow,
 * older load can never overwrite a newer count.
 */
export function useTaskCount(): number {
	const { getEngine, createPeerStagingTransports } = useApp();
	const [count, setCount] = useState<number>(0);

	useEffect(() => subscribeTaskCount(setCount), []);

	// fetchCount is synchronous — it launches an inner async IIFE and returns the
	// cleanup function directly so useEffect / useFocusEffect can register it.
	// The cancelled flag is captured in the closure and set by the cleanup so
	// setCount is never called after the component unmounts.
	const fetchCount = useCallback(() => {
		// The mounted Tasks list owns the load: reload it, and the badge follows the count it renders.
		const refreshList = taskListRefresher();
		if (refreshList) {
			refreshList();
			return () => undefined;
		}
		let cancelled = false;
		const ticket = beginTaskLoad();
		(async () => {
			try {
				const [keyTasksEngine, signatureTasksEngine] = await Promise.all([
					getEngine<IKeysTasksEngine>("keysTasksEngine"),
					getEngine<ISignatureTasksEngine>("signatureTasksEngine"),
				]);

				const [keys, sigs] = await Promise.all([
					keyTasksEngine.getKeysToRelease(true),
					signatureTasksEngine.getRequestedSignatures(true),
				]);

				// 48-11/48-18 / 62-12 (Surface 5, D-11): getRequestedSignatures(true) itself stays
				// UNCHANGED — it is the idempotent pull-and-seed call the registration approval
				// ceremony needs — but the COUNT goes through loadRenderableSignatureTasks, the
				// ONE shared filter module TasksScreen.tsx also calls. The badge and the list are
				// counting the SAME population deliberately: a badge reading 3 over a list
				// rendering 2 is a legibility defect, and they can no longer drift apart because
				// both consumers call this one function.
				const renderableSigs = await loadRenderableSignatureTasks(signatureTasksEngine, sigs);
				// Device-change requests awaiting this officer: the same loader TasksScreen lists them with.
				const deviceRequests = await loadDeviceRequestTasks({ getEngine, createPeerStagingTransports });

				if (!cancelled) {
					publishTaskCount(ticket, keys.length + renderableSigs.length + deviceRequests.length);
				}
			} catch {
				// Network may not be established yet at first render — leave count at 0
				// to match the Tasks list empty-state behaviour.
			}
		})();
		return () => { cancelled = true; };
	}, [getEngine, createPeerStagingTransports]);

	// Initial load on mount — cleanup registered correctly via the return value.
	useEffect(() => {
		return fetchCount();
	}, [fetchCount]);

	// Re-query on screen focus so the badge stays in sync after task mutations.
	useFocusEffect(
		useCallback(() => {
			return fetchCount();
		}, [fetchCount])
	);

	return count;
}
