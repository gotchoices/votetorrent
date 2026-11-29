/**
 * continuity.ts — Phase 62 Plan 28 (D-40/D-41/D-43/D-45). The Voter-side continuity seam: code
 * availability/minting, the identity-fallback field builder, re-association request submission,
 * the challenge-advance driver, resume-from-replicated-rows, and the old device's own retirement
 * read.
 *
 * D-40 (re-associate, never export): no function in this module reads, holds, logs or exports a
 * private key. Every signature is produced through an injected callback
 * (`createDeviceSigner`/`AttestationProducer.signDeviceKeyDigest`) — never a raw key. The
 * secp256k1 identity key is read ONLY as a public key (`getOrCreateDeviceUser(...).activeKeys[0].key`)
 * for comparison against `getRegistrationCodeHolderKey`.
 *
 * D-45 (code, never persisted): `resolveRegistrationCodeAvailability` re-derives the code fresh on
 * every call (59 D-23) — nothing here is cached. No registrantId, device key or rejection reason
 * ever leaves this module in a `RegistrationCodeAvailability` result; a caught failure logs a fixed
 * string, never the error's own message/code/id (same disclosure posture as
 * `classifyAttestationFailure`/`registration-status.ts`).
 *
 * D-41 (retirement): `resolveDeviceRetired` is a pure read of the replicated `AssociationDecision`
 * table through `IReassociationEngine.getDeviceRetirement` — it has no write path and fails open
 * (`false`) on any read error, matching `registration-status.ts`'s established disclosure/fail-open
 * posture.
 *
 * D-43 (restart): this module has no restart-specific surface — the restart branch
 * (`ContinueOnAnotherDeviceScreen`) is pure navigation (into `DeviceAttestation`, the ordinary
 * first-time flow) and submits nothing, so there is nothing to drive from here.
 *
 * Gate discipline: this module never uses the substrings `register(` or `associate(`
 * (no-vrg-ceremony.gate.test.ts) — every mutating call below goes through
 * `VoterRequestTransports`' `submitRequest`/`submitAttestation`, never a direct engine write. It
 * never imports AsyncStorage.
 */
//
// The workflow bodies live in @votetorrent/workflows/voter (continuity.ts). This file keeps the exported
// names and signatures the screens and tests use, and passes the phone's platform pieces in: the device
// signer, the device user (identity public key, key state), the attestation-failure classifier and the
// P2P transport lookup.
import {
	advanceReassociation as advanceReassociationShared,
	buildIdentityFallbackFields,
	buildReassociationRequestInit,
	mintRegistrationCodeForSubmit,
	reassociationExtrasFor,
	REASSOCIATION_MAX_POLL_ROUNDS,
	resolveDeviceRetired as resolveDeviceRetiredShared,
	resolveReassociationResume as resolveReassociationResumeShared,
	resolveRegistrationCodeAvailability as resolveRegistrationCodeAvailabilityShared,
	submitReassociationRequest as submitReassociationRequestShared,
	type ContinuityDeps as SharedContinuityDeps,
	type IdentityFallbackInput,
	type ReassociationCeremonyDeps,
	type ReassociationEvidenceInput,
	type ReassociationProgress,
	type ReassociationResume,
	type RegistrationCodeAvailability,
} from '@votetorrent/workflows/voter';
import {resolveVoterRequestTransports} from '../screens/registration/attach-voter-request-transport';
import type {VoterRequestTransportDeps, VoterRequestTransports} from '../screens/registration/attach-voter-request-transport';
import {createDeviceSigner} from './device-signer';
import {getDeviceIdentityKeyState, getOrCreateDeviceUser} from './device-user';
import type {DeviceIdentityKeyState} from './device-user';
import {isDeviceKeyAbsent} from './attestation-failure';

export {
	buildIdentityFallbackFields,
	buildReassociationRequestInit,
	mintRegistrationCodeForSubmit,
	reassociationExtrasFor,
	REASSOCIATION_MAX_POLL_ROUNDS,
};
export type {
	IdentityFallbackInput,
	ReassociationCeremonyDeps,
	ReassociationEvidenceInput,
	ReassociationProgress,
	ReassociationResume,
	RegistrationCodeAvailability,
};

export interface ContinuityDeps {
	/** `useVoterApp()`'s own composition-root read. */
	getEngine: <T>(engineName: string, initParams?: unknown) => Promise<T>;
	/** READ-ONLY current P-256 device-key lookup — pass `() => resolveAttestationProducer().getCurrentDeviceKey()`.
	 * Never `provisionDeviceKey`: on Android that mints a NEW key on every call (63-18). */
	getCurrentDeviceKey: () => Promise<{publicKey: string}>;
	/** Defaults to `resolveVoterRequestTransports` — injected so every branch is testable without
	 * the real P2P/strand transport source (D-28/D-32). */
	resolveTransports?: (deps: VoterRequestTransportDeps) => Promise<VoterRequestTransports | undefined>;
}

const shared = (deps: ContinuityDeps): SharedContinuityDeps => ({
	getEngine: deps.getEngine,
	getCurrentDeviceKey: deps.getCurrentDeviceKey,
	resolveTransports: deps.resolveTransports ?? resolveVoterRequestTransports,
});

/** D-45: see the shared body. The identity key is `activeKeys[0]` of the 'Device User'; the code is derived with its signer. */
export function resolveRegistrationCodeAvailability(deps: ContinuityDeps): Promise<RegistrationCodeAvailability> {
	return resolveRegistrationCodeAvailabilityShared({
		...shared(deps),
		getIdentityKey: async () => (await getOrCreateDeviceUser('Device User')).activeKeys[0]!.key,
		createIdentitySigner: () => createDeviceSigner('Device User'),
		isDeviceKeyAbsent,
		warn: (message) => console.warn(message),
	});
}

export function submitReassociationRequest(
	deps: ReassociationCeremonyDeps,
	init: Parameters<typeof submitReassociationRequestShared>[1],
	evidence: ReassociationEvidenceInput,
): Promise<string> {
	return submitReassociationRequestShared(deps, init, evidence);
}

export function advanceReassociation(deps: ReassociationCeremonyDeps, requestId: string, answered: boolean): Promise<ReassociationProgress> {
	return advanceReassociationShared(deps, requestId, answered);
}

export function resolveReassociationResume(deps: ContinuityDeps): Promise<ReassociationResume> {
	return resolveReassociationResumeShared(shared(deps));
}

/** D-41: fail-open retirement read; the key state defaults to the device-user store's own read. */
export function resolveDeviceRetired(
	deps: Pick<ContinuityDeps, 'getEngine' | 'getCurrentDeviceKey'> & {
		identityKeyState?: () => Promise<DeviceIdentityKeyState>;
	},
): Promise<boolean> {
	return resolveDeviceRetiredShared({
		getEngine: deps.getEngine,
		getCurrentDeviceKey: deps.getCurrentDeviceKey,
		identityKeyState: deps.identityKeyState ?? getDeviceIdentityKeyState,
	});
}
