/*
This file contains the global styles for the app.
Global styles should only be used in cases where styles will be used on many screens.
*/

import { StyleSheet } from 'react-native';

export const globalStyles = StyleSheet.create({
	// Content is the outermost View, only needed if there is something that needs to avoid the container padding
	content: {
		flex: 1,
	},
	// Container should be added to the outermost View on most screens
	container: {
		padding: 16,
	},
	// Sections are groups of related fields, usually headed by a title
	// 24 between sections: clearly more than the 4-12 used inside one.
	section: {
		marginBottom: 24,
	},
	// A heading belongs to what follows it.
	sectionTitle: {
		marginBottom: 8,
	},
	footer: {
		paddingVertical: 16,
		paddingHorizontal: 16,
		// A bar fixed to the bottom edge is separated by a line, not a shadow: it does not float.
		borderTopWidth: 1,
		borderTopColor: "rgba(128, 128, 128, 0.22)",
	},
	// Used when there are two buttons in the footer
	footerButtonsContainer: {
		flexDirection: 'row',
		gap: 16,
		paddingHorizontal: 20,
	},
	// Shared visual shell for all "card" surfaces (InfoCard, ElectionCard,
	// KeyholderCard, TaskCard). Per-component backgroundColor is applied
	// dynamically from theme.colors.card. Shadow is intentionally soft and
	// wide so it diffuses around the rounded corners on both platforms
	// instead of reading as a hard strip below the card.
	cardSurface: {
		// A card lies IN the page, so it has no shadow (Material 3 outlined card: 0 elevation, 1dp
		// stroke); shadows are kept for surfaces that float (toast, menu). The hairline is a
		// translucent neutral so one static value reads on both the light and the dark card
		// (0.37 = the theme's #D0D0D0 border on a white card, which the page also is, so the line
		// has to carry the separation by itself).
		// Vertical margin 6: stacked cards sit 12 apart. No side margin: card edges line up with the
		// screen's 16 padding and with the heading above.
		borderRadius: 12,
		paddingVertical: 16,
		paddingHorizontal: 16,
		marginVertical: 6,
		marginHorizontal: 0,
		borderWidth: 1,
		borderColor: "rgba(128, 128, 128, 0.37)",
	},
});
