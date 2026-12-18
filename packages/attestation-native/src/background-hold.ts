/**
 * background-hold.ts — keeps a long operation (a network join, a signed write, key generation, a
 * released share replicating, serving an authority) running when the app leaves the screen. Shared
 * by both apps; counted and tagged with a reason.
 *
 * Why: every strand write needs most of the network's members to answer. When the app leaves the
 * screen, React Native pauses JS timers (Android: JavaTimerManager.onHostPause) and the OS soon
 * freezes or suspends the process, so the node stops answering and the operation stalls.
 *
 * Android: the VtBackgroundSync module (BackgroundSyncModule.kt) runs a dataSync foreground service
 *   with an ongoing notification and a partial wake lock, and starts a headless JS task in the SAME
 *   React context the app already runs. An active headless task is what keeps React Native's JS timers
 *   firing; the node is never moved or restarted.
 * iOS: the VtBackgroundTask module (VtBackgroundTask.m) brackets the operation with
 *   UIApplication.beginBackgroundTask, which buys about 30 s after the app leaves the screen. Each
 *   return to the foreground starts a fresh one.
 * Elsewhere, or when the native module is missing: a no-op.
 *
 * A fingerprint or Face ID prompt needs the app on screen. `awaitForegroundForPrompt` waits for the
 * app to come back (and turns the ongoing notification into "open the app to approve") instead of
 * letting the prompt fail in the background.
 */
import { AppRegistry, AppState, Keyboard, NativeModules, PermissionsAndroid, Platform, TurboModuleRegistry } from 'react-native'

/** The headless task key the Android module starts. Must match BackgroundSyncModule.kt. */
export const BACKGROUND_KEEP_ALIVE_TASK_KEY = 'VtBackgroundSyncKeepAlive'

/** The ongoing notification's copy, already translated. `urgent` = the user needs to act. */
export interface BackgroundNotice {
	channelName: string
	title: string
	text: string
	urgent?: boolean
}

/** A one-off notice the user can tap to open the app (a registration decision), already translated. */
export interface AppNotice {
	channelName: string
	title: string
	text: string
}

/** android/.../BackgroundSyncModule.kt */
export interface BackgroundSyncAndroidNative {
	/** Starts the service, or re-posts its notification. Rejects `start-not-allowed` while the app is in the background. */
	start(notice: BackgroundNotice): Promise<boolean>
	stop(): Promise<boolean>
	isRunning(): Promise<boolean>
	/**
	 * Posts a one-off, tap-to-open notice on its own channel. Resolves false when the app's
	 * notifications are off (Android 13+ without the permission, or turned off by the user). Optional:
	 * an app binary built before it existed has no such method.
	 */
	postNotice?(notice: AppNotice): Promise<boolean>
}

/** ios/VtBackgroundTask.m */
export interface BackgroundTaskIosNative {
	/** Resolves the task id, or -1 when iOS refused. */
	begin(name: string): Promise<number>
	end(taskId: number): Promise<boolean>
}

export interface BackgroundHoldCopy {
	/** The notification for the most recent reason still held. */
	noticeFor(reason: string): BackgroundNotice
	/** The notification while a fingerprint or Face ID step waits for the app to come back. */
	approvalNotice(): BackgroundNotice
}

const FALLBACK_COPY: BackgroundHoldCopy = {
	noticeFor: () => ({ channelName: 'Background work', title: 'Working in the background', text: 'You can leave the app while this finishes.' }),
	approvalNotice: () => ({ channelName: 'Background work', title: 'Approval needed', text: 'Open the app to approve with your fingerprint or face.' }),
}

const IOS_TASK_NAME = 'VoteTorrent background work'

let copy: BackgroundHoldCopy = FALLBACK_COPY
/** Reasons in the order they were held (a reason held twice appears twice). */
let holds: string[] = []
let awaitingApproval = 0
let androidRunning = false
let shownNoticeKey: string | undefined
let iosTaskId: number | undefined
let lastError: string | undefined
let chain: Promise<void> = Promise.resolve()
let keepAliveResolvers: Array<() => void> = []
let appStateSubscription: { remove(): void } | undefined

type NativeOverride = { android?: BackgroundSyncAndroidNative | null; ios?: BackgroundTaskIosNative | null }
let nativeOverride: NativeOverride | undefined

function lookup<T>(name: string): T | null {
	try {
		const turbo = (TurboModuleRegistry.get as (n: string) => unknown)(name)
		if (turbo) return turbo as T
	} catch {
		// fall through to the legacy registry
	}
	return ((NativeModules as Record<string, unknown>)[name] as T | undefined) ?? null
}

function androidNative(): BackgroundSyncAndroidNative | null {
	if (nativeOverride) return nativeOverride.android ?? null
	return Platform.OS === 'android' ? lookup<BackgroundSyncAndroidNative>('VtBackgroundSync') : null
}

function iosNative(): BackgroundTaskIosNative | null {
	if (nativeOverride) return nativeOverride.ios ?? null
	return Platform.OS === 'ios' ? lookup<BackgroundTaskIosNative>('VtBackgroundTask') : null
}

function currentNotice(): BackgroundNotice {
	if (awaitingApproval > 0) return { ...copy.approvalNotice(), urgent: true }
	return copy.noticeFor(holds[holds.length - 1] ?? '')
}

function releaseKeepAliveTasks(): void {
	const resolvers = keepAliveResolvers
	keepAliveResolvers = []
	for (const resolve of resolvers) resolve()
}

function errorCode(err: unknown): string {
	const code = (err as { code?: unknown } | null)?.code
	return typeof code === 'string' ? code : 'start-failed'
}

/** Brings the native side in line with the holds. Runs one at a time, in order; never throws. */
function reconcile(): Promise<void> {
	chain = chain.then(async () => {
		const want = holds.length > 0
		const android = androidNative()
		if (android) {
			try {
				if (want) {
					const notice = currentNotice()
					const key = JSON.stringify(notice)
					if (!androidRunning || key !== shownNoticeKey) {
						await android.start(notice)
						androidRunning = true
						shownNoticeKey = key
						lastError = undefined
					}
				} else if (androidRunning) {
					// The keep-alive task finishes first, so the JS timers it held are released with the service.
					releaseKeepAliveTasks()
					await android.stop()
					androidRunning = false
					shownNoticeKey = undefined
				}
			} catch (err) {
				// A start refused while the app is in the background is retried when the app comes back.
				lastError = errorCode(err)
				if (want) {
					androidRunning = false
					shownNoticeKey = undefined
				}
			}
		}
		const ios = iosNative()
		if (ios) {
			try {
				if (want && iosTaskId === undefined) {
					iosTaskId = await ios.begin(IOS_TASK_NAME)
				} else if (!want && iosTaskId !== undefined) {
					const id = iosTaskId
					iosTaskId = undefined
					await ios.end(id)
				}
			} catch (err) {
				lastError = errorCode(err)
			}
		}
	})
	return chain
}

function currentAppState(): string | null | undefined {
	try {
		return AppState?.currentState
	} catch {
		return undefined
	}
}

function isForeground(state: string | null | undefined = currentAppState()): boolean {
	// iOS reports 'inactive' while its own Face ID sheet is up, so only 'background' counts as away.
	return state !== 'background'
}

function ensureAppStateListener(): void {
	if (appStateSubscription) return
	appStateSubscription = AppState.addEventListener('change', (next) => {
		if (next !== 'active' || holds.length === 0) return
		chain = chain.then(async () => {
			const android = androidNative()
			if (android && androidRunning) {
				// Android may have stopped the service (the dataSync time limit). Opening the app resets
				// the limit, so it is started again below.
				const alive = await android.isRunning().catch(() => false)
				if (!alive) {
					androidRunning = false
					shownNoticeKey = undefined
				}
			}
			const ios = iosNative()
			if (ios && iosTaskId !== undefined) {
				// The last extension may have expired while away: end it and take a fresh one for the next time.
				const id = iosTaskId
				iosTaskId = undefined
				await ios.end(id).catch(() => true)
			}
		})
		void reconcile()
	})
}

/** Holds background work for `reason` until the returned release is called (twice releases once). Never throws. */
export function holdBackground(reason: string): () => void {
	holds.push(reason)
	ensureAppStateListener()
	void reconcile()
	let released = false
	return () => {
		if (released) return
		released = true
		const at = holds.lastIndexOf(reason)
		if (at >= 0) holds.splice(at, 1)
		void reconcile()
	}
}

/** Runs `run` under a hold for `reason`; the hold is released however `run` ends. */
export async function withBackgroundHold<T>(reason: string, run: () => Promise<T>): Promise<T> {
	const release = holdBackground(reason)
	try {
		return await run()
	} finally {
		release()
	}
}

/** Sets the translated notification copy (each app supplies its own). Re-posts a running notification. */
export function configureBackgroundHold(next: BackgroundHoldCopy): void {
	copy = next
	if (holds.length > 0) void reconcile()
}

/**
 * Waits until the app is on screen, for a fingerprint or Face ID prompt, which cannot show in the
 * background. While waiting, a running notification asks the user to open the app. Resolves at once
 * when the app is already on screen. Never rejects.
 */
export async function awaitForegroundForPrompt(): Promise<void> {
	if (isForeground()) return
	awaitingApproval += 1
	void reconcile()
	try {
		await new Promise<void>((resolve) => {
			const subscription = AppState.addEventListener('change', (next) => {
				if (!isForeground(next)) return
				subscription.remove()
				resolve()
			})
			// The app may have come back between the check above and the subscription.
			if (isForeground()) {
				subscription.remove()
				resolve()
			}
		})
	} finally {
		awaitingApproval -= 1
		void reconcile()
	}
}

/**
 * Runs one native step that may show a fingerprint or Face ID prompt, so that it waits instead of
 * failing when the app is in the background:
 *  - on screen: runs at once (unchanged behaviour);
 *  - in the background, prompt certain: waits for the app (the notification asks the user to open it), then runs;
 *  - in the background, `mayAlreadyBeAuthorized` (an auth window may still be open, so no prompt may be
 *    needed): tries at once, and on a failure waits for the app and tries once more.
 */
export function runPromptStep<T>(step: () => Promise<T>, options: { mayAlreadyBeAuthorized?: boolean } = {}): Promise<T> {
	return withPromptLock(async () => {
		if (isForeground()) {
			// A certain prompt may now open while the user is typing elsewhere in the app (a runner's step).
			if (!options.mayAlreadyBeAuthorized) await dismissKeyboardBeforePrompt()
			return step()
		}
		if (!options.mayAlreadyBeAuthorized) {
			await awaitForegroundForPrompt()
			await dismissKeyboardBeforePrompt()
			return step()
		}
		try {
			return await step()
		} catch {
			await awaitForegroundForPrompt()
			return step()
		}
	})
}

/** Upper bound on waiting for the keyboard to report hidden; the prompt never hangs on a missed event. */
const KEYBOARD_HIDE_WAIT_MS = 500

/**
 * Closes the soft keyboard before a system prompt and waits until it is gone (or 500 ms). On MIUI
 * (Redmi 8, Android 10) a fingerprint dialog started over an open keyboard is never drawn and times out
 * about 10 minutes later. The Authority's device signer does the same (dismissKeyboardForSystemPrompt).
 * Never throws.
 */
async function dismissKeyboardBeforePrompt(): Promise<void> {
	let visible = false
	try {
		visible = typeof Keyboard?.isVisible === 'function' ? Keyboard.isVisible() : false
		Keyboard?.dismiss?.()
	} catch {
		return
	}
	if (!visible) return
	await new Promise<void>((resolve) => {
		let done = false
		let subscription: { remove(): void } | undefined
		const finish = (): void => {
			if (done) return
			done = true
			clearTimeout(timer)
			subscription?.remove()
			resolve()
		}
		const timer = setTimeout(finish, KEYBOARD_HIDE_WAIT_MS)
		try {
			subscription = Keyboard.addListener('keyboardDidHide', finish)
		} catch {
			finish()
		}
	})
}

let promptChain: Promise<unknown> = Promise.resolve()

/**
 * One fingerprint or Face ID step at a time, process-wide. Work that runs without the user looking
 * (the keyholder key-generation runner, a background workflow) can reach a prompt while the user is
 * busy elsewhere in the app; a second prompt started while one is up is dropped or fails on Android
 * (androidx.biometric), so each step waits for the one before it to settle. Never nest it: a step
 * must not start another prompting step inside itself.
 */
export function withPromptLock<T>(step: () => Promise<T>): Promise<T> {
	const run = promptChain.then(step, step)
	promptChain = run.catch(() => undefined)
	return run
}

/**
 * Asks for the notification permission (Android 13+) so the ongoing notification is visible. The
 * work runs either way; a refusal only hides the notification from the shade. Never throws.
 *
 * A hold taken while the question is open (the officer's Keep syncing switch starts its hold and asks
 * at the same moment) posted its notice before the permission existed, and Android dropped it; the
 * service kept running with nothing in the shade. A grant therefore posts the current notice again.
 */
export async function requestBackgroundNotificationPermission(): Promise<boolean> {
	if (!androidNative() || Platform.OS !== 'android' || Number(Platform.Version) < 33) return true
	try {
		const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS
		if (await PermissionsAndroid.check(permission)) return true
		const granted = (await PermissionsAndroid.request(permission)) === PermissionsAndroid.RESULTS.GRANTED
		if (granted && androidRunning) {
			shownNoticeKey = undefined
			void reconcile()
		}
		return granted
	} catch {
		return false
	}
}

/**
 * Posts a one-off notice the user can tap to open the app, for news that arrives while they are away
 * (a registration approved or refused). Resolves whether it was posted. Never throws.
 *
 * Android: an auto-cancelling notification on its own default-importance channel (BackgroundSyncModule.kt
 * `postNotice`); false when notifications are off (a refused Android 13+ permission included) or the app
 * binary predates the method.
 * iOS: always false. iOS gives an app only seconds in the background and this app has no push server, so
 * nothing could post the news while the app is away; the work resumes, and the app shows the outcome,
 * when the user opens it.
 */
export async function postAppNotice(notice: AppNotice): Promise<boolean> {
	const android = androidNative()
	if (!android || typeof android.postNotice !== 'function') return false
	try {
		return (await android.postNotice({ channelName: notice.channelName, title: notice.title, text: notice.text })) === true
	} catch (err) {
		lastError = errorCode(err)
		return false
	}
}

/** Whether the app is on screen now (iOS 'inactive', its own Face ID sheet, counts as on screen). */
export function isAppInForeground(): boolean {
	return isForeground()
}

/** Whether this phone can keep work running in the background at all. */
export function backgroundHoldSupported(): boolean {
	return androidNative() !== null || iosNative() !== null
}

/** The headless task body: a promise that stays pending until the service stops. */
export function backgroundKeepAliveTask(): Promise<void> {
	return new Promise<void>((resolve) => {
		keepAliveResolvers.push(resolve)
	})
}

/** Registers the Android headless keep-alive task. Call once from each app's index.js. */
export function registerBackgroundKeepAliveTask(): void {
	if (Platform.OS !== 'android') return
	AppRegistry.registerHeadlessTask(BACKGROUND_KEEP_ALIVE_TASK_KEY, () => backgroundKeepAliveTask)
}

/** Diagnostics and test seam: the current state. */
export function backgroundHoldState(): {
	reasons: string[]
	androidRunning: boolean
	iosTaskId?: number
	awaitingApproval: number
	lastError?: string
	keepAliveTasks: number
} {
	return {
		reasons: [...holds],
		androidRunning,
		iosTaskId,
		awaitingApproval,
		lastError,
		keepAliveTasks: keepAliveResolvers.length,
	}
}

/** Test seam: waits for every queued native call. */
export function flushBackgroundHold(): Promise<void> {
	return chain
}

/** Test seam: replaces the native modules (`undefined` = the real lookup) and resets all state. */
export function __resetBackgroundHoldForTests(natives?: NativeOverride): void {
	nativeOverride = natives
	copy = FALLBACK_COPY
	holds = []
	awaitingApproval = 0
	androidRunning = false
	shownNoticeKey = undefined
	iosTaskId = undefined
	lastError = undefined
	chain = Promise.resolve()
	keepAliveResolvers = []
	appStateSubscription?.remove()
	appStateSubscription = undefined
	promptChain = Promise.resolve()
}
