/**
 * keep-awake.ts — one shared hold on "keep the screen on", counted.
 *
 * The native module (@sayem314/react-native-keep-awake) has one global switch: its own hook turns it
 * off whenever ANY holder unmounts, so a QR screen closing would also cancel the Settings "Keep
 * screen on" choice. Every caller in this app goes through this module instead: the screen stays
 * on while at least one holder holds it.
 */
import { useEffect } from "react";
import { activateKeepAwake, deactivateKeepAwake } from "@sayem314/react-native-keep-awake";

let holders = 0;

/** Holds the screen on until the returned release is called (calling it twice releases once). */
export function holdScreenAwake(): () => void {
	holders += 1;
	if (holders === 1) activateKeepAwake();
	let released = false;
	return () => {
		if (released) return;
		released = true;
		holders = Math.max(0, holders - 1);
		if (holders === 0) deactivateKeepAwake();
	};
}

/** Keeps the screen on while the calling component is mounted (and `active` is true). */
export function useKeepAwake(active: boolean = true): void {
	useEffect(() => (active ? holdScreenAwake() : undefined), [active]);
}

/** Test seam: the number of current holders. */
export function screenAwakeHolders(): number {
	return holders;
}
