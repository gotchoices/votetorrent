/**
 * registration-intent.ts — which registration the form flow is for, set by the entry point and read by
 * the Confirmation screen when it mounts:
 *  - 'new': Register now / Register again, through DeviceAttestation (which sets it on focus, so every
 *    way into a fresh registration, Continue on another device's included, says so);
 *  - 'update': Update registration on the registered card, straight to the form.
 * Update mode never runs the registration ceremony, which would replace this phone's voting key and
 * mint a second registrant: Confirmation runs the runner's update session instead (the same registrant,
 * the current key, the new details for the office to approve; ConfirmationScreen.tsx).
 *
 * A plain module value (no imports, no React), so any screen can set it without a provider.
 */
export type RegistrationIntent = 'new' | 'update';

let intent: RegistrationIntent = 'new';

export function setRegistrationIntent(next: RegistrationIntent): void {
	intent = next;
}

export function getRegistrationIntent(): RegistrationIntent {
	return intent;
}
