/**
 * The app-level key-generation runner: it drives this phone's seats without the Keyholder page, stops on
 * terminal states and after a declined prompt, runs one loop however many triggers arrive, holds
 * background work only while a seat is active, looks for seats without prompting (and without an engine
 * read when the phone has no keyholder identity), and waits while a full-screen modal is up.
 */
import type { KeyholderDkgDriverOutcome } from '../../screens/keyholder/keyholder-dkg-driver';
import { DKG_IDLE_POLL_INTERVAL_MS, DKG_POLL_INTERVAL_MS } from '../../screens/keyholder/keyholder-dkg-poll';
import { createKeyholderDkgRunner, dkgTraceLine, listLocalKeyholderSeats, type KeyholderSeat } from '../keyholder-dkg-runner';
import { __resetPromptBlockersForTests, blockRunnerPrompts, waitUntilRunnerMayPrompt } from '../prompt-blockers';

const mockIdentities: Array<{ userId: string }> = [];
jest.mock('../keyholder-identity', () => ({
	...jest.requireActual('../keyholder-identity'),
	listKeyholderIdentities: async () => mockIdentities,
}));
const mockHasSecret = jest.fn(async (_alias: string) => true);
jest.mock('../keyholder-vault', () => ({
	resolveKeyholderKeyVault: () => ({ hasSecret: (alias: string) => mockHasSecret(alias) }),
}));

const inProgress: KeyholderDkgDriverOutcome = { status: { phase: 'in-progress', self: { isDisqualified: false } } as never, advanced: true, actions: [] };
const complete: KeyholderDkgDriverOutcome = { status: { phase: 'complete', self: { isDisqualified: false } } as never, advanced: true, actions: [] };
const failed: KeyholderDkgDriverOutcome = { status: { phase: 'failed', self: { isDisqualified: false } } as never, advanced: false, actions: [] };
const declined: KeyholderDkgDriverOutcome = { ...inProgress, advanced: false, error: { code: 'auth-denied', authDenied: true } };

const getEngine = (async () => undefined) as never;

function setup(seats: KeyholderSeat[] = [{ electionId: 'e1', userId: 'u1', revision: 1 }]) {
	const drive = jest.fn(async (_seat: KeyholderSeat): Promise<KeyholderDkgDriverOutcome> => inProgress);
	const listSeats = jest.fn(async () => seats);
	const held: number[] = [];
	const hold = jest.fn(() => {
		held.push(1);
		return () => {
			held.pop();
		};
	});
	const runner = createKeyholderDkgRunner({ drive, listSeats, hold, mayDrive: waitUntilRunnerMayPrompt, intervalMs: DKG_POLL_INTERVAL_MS });
	runner.setGetEngine(getEngine);
	return { runner, drive, listSeats, held, hold };
}

async function flush() {
	for (let i = 0; i < 25; i++) await Promise.resolve();
}

async function interval(n = 1) {
	for (let i = 0; i < n; i++) {
		jest.advanceTimersByTime(DKG_POLL_INTERVAL_MS);
		await flush();
	}
}

beforeEach(() => {
	jest.useFakeTimers();
	mockIdentities.length = 0;
	mockHasSecret.mockClear();
	mockHasSecret.mockImplementation(async () => true);
	__resetPromptBlockersForTests();
});

afterEach(() => {
	jest.useRealTimers();
});

describe('keyholder key-generation runner', () => {
	it('drives this phone\'s seat with no page mounted, every interval, while holding background work', async () => {
		const { runner, drive, held } = setup();
		await runner.discover();
		await flush();
		expect(drive).toHaveBeenCalledTimes(1);
		expect(drive.mock.calls[0]![0]).toMatchObject({ electionId: 'e1', userId: 'u1' });
		expect(held).toHaveLength(1);
		await interval(2);
		expect(drive).toHaveBeenCalledTimes(3);
		expect(runner.view('e1', 'u1')).toMatchObject({ rowState: 'inProgress', running: true });
		runner.shutdown();
		expect(held).toHaveLength(0);
	});

	it.each([
		['complete', complete, 'complete'],
		['failed', failed, 'failed'],
	])('stops on %s and lets go of the hold', async (_name, outcome, rowState) => {
		const { runner, drive, held } = setup();
		drive.mockResolvedValueOnce(inProgress).mockResolvedValue(outcome);
		await runner.discover();
		await flush();
		await interval();
		expect(drive).toHaveBeenCalledTimes(2);
		expect(runner.view('e1', 'u1')).toMatchObject({ rowState, running: false });
		expect(held).toHaveLength(0);
		await interval(3);
		expect(drive).toHaveBeenCalledTimes(2);
		// A later discovery of the same seat on the same revision does not start it again.
		await runner.discover();
		await flush();
		expect(drive).toHaveBeenCalledTimes(2);
	});

	it('a declined prompt stops the seat; discovery keeps it stopped, resume (the page or Tasks opening) wakes it', async () => {
		const { runner, drive, held } = setup();
		drive.mockResolvedValueOnce(declined).mockResolvedValue(inProgress);
		await runner.discover();
		await flush();
		expect(runner.view('e1', 'u1')).toMatchObject({ running: false, error: { authDenied: true } });
		expect(held).toHaveLength(0);
		await interval(2);
		await runner.discover();
		await flush();
		expect(drive).toHaveBeenCalledTimes(1);
		await runner.resume();
		await flush();
		expect(drive).toHaveBeenCalledTimes(2);
		expect(held).toHaveLength(1);
		runner.shutdown();
	});

	it('a resume asked for before the page\'s own drive is declined does not prompt again for that opening', async () => {
		const { runner, drive, listSeats } = setup();
		let finishDrive!: (o: KeyholderDkgDriverOutcome) => void;
		drive.mockImplementationOnce(() => new Promise((r) => (finishDrive = r)));
		// The page opens: it resumes (seat lookup still running) and watches its seat (drive running).
		let finishLookup!: (seats: KeyholderSeat[]) => void;
		listSeats.mockImplementationOnce(() => new Promise((r) => (finishLookup = r)));
		const resumed = runner.resume();
		const unwatch = runner.watch('e1', 'u1');
		await flush();
		// The keyholder declines the page's prompt, and only then does the lookup finish.
		finishDrive(declined);
		await flush();
		finishLookup([{ electionId: 'e1', userId: 'u1', revision: 1 }]);
		await resumed;
		await flush();
		expect(drive).toHaveBeenCalledTimes(1);
		expect(runner.view('e1', 'u1')).toMatchObject({ running: false });
		unwatch();
	});

	it('runs one loop: the page watching the same seat and repeated triggers never drive it twice at once', async () => {
		const { runner, drive } = setup();
		let finishDrive!: (o: KeyholderDkgDriverOutcome) => void;
		drive.mockImplementationOnce(() => new Promise((r) => (finishDrive = r)));
		await runner.discover();
		const unwatchA = runner.watch('e1', 'u1');
		const unwatchB = runner.watch('e1', 'u1');
		await interval(3);
		expect(drive).toHaveBeenCalledTimes(1);
		finishDrive(inProgress);
		await flush();
		// The watch asked for a fresh drive while the first ran: exactly one more, then one per interval.
		expect(drive).toHaveBeenCalledTimes(2);
		await interval();
		expect(drive).toHaveBeenCalledTimes(3);
		unwatchA();
		unwatchB();
		runner.shutdown();
	});

	it('a seat this phone does not hold runs only while the page watches it, then lets go of the hold', async () => {
		const { runner, drive, held } = setup([]);
		const unwatch = runner.watch('e1', 'someone-else');
		await flush();
		expect(drive).toHaveBeenCalledTimes(1);
		expect(held).toHaveLength(1);
		unwatch();
		expect(held).toHaveLength(0);
		await interval(2);
		expect(drive).toHaveBeenCalledTimes(1);
	});

	it('nothing to do: no drive, no hold, no timer', async () => {
		const { runner, drive, held, hold } = setup([]);
		await runner.discover();
		await interval(3);
		expect(drive).not.toHaveBeenCalled();
		expect(hold).not.toHaveBeenCalled();
		expect(held).toHaveLength(0);
	});

	it('a new revision of a finished seat runs key generation again', async () => {
		const seats: KeyholderSeat[] = [{ electionId: 'e1', userId: 'u1', revision: 1 }];
		const { runner, drive, listSeats } = setup(seats);
		drive.mockResolvedValueOnce(complete).mockResolvedValue(inProgress);
		await runner.discover();
		await flush();
		expect(runner.view('e1', 'u1')?.running).toBe(false);
		listSeats.mockResolvedValue([{ electionId: 'e1', userId: 'u1', revision: 2 }]);
		await runner.discover();
		await flush();
		expect(drive).toHaveBeenCalledTimes(2);
		expect(runner.view('e1', 'u1')).toMatchObject({ rowState: 'inProgress', running: true });
		runner.shutdown();
	});

	it('waits while a full-screen modal is up, then drives', async () => {
		const { runner, drive } = setup();
		const release = blockRunnerPrompts();
		await runner.discover();
		await flush();
		expect(drive).not.toHaveBeenCalled();
		release();
		await flush();
		expect(drive).toHaveBeenCalledTimes(1);
		runner.shutdown();
	});

	it('a drive that throws or answers nothing is shown as a failure and the seat keeps checking', async () => {
		const { runner, drive } = setup();
		drive.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'peer-unavailable' })).mockResolvedValueOnce(undefined as never);
		await runner.discover();
		await flush();
		expect(runner.view('e1', 'u1')).toMatchObject({ rowState: null, error: { code: 'peer-unavailable' }, running: true });
		await interval();
		expect(runner.view('e1', 'u1')).toMatchObject({ error: { code: 'unknown' }, running: true });
		runner.shutdown();
	});
});

// 2026-12-07, Redmi 8: a 2-of-2 seat sat at "Waiting for other keyholders to join" while the runner
// re-read the full key-generation status every 10 s, slowing every screen; and nothing in the device log
// said why it waited.
const waiting: KeyholderDkgDriverOutcome = {
	status: {
		phase: 'blocked', blockedReason: 'pending-invites', threshold: 2, liveRoster: ['u1', 'u2'], roster: [], awaitingUserIds: [],
		currentAttempt: null, currentRound: null, self: { userId: 'u1', isParticipant: false, isDisqualified: false, hasShare: false },
	} as never,
	advanced: false,
	actions: [],
};

describe('keyholder key-generation runner while a seat only waits on others', () => {
	function setupIdle() {
		const drive = jest.fn(async (_seat: KeyholderSeat): Promise<KeyholderDkgDriverOutcome> => waiting);
		const lines: string[] = [];
		const runner = createKeyholderDkgRunner({
			drive,
			listSeats: jest.fn(async () => [{ electionId: 'e1', userId: 'u1', revision: 1 }]),
			hold: () => () => undefined,
			mayDrive: waitUntilRunnerMayPrompt,
			intervalMs: DKG_POLL_INTERVAL_MS,
			idleIntervalMs: DKG_IDLE_POLL_INTERVAL_MS,
			trace: (line) => lines.push(line),
		});
		runner.setGetEngine(getEngine);
		return { runner, drive, lines };
	}

	async function advance(ms: number) {
		jest.advanceTimersByTime(ms);
		await flush();
	}

	it('re-checks at the idle interval, and at the normal one again once a round runs', async () => {
		const { runner, drive } = setupIdle();
		await runner.discover();
		await flush();
		expect(drive).toHaveBeenCalledTimes(1);
		expect(runner.view('e1', 'u1')).toMatchObject({ rowState: 'pending', running: true });

		await advance(DKG_IDLE_POLL_INTERVAL_MS - 1);
		expect(drive).toHaveBeenCalledTimes(1);
		await advance(1);
		expect(drive).toHaveBeenCalledTimes(2);

		drive.mockResolvedValue(inProgress);
		await advance(DKG_IDLE_POLL_INTERVAL_MS);
		expect(drive).toHaveBeenCalledTimes(3);
		expect(runner.view('e1', 'u1')).toMatchObject({ rowState: 'inProgress' });
		await advance(DKG_POLL_INTERVAL_MS);
		expect(drive).toHaveBeenCalledTimes(4);
		runner.shutdown();
	});

	it('a key-generation table change re-checks at once; with no active seat it does nothing', async () => {
		const { runner, drive } = setupIdle();
		await runner.nudge();
		expect(drive).not.toHaveBeenCalled();

		await runner.discover();
		await flush();
		expect(drive).toHaveBeenCalledTimes(1);
		await runner.nudge();
		await flush();
		expect(drive).toHaveBeenCalledTimes(2);
		runner.shutdown();
	});

	it('logs why the seat waits, with counts and no ids', async () => {
		const { runner, lines } = setupIdle();
		await runner.discover();
		await flush();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/^\[dkg\] drive state=pending phase=blocked reason=pending-invites threshold=2 seated=2 roster=0 awaiting=0 attempt=- round=- self=observer advanced=false actions=0 error=none ms=\d+$/);
		expect(lines[0]).not.toContain('u1');
		expect(lines[0]).not.toContain('e1');
		runner.shutdown();
	});

	it('the line for an unreadable status says so', () => {
		const line = dkgTraceLine({ status: null, advanced: false, actions: [], error: { code: 'peer-unavailable', authDenied: false } }, null, 12);
		expect(line).toBe('[dkg] drive state=none phase=unknown reason=- threshold=? seated=? roster=? awaiting=? attempt=- round=- self=none advanced=false actions=0 error=peer-unavailable ms=12');
	});

	it('an unknown failure names its error class (device run 2026-12-10: two drives ended error=unknown)', () => {
		const line = dkgTraceLine({ status: null, advanced: false, actions: [], error: { code: 'unknown', authDenied: false, errorClass: 'PromiseShortfallError' } }, null, 7);
		expect(line).toContain(' error=unknown errorClass=PromiseShortfallError ms=7');
	});
});

describe('listLocalKeyholderSeats (discovery never prompts)', () => {
	it('a phone with no keyholder identity makes no engine read', async () => {
		const engine = jest.fn();
		expect(await listLocalKeyholderSeats(engine as never)).toEqual([]);
		expect(engine).not.toHaveBeenCalled();
		expect(mockHasSecret).not.toHaveBeenCalled();
	});

	it('identities without their signing key on this phone make no engine read', async () => {
		mockIdentities.push({ userId: 'u1' });
		mockHasSecret.mockImplementation(async () => false);
		const engine = jest.fn();
		expect(await listLocalKeyholderSeats(engine as never)).toEqual([]);
		expect(engine).not.toHaveBeenCalled();
	});

	it('asks the engine for the seats of the identities whose key is here (hasSecret only)', async () => {
		mockIdentities.push({ userId: 'u1' }, { userId: 'u2' });
		mockHasSecret.mockImplementation(async (alias: string) => alias.includes('u1'));
		const listKeyholderSeats = jest.fn(async (ids: readonly string[]) => ids.map((userId) => ({ electionId: 'e1', revision: 3, userId })));
		const engine = jest.fn(async () => ({ listKeyholderSeats }));
		expect(await listLocalKeyholderSeats(engine as never)).toEqual([{ electionId: 'e1', revision: 3, userId: 'u1' }]);
		expect(engine).toHaveBeenCalledWith('keyholderDkg');
		expect(listKeyholderSeats).toHaveBeenCalledWith(['u1']);
	});
});
