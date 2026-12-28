/*
This file contains the global styles for the app.
Global styles should only be used in cases where styles will be used on many screens.
*/

import { StyleSheet } from 'react-native';

// Raw style-object map (the literal passed to StyleSheet.create) exported so tests
// can deep-equal footer/cardSurface values without resolving RN StyleSheet numeric IDs.
export const globalStyleDefs = {
	// Content is the outermost View, only needed if there is something that needs to avoid the container padding
	content: {
		flex: 1,
	},
	// Container should be added to the outermost View on most screens
	container: {
		padding: 16,
	},
	// Sections are groups of related fields, usually headed by a title
	section: {
		marginBottom: 24,
	},
	sectionTitle: {
		marginBottom: 8,
	},
	footer: {
		paddingVertical: 16,
		paddingHorizontal: 16,
		// A bar fixed to the bottom edge is separated by a line, not a shadow: it does not float.
		borderTopWidth: 1,
		borderTopColor: 'rgba(128, 128, 128, 0.22)',
	},
	// Used when there are two buttons in the footer
	footerButtonsContainer: {
		flexDirection: 'row' as const,
		gap: 16,
		paddingHorizontal: 20,
	},
	// Shared visual shell for all "card" surfaces (InfoCard, ElectionCard, KeyholderCard, TaskCard).
	// Per-component backgroundColor is applied dynamically from theme.colors.card.
	// A card lies IN the page, so it has no shadow (Material 3 outlined card: 0 elevation, 1dp
	// stroke); a shadow is kept only for surfaces that float (dialog, toast, menu). The hairline is
	// a translucent neutral so one static value reads on both the light and the dark card
	// (~#e3e3e3 on white, ~#343434 on #1e1e1e).
	// Vertical margin 6: two stacked cards sit 12 apart. No side margin: card edges line up with
	// the screen's 16 padding and with any heading above them.
	cardSurface: {
		borderRadius: 12,
		paddingVertical: 16,
		paddingHorizontal: 16,
		marginVertical: 6,
		marginHorizontal: 0,
		borderWidth: 1,
		borderColor: 'rgba(128, 128, 128, 0.22)',
	},
};

export const globalStyles = StyleSheet.create(globalStyleDefs);
