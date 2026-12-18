/**
 * RegistrationIntakeHost — brings voters' registration and association requests into the officer's
 * inbox as they arrive, with no tap on Bulk Import / Sync (engines/registration-auto-intake.ts). It asks
 * for an intake pass when a network opens and when a staged row changes on the open network, whether
 * this phone wrote it or it replicated in from a voter. Mounted once under AppProvider in App.tsx;
 * renders nothing.
 *
 * It never signs and never prompts, and it takes no background hold (no notification): it runs while
 * the app runs. The hub's backstop re-checks every few minutes in case a change event was missed.
 */
import { useEffect } from "react";
import { useApp } from "../providers/AppProvider";
import { strandChanges } from "../engines/strand-changes";
import { officerAuthoritiesWithScope } from "../engines/authority-presence";
import { createAutoIntakeRunner } from "../engines/registration-auto-intake";
import { readOfficerIntakeKeyState } from "../screens/registration/officer-intake-key";
import { resolveSyncBinding } from "../screens/registration/bulk-import-sync-model";
import { diagnosticTrace } from "../utils/diagnosticTrace";

/** Where voters' sealed requests and attestations land before an officer's phone imports them. */
export const STAGING_TABLES = [
	"Registration.RegistrationRequestStaging",
	"Registration.AssociationRequestStaging",
	"Registration.AssociationAttestationStaging",
];

/** A missed change event is still noticed within this long. Each pass decrypts every staged row, so not every minute. */
export const AUTO_INTAKE_BACKSTOP_MS = 5 * 60_000;

export function RegistrationIntakeHost() {
	const { getEngine, hasNetwork, resolveDeviceSigner } = useApp();

	useEffect(() => {
		if (!hasNetwork) return;
		const runner = createAutoIntakeRunner({
			listAuthorities: () => officerAuthoritiesWithScope(getEngine, "vrg"),
			readIntakeKeyState: (authorityId) =>
				readOfficerIntakeKeyState({ getEngine, createSigner: resolveDeviceSigner }, authorityId),
			resolveIntake: () => {
				const binding = resolveSyncBinding("peer");
				const intakeOnly = binding?.intakeOnly;
				return intakeOnly ? (context) => intakeOnly(context) : undefined;
			},
			trace: diagnosticTrace,
		});
		void runner.request();
		const unsubscribe = strandChanges.subscribe(STAGING_TABLES, () => runner.request(), {
			label: "registration-auto-intake",
			backstopMs: AUTO_INTAKE_BACKSTOP_MS,
		});
		return () => {
			unsubscribe();
			runner.stop();
		};
	}, [getEngine, hasNetwork, resolveDeviceSigner]);

	return null;
}
