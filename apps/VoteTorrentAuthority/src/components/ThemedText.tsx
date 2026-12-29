import { Text, type TextProps, StyleSheet } from "react-native";

import { useThemeColor } from "../hooks/useThemeColor";

export type ThemedTextProps = TextProps & {
	lightColor?: string;
	darkColor?: string;
	type?:
		| "default"
		| "title"
		| "defaultSemiBold"
		| "header"
		| "pageTitle"
		| "value"
		| "subtitle"
		| "cardTitle"
		| "link"
		| "small"
		| "smallBold"
		| "tiny"
		| "tinyBold";
};

export function ThemedText({
	style,
	lightColor,
	darkColor,
	type = "default",
	...rest
}: ThemedTextProps) {
	const color = useThemeColor({ light: lightColor, dark: darkColor }, "text");

	return (
		<Text
			style={[
				{ color },
				type === "default" ? styles.default : undefined,
				type === "title" ? styles.title : undefined,
				type === "defaultSemiBold" ? styles.defaultSemiBold : undefined,
				type === "header" ? styles.header : undefined,
				type === "pageTitle" ? styles.pageTitle : undefined,
				type === "value" ? styles.value : undefined,
				type === "subtitle" ? styles.subtitle : undefined,
				type === "cardTitle" ? styles.cardTitle : undefined,
				type === "link" ? styles.link : undefined,
				type === "small" ? { ...styles.small } : undefined,
				type === "smallBold" ? { ...styles.smallBold } : undefined,
				type === "tiny" ? { ...styles.tiny } : undefined,
				type === "tinyBold" ? { ...styles.tinyBold } : undefined,
				style,
			]}
			{...rest}
		/>
	);
}
const styles = StyleSheet.create({
	default: {
		fontSize: 16,
		lineHeight: 24,
	},
	defaultSemiBold: {
		fontSize: 16,
		lineHeight: 24,
		fontWeight: "600",
	},
	// Text steps follow one scale: 24, 20, 16, 14, 12 (Material 3 type scale / iOS text styles).
	// Screen title in the navigation bar. Semibold so it reads as the title without being the
	// largest text on the screen.
	header: {
		fontSize: 22,
		lineHeight: 28,
		fontWeight: "600",
	},
	// The subject of a detail page (an election's name): the largest text on its screen.
	pageTitle: {
		fontSize: 24,
		lineHeight: 32,
		fontWeight: "600",
	},
	// The value in a "Label: value" row. The label stays regular, so the value reads first.
	value: {
		fontSize: 16,
		lineHeight: 24,
		fontWeight: "500",
	},
	// Section heading. Was 24 bold, which was larger and heavier than the screen title above it.
	title: {
		fontSize: 20,
		lineHeight: 28,
		fontWeight: "600",
	},
	subtitle: {
		fontSize: 18,
		fontWeight: "400",
	},
	// A list card's title. Was 22 bold, louder than the section heading over the list.
	cardTitle: {
		fontSize: 16,
		lineHeight: 24,
		fontWeight: "600",
	},
	link: {
		lineHeight: 30,
		fontSize: 16,
		color: "#0a7ea4",
		textDecorationLine: "underline",
	},
	small: {
		fontSize: 14,
		lineHeight: 20,
		fontWeight: "400",
	},
	smallBold: {
		fontSize: 14,
		lineHeight: 20,
		fontWeight: "600",
	},
	// 12/16 is the smallest step meant for reading (11 is only the platform minimum).
	tiny: {
		fontSize: 12,
		lineHeight: 16,
		fontWeight: "400",
	},
	tinyBold: {
		fontSize: 12,
		lineHeight: 16,
		fontWeight: "600",
	},
});
