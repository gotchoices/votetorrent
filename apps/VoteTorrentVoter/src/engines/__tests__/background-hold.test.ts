/**
 * The shared background hold (@votetorrent/attestation-native background-hold.ts): counted by reason,
 * Android runs the foreground service while anything holds it and re-posts the notification for the
 * newest reason, iOS brackets the work with one background task, a prompt in the background waits for
 * the app to come back, and a refused start is retried when the app is opened.
 */
import {AppState, PermissionsAndroid, Platform} from 'react-native';
import {
	__resetBackgroundHoldForTests,
	awaitForegroundForPrompt,
	backgroundHoldState,
	backgroundKeepAliveTask,
	configureBackgroundHold,
	flushBackgroundHold,
	holdBackground,
	isAppInForeground,
	postAppNotice,
	requestBackgroundNotificationPermission,
	runPromptStep,
	withBackgroundHold,
	withPromptLock,
	type BackgroundNotice,
} from '@votetorrent/attestation-native';

function fakeAndroid() {
	let alive = false;
	return {
		start: jest.fn(async (_notice: BackgroundNotice) => {
			alive = true;
			return true;
		}),
		stop: jest.fn(async () => {
			alive = false;
			return true;
		}),
		isRunning: jest.fn(async () => alive),
		kill() {
			alive = false;
		},
	};
}

function fakeIos() {
	let next = 1;
	const live = new Set<number>();
	return {
		live,
		begin: jest.fn(async (_name: string) => {
			const id = next++;
			live.add(id);
			return id;
		}),
		end: jest.fn(async (id: number) => {
			live.delete(id);
			return true;
		}),
	};
}

const COPY = {
	noticeFor: (reason: string) => ({channelName: 'Work', title: `title ${reason}`, text: 'text'}),
	approvalNotice: () => ({channelName: 'Work', title: 'Open the app to approve', text: 'approve'}),
};

let listeners: Array<(state: string) => void> = [];
let currentState = 'active';

beforeEach(() => {
	listeners = [];
	currentState = 'active';
	jest.spyOn(AppState, 'addEventListener').mockImplementation(((_type: string, listener: (state: string) => void) => {
		listeners.push(listener);
		return {remove: () => (listeners = listeners.filter(l => l !== listener))};
	}) as unknown as typeof AppState.addEventListener);
	Object.defineProperty(AppState, 'currentState', {configurable: true, get: () => currentState});
});

afterEach(() => {
	__resetBackgroundHoldForTests(undefined);
	jest.restoreAllMocks();
});

function emit(state: string) {
	currentState = state;
	[...listeners].forEach(l => l(state));
}

describe('background hold, Android', () => {
	it('starts once for the first hold and stops when the last is released (a release twice releases once)', async () => {
		const android = fakeAndroid();
		__resetBackgroundHoldForTests({android});
		configureBackgroundHold(COPY);
		const a = holdBackground('network-join');
		const b = holdBackground('network-join');
		await flushBackgroundHold();
		expect(android.start).toHaveBeenCalledTimes(1);
		a();
		a();
		await flushBackgroundHold();
		expect(android.stop).not.toHaveBeenCalled();
		b();
		await flushBackgroundHold();
		expect(android.stop).toHaveBeenCalledTimes(1);
		expect(backgroundHoldState()).toMatchObject({reasons: [], androidRunning: false});
	});

	it('shows the newest reason, and goes back to the older one when the newer is released', async () => {
		const android = fakeAndroid();
		__resetBackgroundHoldForTests({android});
		configureBackgroundHold(COPY);
		const join = holdBackground('network-join');
		await flushBackgroundHold();
		const send = holdBackground('vote-send');
		await flushBackgroundHold();
		expect(android.start).toHaveBeenLastCalledWith(expect.objectContaining({title: 'title vote-send'}));
		send();
		await flushBackgroundHold();
		expect(android.start).toHaveBeenLastCalledWith(expect.objectContaining({title: 'title network-join'}));
		expect(android.stop).not.toHaveBeenCalled();
		join();
		await flushBackgroundHold();
		expect(android.stop).toHaveBeenCalledTimes(1);
	});

	it('withBackgroundHold releases on success, on a failure result and on a throw', async () => {
		const android = fakeAndroid();
		__resetBackgroundHoldForTests({android});
		await expect(withBackgroundHold('network-join', async () => ({ok: true}))).resolves.toEqual({ok: true});
		await expect(withBackgroundHold('network-join', async () => ({ok: false}))).resolves.toEqual({ok: false});
		await expect(
			withBackgroundHold('network-join', async () => {
				throw new Error('boom');
			}),
		).rejects.toThrow('boom');
		await flushBackgroundHold();
		expect(backgroundHoldState().reasons).toEqual([]);
		expect(backgroundHoldState().androidRunning).toBe(false);
	});

	it('a start refused in the background is retried when the app is opened', async () => {
		const android = fakeAndroid();
		const startImpl = android.start.getMockImplementation()!;
		android.start.mockRejectedValue(Object.assign(new Error('x'), {code: 'start-not-allowed'}));
		__resetBackgroundHoldForTests({android});
		const release = holdBackground('registration');
		await flushBackgroundHold();
		expect(backgroundHoldState()).toMatchObject({androidRunning: false, lastError: 'start-not-allowed'});
		const refused = android.start.mock.calls.length;
		android.start.mockImplementation(startImpl);
		emit('active');
		await flushBackgroundHold();
		expect(android.start).toHaveBeenCalledTimes(refused + 1);
		expect(backgroundHoldState()).toMatchObject({androidRunning: true, lastError: undefined});
		release();
	});

	it('a service Android stopped (time limit) is started again when the app is opened', async () => {
		const android = fakeAndroid();
		__resetBackgroundHoldForTests({android});
		const release = holdBackground('serve-authority');
		await flushBackgroundHold();
		android.kill();
		emit('active');
		await flushBackgroundHold();
		expect(android.start).toHaveBeenCalledTimes(2);
		release();
	});

	it('stopping resolves the pending headless keep-alive task', async () => {
		const android = fakeAndroid();
		__resetBackgroundHoldForTests({android});
		const release = holdBackground('network-join');
		await flushBackgroundHold();
		let settled = false;
		const task = backgroundKeepAliveTask().then(() => {
			settled = true;
		});
		await Promise.resolve();
		expect(settled).toBe(false);
		release();
		await flushBackgroundHold();
		await task;
		expect(settled).toBe(true);
	});

	it('a prompt in the background waits for the app, showing the approval notice meanwhile', async () => {
		const android = fakeAndroid();
		__resetBackgroundHoldForTests({android});
		configureBackgroundHold(COPY);
		const release = holdBackground('key-release');
		await flushBackgroundHold();
		currentState = 'background';
		let prompted = false;
		const gate = awaitForegroundForPrompt().then(() => {
			prompted = true;
		});
		await flushBackgroundHold();
		expect(android.start).toHaveBeenLastCalledWith(expect.objectContaining({title: 'Open the app to approve', urgent: true}));
		expect(prompted).toBe(false);
		emit('active');
		await gate;
		expect(prompted).toBe(true);
		await flushBackgroundHold();
		expect(android.start).toHaveBeenLastCalledWith(expect.objectContaining({title: 'title key-release'}));
		expect(backgroundHoldState().awaitingApproval).toBe(0);
		release();
	});

	it('a prompt with the app on screen (or iOS inactive under Face ID) goes ahead at once', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		await expect(awaitForegroundForPrompt()).resolves.toBeUndefined();
		currentState = 'inactive';
		await expect(awaitForegroundForPrompt()).resolves.toBeUndefined();
	});
});

describe('a fingerprint or Face ID step in the background waits instead of failing', () => {
	it('on screen it runs at once', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		const step = jest.fn(async () => 'signed');
		await expect(runPromptStep(step)).resolves.toBe('signed');
		expect(step).toHaveBeenCalledTimes(1);
	});

	it('a certain prompt waits for the app, then runs once', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		currentState = 'background';
		const step = jest.fn(async () => 'signed');
		const run = runPromptStep(step);
		await flushBackgroundHold();
		expect(step).not.toHaveBeenCalled();
		emit('active');
		await expect(run).resolves.toBe('signed');
		expect(step).toHaveBeenCalledTimes(1);
	});

	it('inside an auth window it tries at once, and needs no app when that works', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		currentState = 'background';
		const step = jest.fn(async () => 'unwrapped');
		await expect(runPromptStep(step, {mayAlreadyBeAuthorized: true})).resolves.toBe('unwrapped');
		expect(step).toHaveBeenCalledTimes(1);
	});

	it('inside an auth window, a failed try waits for the app and tries once more', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		currentState = 'background';
		const step = jest
			.fn<Promise<string>, []>()
			.mockRejectedValueOnce(Object.assign(new Error('no activity'), {code: 'NO_ACTIVITY'}))
			.mockResolvedValue('unwrapped');
		const run = runPromptStep(step, {mayAlreadyBeAuthorized: true});
		await flushBackgroundHold();
		await Promise.resolve();
		expect(step).toHaveBeenCalledTimes(1);
		emit('active');
		await expect(run).resolves.toBe('unwrapped');
		expect(step).toHaveBeenCalledTimes(2);
	});

	it('a failure on screen is passed on untouched', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		const denied = Object.assign(new Error('denied'), {code: 'AUTH_DENIED'});
		await expect(runPromptStep(async () => Promise.reject(denied))).rejects.toBe(denied);
	});
});

describe('one fingerprint or Face ID step at a time', () => {
	it('a second prompting step waits until the first settles, also when the first fails', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		const order: string[] = [];
		let finishFirst!: () => void;
		const first = runPromptStep(
			() =>
				new Promise<string>((_resolve, reject) => {
					order.push('first starts');
					finishFirst = () => reject(new Error('declined'));
				}),
		);
		const second = runPromptStep(async () => {
			order.push('second starts');
			return 'signed';
		});
		await flushBackgroundHold();
		await Promise.resolve();
		expect(order).toEqual(['first starts']);
		finishFirst();
		await expect(first).rejects.toThrow('declined');
		await expect(second).resolves.toBe('signed');
		expect(order).toEqual(['first starts', 'second starts']);
	});

	it('withPromptLock runs steps in the order they were asked for', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		const order: number[] = [];
		await Promise.all([1, 2, 3].map(n => withPromptLock(async () => void order.push(n))));
		expect(order).toEqual([1, 2, 3]);
	});
});

describe('background hold, iOS', () => {
	it('brackets the work with one background task, ended when the last hold is released', async () => {
		const ios = fakeIos();
		__resetBackgroundHoldForTests({ios});
		const a = holdBackground('network-join');
		const b = holdBackground('vote-send');
		await flushBackgroundHold();
		expect(ios.begin).toHaveBeenCalledTimes(1);
		a();
		await flushBackgroundHold();
		expect(ios.end).not.toHaveBeenCalled();
		b();
		await flushBackgroundHold();
		expect(ios.end).toHaveBeenCalledWith(1);
		expect(ios.live.size).toBe(0);
	});

	it('takes a fresh task each time the app comes back while the work still runs', async () => {
		const ios = fakeIos();
		__resetBackgroundHoldForTests({ios});
		const release = holdBackground('network-join');
		await flushBackgroundHold();
		emit('background');
		emit('active');
		await flushBackgroundHold();
		expect(ios.end).toHaveBeenCalledWith(1);
		expect(ios.begin).toHaveBeenCalledTimes(2);
		release();
		await flushBackgroundHold();
		expect(ios.live.size).toBe(0);
	});
});

describe('background hold, unsupported', () => {
	it('is a no-op without native modules', async () => {
		__resetBackgroundHoldForTests({android: null, ios: null});
		await expect(withBackgroundHold('vote-send', async () => 3)).resolves.toBe(3);
		expect(backgroundHoldState()).toMatchObject({reasons: [], androidRunning: false});
	});
});

describe('the notification permission', () => {
	// Android 13+: a notice posted before the permission exists is dropped, and the service keeps running
	// with nothing in the shade. Seen on the officer: Keep syncing when locked starts the hold and asks
	// for the permission at the same moment.
	function asAndroid33(): () => void {
		const os = Object.getOwnPropertyDescriptor(Platform, 'OS');
		const version = Object.getOwnPropertyDescriptor(Platform, 'Version');
		Object.defineProperty(Platform, 'OS', {configurable: true, get: () => 'android'});
		Object.defineProperty(Platform, 'Version', {configurable: true, get: () => 34});
		return () => {
			if (os) Object.defineProperty(Platform, 'OS', os);
			if (version) Object.defineProperty(Platform, 'Version', version);
		};
	}

	function permission(alreadyGranted: boolean, answer: string) {
		const check = jest.spyOn(PermissionsAndroid, 'check').mockResolvedValue(alreadyGranted);
		const request = jest.spyOn(PermissionsAndroid, 'request').mockResolvedValue(answer as never);
		return {check, request};
	}

	it('a notice shown before the permission was granted is posted again once it is', async () => {
		const restore = asAndroid33();
		try {
			const android = fakeAndroid();
			__resetBackgroundHoldForTests({android});
			configureBackgroundHold(COPY);
			permission(false, PermissionsAndroid.RESULTS.GRANTED);
			const release = holdBackground('serve-authority');
			await flushBackgroundHold();
			expect(android.start).toHaveBeenCalledTimes(1);
			await expect(requestBackgroundNotificationPermission()).resolves.toBe(true);
			await flushBackgroundHold();
			expect(android.start).toHaveBeenCalledTimes(2);
			expect(android.start).toHaveBeenLastCalledWith(expect.objectContaining({title: 'title serve-authority'}));
			release();
			await flushBackgroundHold();
			expect(android.stop).toHaveBeenCalledTimes(1);
		} finally {
			restore();
		}
	});

	it('a refusal, or a permission already granted, posts nothing again', async () => {
		const restore = asAndroid33();
		try {
			const android = fakeAndroid();
			__resetBackgroundHoldForTests({android});
			configureBackgroundHold(COPY);
			const {check, request} = permission(false, PermissionsAndroid.RESULTS.DENIED);
			const release = holdBackground('serve-authority');
			await flushBackgroundHold();
			await expect(requestBackgroundNotificationPermission()).resolves.toBe(false);
			await flushBackgroundHold();
			expect(android.start).toHaveBeenCalledTimes(1);
			check.mockResolvedValue(true);
			await expect(requestBackgroundNotificationPermission()).resolves.toBe(true);
			await flushBackgroundHold();
			expect(android.start).toHaveBeenCalledTimes(1);
			expect(request).toHaveBeenCalledTimes(1);
			release();
		} finally {
			restore();
		}
	});

	it('a grant with nothing held starts nothing', async () => {
		const restore = asAndroid33();
		try {
			const android = fakeAndroid();
			__resetBackgroundHoldForTests({android});
			configureBackgroundHold(COPY);
			permission(false, PermissionsAndroid.RESULTS.GRANTED);
			await expect(requestBackgroundNotificationPermission()).resolves.toBe(true);
			await flushBackgroundHold();
			expect(android.start).not.toHaveBeenCalled();
		} finally {
			restore();
		}
	});
});

describe('a one-off notice the user taps to open the app (postAppNotice)', () => {
	const NOTICE = {channelName: 'Registration updates', title: "You're registered to vote", text: 'You can vote in X.'};

	it('Android: posts through the native postNotice with exactly the three fields, and reports the result', async () => {
		const android = {...fakeAndroid(), postNotice: jest.fn(async (_notice: unknown) => true)};
		__resetBackgroundHoldForTests({android});
		await expect(postAppNotice({...NOTICE, extra: 'never sent'} as never)).resolves.toBe(true);
		expect(android.postNotice).toHaveBeenCalledWith(NOTICE);
		android.postNotice.mockResolvedValueOnce(false); // notifications off (a refused Android 13+ permission)
		await expect(postAppNotice(NOTICE)).resolves.toBe(false);
		// A one-off notice never starts the background service.
		expect(android.start).not.toHaveBeenCalled();
	});

	it('a native rejection resolves false and never throws', async () => {
		const android = {...fakeAndroid(), postNotice: jest.fn(async () => Promise.reject(Object.assign(new Error('x'), {code: 'notice-failed'})))};
		__resetBackgroundHoldForTests({android});
		await expect(postAppNotice(NOTICE)).resolves.toBe(false);
		expect(backgroundHoldState().lastError).toBe('notice-failed');
	});

	it('an app binary without the method (built before it) resolves false', async () => {
		__resetBackgroundHoldForTests({android: fakeAndroid()});
		await expect(postAppNotice(NOTICE)).resolves.toBe(false);
	});

	it('iOS: always false (seconds in the background and no push server; the app shows the outcome when opened)', async () => {
		const ios = fakeIos();
		__resetBackgroundHoldForTests({ios});
		await expect(postAppNotice(NOTICE)).resolves.toBe(false);
		expect(ios.begin).not.toHaveBeenCalled();
	});

	it('isAppInForeground: only background counts as away (iOS inactive is its own Face ID sheet)', () => {
		currentState = 'active';
		expect(isAppInForeground()).toBe(true);
		currentState = 'inactive';
		expect(isAppInForeground()).toBe(true);
		currentState = 'background';
		expect(isAppInForeground()).toBe(false);
	});
});
