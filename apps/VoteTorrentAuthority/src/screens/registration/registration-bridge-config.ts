/**
 * registration-bridge-config.ts — Phase 62 Plan 25 (D-29). Read/save of the Authority's
 * registration REST bridge URL, mirroring `officer-intake-key.ts`'s never-throw model pattern
 * field for field.
 *
 * D-29: the URL lives in the signed, replicated `AuthorityIntakePolicy` — every officer device
 * and the Voter (62-22) read the SAME value through `IntakeEngine.readIntakePolicy`. There is no
 * local, device-only configuration of any kind.
 *
 * Above a `'vrg'` threshold of 1 the save is a PROPOSAL: `setIntakePolicy` returns the policy
 * still in force with `pendingProposal` set, and the other vrg officers get a task to sign it. This
 * module reports that as `'co-sign-required'` with the config still in force (the old URL) — a
 * TERMINAL outcome for the mount, so the UI never stacks a second proposal on the first.
 *
 * The stored URL is world-readable (CLASS.PUBLIC, 62-01) — it is a sync endpoint, not a secret.
 *
 * This module never clears the saved URL: the 62-UI-SPEC defines no "clear bridge URL" action, so
 * an officer currently cannot turn the REST bridge back off from the app once a URL is saved. That
 * gap is recorded in this plan's SUMMARY as an open question, not solved here.
 *
 * No signer resolution happens in this file — the hosting screen resolves the device signer, so a
 * resolution failure routes through its own `useDeviceSigningErrorHandler`. No `console.`. Error
 * codes are read STRUCTURALLY (`name === 'IntakeError'` and a string `code`), never with
 * `instanceof` (Metro can duplicate a class across bundle chunks, breaking `instanceof` checks).
 */
//
// The bodies live in @votetorrent/workflows/authority (registration-bridge.ts), verbatim, so the vt CLI's
// bridge-config and set-bridge-url verbs read and save exactly as this card does.
export {
	isSaveableBridgeUrl,
	readRegistrationBridgeConfig,
	saveRegistrationBridgeUrl,
	type RegistrationBridgeConfig,
	type RegistrationBridgeConfigDeps,
	type RegistrationBridgeSaveOutcome,
} from "@votetorrent/workflows/authority";
