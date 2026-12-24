import React, { createContext, useContext, useEffect, useState } from 'react';
import type { PropsWithChildren } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useKeepAwake } from '../engines/keep-awake';
import { useBackgroundHold } from '../engines/background-sync';

interface SettingsContextType {
	showHelpIcons: boolean;
	setShowHelpIcons: (value: boolean) => void;
	/**
	 * Keep the screen on while the app is open, like an e-book reader. Every Authority phone stores the
	 * network, and a phone whose app is suspended stops answering its writes; one phone left open with
	 * this on keeps the network writable. Off by default; stored on this phone only.
	 */
	keepScreenOn: boolean;
	setKeepScreenOn: (value: boolean) => void;
	/**
	 * While Keep screen on is on, keep the network node running when the app is in the background or
	 * the screen is locked (Android: a foreground service with an ongoing notification). Long operations
	 * hold it on their own regardless. Off by default; stored on this phone only.
	 */
	syncWhenLocked: boolean;
	setSyncWhenLocked: (value: boolean) => void;
}

const SettingsContext = createContext<SettingsContextType>({
	showHelpIcons: false,
	setShowHelpIcons: () => {},
	keepScreenOn: false,
	setKeepScreenOn: () => {},
	syncWhenLocked: false,
	setSyncWhenLocked: () => {},
});

/** Stored settings keys (this phone only). */
export const SHOW_HELP_ICONS_KEY = 'showHelpIcons';
export const KEEP_SCREEN_ON_KEY = 'keepScreenOn';
export const SYNC_WHEN_LOCKED_KEY = 'syncWhenLocked';

export function useSettings() {
	return useContext(SettingsContext);
}

/** Holds the screen on while the setting is on (the hold is counted with every other holder). */
function KeepScreenOn({ active }: { active: boolean }) {
	useKeepAwake(active);
	return null;
}

/**
 * "Keep syncing when locked": while Keep screen on is on (this phone keeps the network reachable) and
 * the user allows it, the phone stays connected in the background too. The hold is counted with every
 * long operation's own hold.
 */
function SyncWhenLocked({ active }: { active: boolean }) {
	useBackgroundHold(active, 'stay-connected');
	return null;
}

export function SettingsProvider({ children }: PropsWithChildren) {
	const [showHelpIcons, setShowHelpIconsState] = useState(false);
	const [keepScreenOn, setKeepScreenOnState] = useState(false);
	const [syncWhenLocked, setSyncWhenLockedState] = useState(false);

	useEffect(() => {
		AsyncStorage.getItem(SHOW_HELP_ICONS_KEY).then(val => {
			if (val === 'true') setShowHelpIconsState(true);
		});
		AsyncStorage.getItem(KEEP_SCREEN_ON_KEY)
			.then(val => {
				if (val === 'true') setKeepScreenOnState(true);
			})
			.catch(() => undefined);
		AsyncStorage.getItem(SYNC_WHEN_LOCKED_KEY)
			.then(val => {
				if (val === 'true') setSyncWhenLockedState(true);
			})
			.catch(() => undefined);
	}, []);

	const setShowHelpIcons = (value: boolean) => {
		setShowHelpIconsState(value);
		AsyncStorage.setItem(SHOW_HELP_ICONS_KEY, value ? 'true' : 'false');
	};

	const setKeepScreenOn = (value: boolean) => {
		setKeepScreenOnState(value);
		AsyncStorage.setItem(KEEP_SCREEN_ON_KEY, value ? 'true' : 'false').catch(() => undefined);
	};

	const setSyncWhenLocked = (value: boolean) => {
		setSyncWhenLockedState(value);
		AsyncStorage.setItem(SYNC_WHEN_LOCKED_KEY, value ? 'true' : 'false').catch(() => undefined);
	};

	return (
		<SettingsContext.Provider
			value={{ showHelpIcons, setShowHelpIcons, keepScreenOn, setKeepScreenOn, syncWhenLocked, setSyncWhenLocked }}>
			<KeepScreenOn active={keepScreenOn} />
			<SyncWhenLocked active={syncWhenLocked && keepScreenOn} />
			{children}
		</SettingsContext.Provider>
	);
}
