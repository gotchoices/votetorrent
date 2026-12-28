/**
 * InfoDialog — a centered modal-overlay dialog used by the "Learn about this …" affordances
 * (candidate / office / election), matching the Figma Candidate Info frame: a close X (top-right),
 * a bold title, a subtitle, and a quoted body line. Presentational — `visible`/`title`/`subtitle`/
 * `body`/`onClose` props in, no provider/navigation reads; the caller owns the open/closed state
 * and resolves all copy (i18n) before passing it down. `children` (the authority-published detail,
 * see InfoDetails) render between the subtitle and the attribution line, in a bounded scroll area
 * so long instructions never push the close affordance off-screen.
 */
import React from 'react';
import type {ReactNode} from 'react';
import {Modal, Pressable, ScrollView, StyleSheet, Text, View} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import FontAwesome6 from 'react-native-vector-icons/FontAwesome6';

export interface InfoDialogProps {
	visible: boolean;
	title: string;
	subtitle: string;
	body: string;
	/** Accessibility label for the close affordance (caller-resolved i18n). */
	closeLabel?: string;
	onClose: () => void;
	children?: ReactNode;
}

export function InfoDialog({visible, title, subtitle, body, closeLabel, onClose, children}: InfoDialogProps) {
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;

	if (!visible) {
		return null;
	}

	return (
		<Modal visible transparent animationType="fade" onRequestClose={onClose}>
			<Pressable accessible={false} testID="info-dialog-backdrop" style={styles.backdrop} onPress={onClose}>
				{/* Inner Pressable swallows taps so pressing the card doesn't dismiss the dialog. */}
				<Pressable
					accessible={false}
					testID="info-dialog"
					style={[styles.card, {backgroundColor: colors.card, borderRadius: radii.lg}]}>
					<Pressable
						testID="info-dialog-close"
						onPress={onClose}
						style={styles.close}
						accessibilityRole="button"
						accessibilityLabel={closeLabel}>
						<FontAwesome6 name="xmark" size={22} color={colors.text} />
					</Pressable>

					<Text
						style={[
							styles.title,
							{
								color: colors.text,
								fontFamily: fonts.semibold.fontFamily,
								fontWeight: fonts.semibold.fontWeight,
								fontSize: typeScale.h2.fontSize,
								lineHeight: typeScale.h2.lineHeight,
							},
						]}>
						{title}
					</Text>
					<Text
						style={[
							styles.subtitle,
							{
								color: colors.text,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.body.fontSize,
								lineHeight: typeScale.body.lineHeight,
							},
						]}>
						{subtitle}
					</Text>
					{children ? (
						<ScrollView testID="info-dialog-content" style={styles.content} contentContainerStyle={styles.contentInner}>
							{children}
						</ScrollView>
					) : null}
					<Text
						style={[
							styles.body,
							{
								color: colors.textSecondary,
								fontFamily: fonts.regular.fontFamily,
								fontWeight: fonts.regular.fontWeight,
								fontSize: typeScale.caption.fontSize,
								lineHeight: typeScale.caption.lineHeight,
							},
						]}>
						{body}
					</Text>
				</Pressable>
			</Pressable>
		</Modal>
	);
}

export default InfoDialog;

const styles = StyleSheet.create({
	backdrop: {
		flex: 1,
		backgroundColor: 'rgba(0, 0, 0, 0.5)',
		alignItems: 'center',
		justifyContent: 'center',
		paddingHorizontal: 24,
	},
	card: {
		width: '100%',
		maxWidth: 420,
		padding: 24,
		alignItems: 'center',
		// The one surface that really floats above the page keeps a shadow (cards have none).
		boxShadow: '0px 8px 24px 0px rgba(0, 0, 0, 0.2)',
	},
	// A real 44 x 44 touch box with the icon centred where it sat before.
	close: {
		position: 'absolute',
		top: 5,
		right: 3,
		width: 44,
		height: 44,
		alignItems: 'center',
		justifyContent: 'center',
	},
	// The side padding keeps a long centred title clear of the 44pt close box in the corner, which
	// the old 48 top padding used to do by pushing the title below it.
	title: {
		textAlign: 'center',
		marginBottom: 8,
		paddingHorizontal: 24,
	},
	subtitle: {
		textAlign: 'center',
		marginBottom: 16,
	},
	content: {
		alignSelf: 'stretch',
		maxHeight: 320,
		marginBottom: 24,
	},
	contentInner: {
		paddingBottom: 4,
	},
	body: {
		textAlign: 'center',
	},
});
