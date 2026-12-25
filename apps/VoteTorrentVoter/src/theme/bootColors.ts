/**
 * Colours and button styles for the screens `VoterAppProvider` renders OUTSIDE the navigation
 * container (startup spinner, boot error, identity recovery), where `useTheme()` has no theme to
 * read. Without these the text took the platform default (black), unreadable on a dark background.
 */
import {useColorScheme} from 'react-native';
import {darkTheme, lightTheme} from './themes';

export function useBootColors() {
	return (useColorScheme() === 'dark' ? darkTheme : lightTheme).colors;
}

type BootColors = ReturnType<typeof useBootColors>;

/** The main action: filled, 44pt tall. */
export function bootPrimaryButton(colors: BootColors) {
	return {
		minHeight: 44,
		minWidth: 220,
		justifyContent: 'center',
		alignItems: 'center',
		paddingHorizontal: 24,
		marginBottom: 12,
		borderRadius: 999,
		backgroundColor: colors.primary,
	} as const;
}

/** A second choice: outlined, same size. */
export function bootSecondaryButton(colors: BootColors) {
	return {
		minHeight: 44,
		minWidth: 220,
		justifyContent: 'center',
		alignItems: 'center',
		paddingHorizontal: 24,
		marginBottom: 12,
		borderRadius: 999,
		borderWidth: 1,
		borderColor: colors.primary,
	} as const;
}
