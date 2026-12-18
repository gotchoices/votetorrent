/**
 * signing-action.ts — one officer ACTION (one tap) for officer prompt batching.
 *
 * Every device signer created with the same action (`createDeviceSigner(name, action)`) shares ONE
 * biometric authorization where the native key allows it; see `device-signer.ts`'s `action` parameter
 * for the platform behaviour and the security line. The caller begins one action per user tap and
 * ends it when the tap's work settles, success or failure (`runSigningAction`, or `end()` in a
 * `finally`). A new tap is a new action, so it always prompts at least once.
 *
 * Pure: no native and no React Native import. Screens and bindings create an action without touching
 * the native module, and suites that mock `device-signer` keep working (the action is only an argument).
 */

export interface SigningAction {
	/** Native session id (`^[A-Za-z0-9_-]{1,64}$`), unique per action. */
	readonly id: string
	/** Written by device-signer only: native confirmed it retains this action's answered prompt. */
	authorized: boolean
	readonly ended: boolean
	/** Written by device-signer only: a close to run at `end()`. Run at once if the action already ended. */
	onEnd (close: () => Promise<void>): void
	/** Ends the action: runs every registered close. Idempotent; never throws. Signers created with this
	 * action prompt per signature afterwards, exactly like signers created without one. */
	end (): Promise<void>
}

let actionSeq = 0

export function beginSigningAction (): SigningAction {
	let ended = false
	const closes: Array<() => Promise<void>> = []
	const runClose = async (close: () => Promise<void>): Promise<void> => {
		try {
			await close()
		} catch {
			// end() never throws
		}
	}
	const action: SigningAction = {
		id: `vt-act-${Date.now().toString(36)}-${(++actionSeq).toString(36)}`,
		authorized: false,
		get ended () {
			return ended
		},
		onEnd (close) {
			if (ended) {
				void runClose(close)
				return
			}
			closes.push(close)
		},
		async end () {
			if (ended) return
			ended = true
			action.authorized = false
			for (const close of closes.splice(0)) await runClose(close)
		},
	}
	return action
}

/** Runs `fn` as one signing action and always ends it, however `fn` settles. */
export async function runSigningAction<T> (fn: (action: SigningAction) => Promise<T>): Promise<T> {
	const action = beginSigningAction()
	try {
		return await fn(action)
	} finally {
		await action.end()
	}
}
