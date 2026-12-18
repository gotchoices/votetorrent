/**
 * TimestampSweeperHost: runs the vote-block timestamp sweeper (engines/timestamp-sweeper.ts) while a
 * network is open: every few seconds it stamps the vote blocks of elections whose voting is under way,
 * on networks that require timestamps, by calling each TSA directly. Mounted once under AppProvider in
 * App.tsx; renders nothing. Stopped on unmount and whenever the networks engine or the open network
 * goes away.
 *
 * It only stamps while the app is running: the vote-cli officer daemon is the always-on stamper. It does
 * not pause on AppState. While this phone serves an authority, ServeAuthorityHold keeps the app running
 * in the background on purpose, and that is when stamping matters; when the OS suspends the app, its JS
 * timers stop by themselves and the next tick runs on resume. It takes no background hold of its own.
 */
import { useEffect } from "react";
import { useApp } from "../providers/AppProvider";
import { isSweepNetworkSource, startAuthorityTimestampSweeper } from "../engines/timestamp-sweeper";

export function TimestampSweeperHost() {
	const { networksEngine, hasNetwork } = useApp();

	useEffect(() => {
		if (!hasNetwork || !isSweepNetworkSource(networksEngine)) return;
		const sweeper = startAuthorityTimestampSweeper(networksEngine);
		return () => {
			void sweeper.stop();
		};
	}, [networksEngine, hasNetwork]);

	return null;
}
