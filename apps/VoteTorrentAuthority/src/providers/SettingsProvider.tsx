import React, { createContext, useContext, useEffect, useState } from 'react';
import type { PropsWithChildren } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useKeepAwake } from '../engines/keep-awake';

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
}

const SettingsContext = createContext<SettingsContextType>({
	showHelpIcons: false,
	setShowHelpIcons: () => {},
	keepScreenOn: false,
	setKeepScreenOn: () => {},
});

/** Stored settings keys (this phone only). */
export const SHOW_HELP_ICONS_KEY = 'showHelpIcons';
export const KEEP_SCREEN_ON_KEY = 'keepScreenOn';

export function useSettings() {
	return useContext(SettingsContext);
}

/** Holds the screen on while the setting is on (the hold is counted with every other holder). */
function KeepScreenOn({ active }: { active: boolean }) {
	useKeepAwake(active);
	return null;
}

export function SettingsProvider({ children }: PropsWithChildren) {
	const [showHelpIcons, setShowHelpIconsState] = useState(false);
	const [keepScreenOn, setKeepScreenOnState] = useState(false);

	useEffect(() => {
		AsyncStorage.getItem(SHOW_HELP_ICONS_KEY).then(val => {
			if (val === 'true') setShowHelpIconsState(true);
		});
		AsyncStorage.getItem(KEEP_SCREEN_ON_KEY)
			.then(val => {
				if (val === 'true') setKeepScreenOnState(true);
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

	return (
		<SettingsContext.Provider value={{ showHelpIcons, setShowHelpIcons, keepScreenOn, setKeepScreenOn }}>
			<KeepScreenOn active={keepScreenOn} />
			{children}
		</SettingsContext.Provider>
	);
}
