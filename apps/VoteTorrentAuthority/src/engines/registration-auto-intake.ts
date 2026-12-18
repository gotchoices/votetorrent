/**
 * registration-auto-intake.ts — brings voters' staged registration and association requests into this
 * phone's inbox without a tap. `RegistrationIntakeHost` asks for a pass when a network opens and when a
 * staged row arrives; a pass walks the authorities where this phone's officer holds 'vrg' and, for each
 * one where encrypted intake is enabled, runs the peer binding's `intakeOnly`.
 *
 * Never signs and never prompts: `intakeOnly` imports only, with a signer that throws, and
 * `readIntakeKeyState` never calls its signer. Everything that signs (decision publishing, association
 * challenges, device changes) stays on the officer's own sync (`RegistrationInboxScreen`'s signing card
 * and the Bulk Import / Sync screen).
 *
 * One pass at a time: a request while a pass runs asks for exactly one more pass after it, so a burst of
 * arriving rows costs at most two passes. Pure: no React and no native import.
 */
import { diagnosticErrorToken } from '../utils/diagnosticErrorToken';
import type { OfficerAuthority } from './authority-presence';
import type { OfficerIntakeKeyState } from '../screens/registration/officer-intake-key';
import type { SyncBindingContext, TransportSyncReport } from '../screens/registration/bulk-import-sync-model';

export interface AutoIntakeDeps {
	/** Authorities where this phone's officer holds 'vrg'. May throw: the pass then does nothing. */
	listAuthorities: () => Promise<OfficerAuthority[]>;
	/** The officer's intake-key state for one authority. Never throws (`'unavailable'` on failure). */
	readIntakeKeyState: (authorityId: string) => Promise<OfficerIntakeKeyState>;
	/** The peer binding's no-signing intake, or `undefined` while none is attached. */
	resolveIntake: () => ((context: SyncBindingContext) => Promise<TransportSyncReport>) | undefined;
	/** One diagnostic line per authority pass: counts and closed error tokens only, never an id or error text. */
	trace?: (line: string) => void;
}

export interface AutoIntakeRunner {
	/** Starts a pass, or while one runs, asks for one more after it. Resolves when the passes settle; never rejects. */
	request(): Promise<void>;
	/** No pass starts after this; a pass in progress stops before its next authority. */
	stop(): void;
}

function intakeEnabled(state: OfficerIntakeKeyState): boolean {
	return state === 'enabled' || state === 'enabled-contested';
}

export function createAutoIntakeRunner(deps: AutoIntakeDeps): AutoIntakeRunner {
	let running: Promise<void> | undefined;
	let again = false;
	let stopped = false;

	async function pass(): Promise<void> {
		const intake = deps.resolveIntake();
		if (!intake) return;
		let authorities: OfficerAuthority[];
		try {
			authorities = await deps.listAuthorities();
		} catch {
			return;
		}
		for (const authority of authorities) {
			if (stopped) return;
			if (!intakeEnabled(await deps.readIntakeKeyState(authority.id))) continue;
			try {
				const report = await intake({ authorityId: authority.id });
				deps.trace?.(
					`[auto-intake] imported=${report.imported} pending=${report.pending} failed=${report.errorItemIds.length}`,
				);
			} catch (err) {
				deps.trace?.(`[auto-intake] pass failed (${diagnosticErrorToken(err)})`);
			}
		}
	}

	function request(): Promise<void> {
		if (stopped) return Promise.resolve();
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			try {
				do {
					again = false;
					await pass();
				} while (again && !stopped);
			} catch {
				// A pass never rejects to its caller: the next staged row asks again.
			} finally {
				running = undefined;
			}
		})();
		return running;
	}

	return {
		request,
		stop: () => {
			stopped = true;
		},
	};
}
