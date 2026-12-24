import { useCallback, useEffect } from "react";
import { useNavigation } from "@react-navigation/native";
import type { NavigationProp } from "../navigation/types";
import { recordSecureSigningOfferDismissed, shouldOfferSecureSigning } from "../engines/secure-signing-offer";

/**
 * The first-launch secure signing offer (screens/users/SecureSigningOfferScreen.tsx).
 *
 * `useSecureSigningOfferOnLaunch` runs once in the Home tab navigator, which mounts only after
 * AppProvider has finished booting. It reads local storage only (engines/secure-signing-offer.ts):
 * no native call, no prompt, no signer, so it cannot disturb the boot re-attach the way resolving
 * a signer at boot could. It opens the OFFER, never the setup screen itself: Secure Signing Setup
 * is still reached only by the officer pressing something.
 *
 * WHY THE SETUP NAVIGATION LIVES IN A HOOK: `deviceSigningRollout.coverage.test.ts` keeps the
 * `ProvisionSigningKey` target in shared hooks and the Settings entry, never in a screen.
 */
export function useSecureSigningOfferOnLaunch(): void {
	const navigation = useNavigation<NavigationProp>();

	useEffect(() => {
		let cancelled = false;
		// shouldOfferSecureSigning never rejects (a read failure answers false).
		shouldOfferSecureSigning().then((offer) => {
			if (offer && !cancelled) navigation.navigate("SecureSigningOffer");
		});
		return () => {
			cancelled = true;
		};
		// Mount-only: one check per launch.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);
}

export interface SecureSigningOfferActions {
	/**
	 * Start the existing first-run setup (ProvisionSigningKeyScreen) right away. It REPLACES the
	 * offer, so the setup screen's Continue/Back lands on the app, not on the offer again.
	 */
	setUp: () => void;
	/** Dismiss for good; the mid-flow routing and Settings > Secure Signing still cover it later. */
	notNow: () => Promise<void>;
}

export function useSecureSigningOfferActions(): SecureSigningOfferActions {
	const navigation = useNavigation<NavigationProp>();

	const setUp = useCallback(() => {
		const params = { reason: "first-run" as const, autoStart: true };
		if (navigation.replace) {
			navigation.replace("ProvisionSigningKey", params);
		} else {
			navigation.navigate("ProvisionSigningKey", params);
		}
	}, [navigation]);

	const notNow = useCallback(async () => {
		await recordSecureSigningOfferDismissed("not-now");
		navigation.goBack();
	}, [navigation]);

	return { setUp, notNow };
}
