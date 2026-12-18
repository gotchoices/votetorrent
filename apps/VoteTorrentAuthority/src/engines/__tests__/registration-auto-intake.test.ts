/**
 * registration-auto-intake.ts — the runner behind RegistrationIntakeHost: which authorities a pass
 * covers, one pass at a time with at most one queued behind it, and never rejecting.
 */
import { createAutoIntakeRunner, type AutoIntakeDeps } from '../registration-auto-intake';
import type { OfficerIntakeKeyState } from '../../screens/registration/officer-intake-key';

const okReport = { syncedAt: 't', imported: 1, pending: 0, errorItemIds: [] as string[] };

function deps(overrides: Partial<AutoIntakeDeps> = {}, states: Record<string, OfficerIntakeKeyState> = {}) {
	const intake = jest.fn(async (_c: { authorityId?: string }) => okReport);
	const d: AutoIntakeDeps = {
		listAuthorities: jest.fn(async () => [
			{ id: 'a-enabled', name: 'A' },
			{ id: 'a-contested', name: 'B' },
			{ id: 'a-off', name: 'C' },
			{ id: 'a-unavailable', name: 'D' },
		]),
		readIntakeKeyState: jest.fn(async (id: string) =>
			states[id] ?? (({ 'a-enabled': 'enabled', 'a-contested': 'enabled-contested', 'a-off': 'not-enabled', 'a-unavailable': 'unavailable' }) as Record<string, OfficerIntakeKeyState>)[id]!,
		),
		resolveIntake: () => intake,
		...overrides,
	};
	return { d, intake };
}

describe('registration auto-intake runner', () => {
	it('R1 a pass runs the intake for each authority with encrypted intake enabled, and only those', async () => {
		const { d, intake } = deps();
		await createAutoIntakeRunner(d).request();
		expect(intake.mock.calls.map((c) => c[0].authorityId)).toEqual(['a-enabled', 'a-contested']);
	});

	it('R2 a burst of requests while a pass runs costs exactly one more pass', async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const { d, intake } = deps({
			listAuthorities: jest.fn(async () => {
				await gate;
				return [{ id: 'a-enabled', name: 'A' }];
			}),
		});
		const runner = createAutoIntakeRunner(d);
		const first = runner.request();
		void runner.request();
		void runner.request();
		void runner.request();
		release();
		await first;
		expect(d.listAuthorities).toHaveBeenCalledTimes(2);
		expect(intake).toHaveBeenCalledTimes(2);
	});

	it('R3 failures never reject: a failing roster read, a failing intake', async () => {
		const failing = deps({ listAuthorities: jest.fn(async () => Promise.reject(new Error('roster'))) });
		await expect(createAutoIntakeRunner(failing.d).request()).resolves.toBeUndefined();
		expect(failing.intake).not.toHaveBeenCalled();

		const trace = jest.fn();
		const intake = jest.fn(async () => Promise.reject(new TypeError('strand')));
		const { d } = deps({ resolveIntake: () => intake, trace });
		await expect(createAutoIntakeRunner(d).request()).resolves.toBeUndefined();
		expect(intake).toHaveBeenCalledTimes(2);
		// The trace carries the error class only, never its message or an authority id.
		expect(trace).toHaveBeenCalledWith('[auto-intake] pass failed (TypeError)');
		expect(trace.mock.calls.flat().join(' ')).not.toMatch(/strand|a-enabled/);
	});

	it('R3b a failure the network caused says so in fixed words, never the error text', async () => {
		const trace = jest.fn();
		const intake = jest
			.fn()
			.mockRejectedValueOnce(new Error('Block blk-SECRET is unavailable (cohort-unreachable)'))
			.mockRejectedValueOnce(new Error('read of a-enabled timed out after 30000 ms', { cause: new Error('Missing block blk-SECRET') }));
		const { d } = deps({ resolveIntake: () => intake, trace });
		await createAutoIntakeRunner(d).request();
		expect(trace).toHaveBeenCalledWith('[auto-intake] pass failed (peer:cohort-unreachable)');
		expect(trace).toHaveBeenCalledWith('[auto-intake] pass failed (Error/timeout<-Error/missing-block)');
		expect(trace.mock.calls.flat().join(' ')).not.toMatch(/SECRET|a-enabled|30000/);
	});

	it('R4 with no peer binding attached a pass reads nothing', async () => {
		const { d } = deps({ resolveIntake: () => undefined });
		await createAutoIntakeRunner(d).request();
		expect(d.listAuthorities).not.toHaveBeenCalled();
	});

	it('R5 after stop no pass starts, and a running pass stops before its next authority', async () => {
		const { d, intake } = deps();
		const runner = createAutoIntakeRunner(d);
		(d.readIntakeKeyState as jest.Mock).mockImplementationOnce(async () => {
			runner.stop();
			return 'enabled';
		});
		await runner.request();
		expect(intake).toHaveBeenCalledTimes(1);
		await runner.request();
		expect(intake).toHaveBeenCalledTimes(1);
	});
});
