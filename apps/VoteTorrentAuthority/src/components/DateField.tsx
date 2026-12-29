import React, { useState } from "react";
import { Keyboard, Modal, Platform, Pressable, SafeAreaView, StyleSheet, TouchableOpacity, View } from "react-native";
import DateTimePicker from "@react-native-community/datetimepicker";
import { ExtendedTheme, useTheme } from "@react-navigation/native";
import { useTranslation } from "react-i18next";
import FontAwesome6 from "react-native-vector-icons/FontAwesome6";
import { ThemedText } from "./ThemedText";
import { globalStyles } from "../theme/styles";
import { useBlocksRunnerPrompts } from "../engines/prompt-blockers";

interface DateFieldProps {
	/** Optional bold label rendered above the field. */
	title?: string;
	/** ISO 8601 string, or "" when unset. */
	value: string;
	/** Receives an ISO string on pick, or "" when cleared. */
	onChange: (iso: string) => void;
	/** Empty-state text (defaults to t("selectDate")). */
	placeholder?: string;
}

function formatDateTime(iso: string): string {
	const d = new Date(iso);
	if (isNaN(d.getTime())) return "";
	return d.toLocaleString(undefined, {
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
}

/** An unset field opens on the next whole 5 minutes, so "today, a little later" is one tap away and never already past. */
export function initialPickerDate(nowMs: number): Date {
	const step = 5 * 60 * 1000;
	return new Date(Math.ceil((nowMs + 1) / step) * step);
}

/**
 * DateField — calendar-pill date/time input backed by the native OS picker
 * (@react-native-community/datetimepicker). Stores the picked moment as an ISO
 * string. There is NO free-text entry, so a non-date value cannot be entered.
 * A clear (✕) resets the value, matching the Figma date rows.
 *
 * Android: the system date dialog, then the time dialog; each answers once.
 * iOS: one date-and-time picker in a bottom sheet with Cancel and Done; Done saves what the
 * picker shows. iOS used to run the Android flow on an inline picker, which reports every
 * change and never closes on its own (2026-12-07, iPhone): tapping the date already shown
 * (today) reported nothing, so the time step never came, and the first change to the time
 * (the hour) saved and closed it before the minutes could be set.
 */
export function DateField({ title, value, onChange, placeholder }: DateFieldProps) {
	const { colors, dark } = useTheme() as ExtendedTheme;
	const { t } = useTranslation();
	const [mode, setMode] = useState<"date" | "time" | null>(null);
	const [draft, setDraft] = useState<Date | null>(null);
	const [sheetOpen, setSheetOpen] = useState(false);
	const ios = Platform.OS === "ios";
	// The sheet is a Modal: a fingerprint prompt the key-generation runner starts must not open under it.
	useBlocksRunnerPrompts(sheetOpen);

	const hasValue = !!value && !isNaN(new Date(value).getTime());
	const current = hasValue ? new Date(value) : initialPickerDate(Date.now());
	const display = hasValue ? formatDateTime(value) : placeholder ?? t("selectDate");

	const open = () => {
		// Blur the focused text field, which also closes the keyboard, before the picker opens.
		// Forms keep their fields in a ScrollView with keyboardShouldPersistTaps="handled", so a
		// tap on this pill leaves the field that had focus (on Create Election, the Title) still
		// focused. On iOS the sheet is a Modal: presenting it hides the keyboard, and closing it
		// hands first responder back to that field, so the keyboard returns and the ScrollView
		// scrolls the field into view. Create Election jumped to its top after every pick
		// (2026-12-08, iPhone). Keyboard.dismiss() blurs TextInput.State.currentlyFocusedInput(),
		// so nothing is left to refocus when the sheet or the Android dialogs close.
		Keyboard.dismiss();
		setDraft(current);
		if (ios) setSheetOpen(true);
		else setMode("date");
	};

	// Android: two system dialogs, each answers exactly once.
	const onPickerChange = (event: { type: string }, picked?: Date) => {
		if (event.type === "dismissed" || !picked) {
			setMode(null);
			return;
		}
		const base = draft ?? current;
		if (mode === "date") {
			const merged = new Date(picked);
			merged.setHours(base.getHours(), base.getMinutes(), 0, 0);
			setDraft(merged);
			setMode("time");
		} else {
			const merged = new Date(base);
			merged.setHours(picked.getHours(), picked.getMinutes(), 0, 0);
			onChange(merged.toISOString());
			setMode(null);
		}
	};

	// iOS: the picker only moves the draft; Done saves it (unchanged or not), Cancel drops it.
	const onSheetChange = (_event: { type: string }, picked?: Date) => {
		if (picked) setDraft(picked);
	};
	const closeSheet = () => setSheetOpen(false);
	const saveSheet = () => {
		const picked = new Date(draft ?? current);
		picked.setSeconds(0, 0);
		onChange(picked.toISOString());
		setSheetOpen(false);
	};

	return (
		<View style={styles.wrap}>
			{title ? (
				<ThemedText type="defaultSemiBold" style={styles.label}>
					{title}
				</ThemedText>
			) : null}
			<View style={styles.row}>
				<TouchableOpacity
					onPress={open}
					accessibilityRole="button"
					style={[styles.pill, { backgroundColor: colors.card, borderColor: colors.border }]}
				>
					<FontAwesome6 name="calendar" size={16} color={colors.text} />
					<ThemedText
						style={[styles.text, { color: hasValue ? colors.text : colors.textSecondary }]}
						numberOfLines={1}
					>
						{display}
					</ThemedText>
				</TouchableOpacity>
				{hasValue ? (
					<TouchableOpacity
						onPress={() => onChange("")}
						style={styles.clear}
						accessibilityRole="button"
						accessibilityLabel={t("clear")}
					>
						<FontAwesome6 name="xmark" size={16} color={colors.text} />
					</TouchableOpacity>
				) : null}
			</View>
			{!ios && mode ? (
				<DateTimePicker value={draft ?? current} mode={mode} display="default" onChange={onPickerChange} />
			) : null}
			{ios ? (
				<Modal visible={sheetOpen} transparent animationType="slide" onRequestClose={closeSheet}>
					<Pressable style={styles.backdrop} onPress={closeSheet} accessibilityLabel={t("cancel")} testID="date-sheet-backdrop" />
					<SafeAreaView style={[styles.sheet, { backgroundColor: colors.card }]}>
						<View style={[styles.sheetHeader, { borderColor: colors.border }]}>
							<TouchableOpacity onPress={closeSheet} style={styles.sheetButton} accessibilityRole="button" testID="date-sheet-cancel">
								<ThemedText style={{ color: colors.textSecondary }}>{t("cancel")}</ThemedText>
							</TouchableOpacity>
							<ThemedText type="defaultSemiBold" numberOfLines={1} style={styles.sheetTitle}>
								{title ?? ""}
							</ThemedText>
							<TouchableOpacity onPress={saveSheet} style={styles.sheetButton} accessibilityRole="button" testID="date-sheet-done">
								<ThemedText type="defaultSemiBold" style={{ color: colors.primary }}>
									{t("done")}
								</ThemedText>
							</TouchableOpacity>
						</View>
						{sheetOpen ? (
							<DateTimePicker
								value={draft ?? current}
								mode="datetime"
								display="inline"
								themeVariant={dark ? "dark" : "light"}
								accentColor={colors.primary}
								onChange={onSheetChange}
								style={styles.sheetPicker}
							/>
						) : null}
					</SafeAreaView>
				</Modal>
			) : null}
		</View>
	);
}

const localStyles = StyleSheet.create({
	wrap: {
		marginTop: 8,
	},
	label: {
		marginBottom: 4,
	},
	row: {
		flexDirection: "row",
		alignItems: "center",
		gap: 8,
	},
	pill: {
		flex: 1,
		flexDirection: "row",
		alignItems: "center",
		gap: 10,
		paddingHorizontal: 14,
		paddingVertical: 12,
		borderRadius: 12,
		borderWidth: 1,
	},
	text: {
		flex: 1,
		fontSize: 14,
	},
	clear: {
		padding: 6,
		minWidth: 44,
		minHeight: 44,
		alignItems: "center",
		justifyContent: "center",
	},
	backdrop: {
		flex: 1,
		backgroundColor: "rgba(0,0,0,0.35)",
	},
	sheet: {
		borderTopLeftRadius: 16,
		borderTopRightRadius: 16,
		paddingBottom: 8,
	},
	sheetHeader: {
		flexDirection: "row",
		alignItems: "center",
		justifyContent: "space-between",
		paddingHorizontal: 8,
		borderBottomWidth: StyleSheet.hairlineWidth,
	},
	sheetButton: {
		minHeight: 44,
		minWidth: 64,
		paddingHorizontal: 12,
		alignItems: "center",
		justifyContent: "center",
	},
	sheetTitle: {
		flex: 1,
		textAlign: "center",
	},
	sheetPicker: {
		alignSelf: "center",
	},
});

const styles = { ...globalStyles, ...localStyles };

export default DateField;
