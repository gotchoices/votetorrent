/**
 * fake-native-prompt-counter.ts — JEST-ONLY model of the native device-key signer that COUNTS biometric
 * prompts, for the officer prompt-batching suites. It signs exactly like `fake-native-p256-signer.ts`
 * (platform-faithful prehash), and models the session contract of `signWithDeviceKeySession` /
 * `endDeviceSigningSession` as the native code implements it:
 *
 *   - 'ios':        a session sign prompts unless the SAME session id holds a retained, unexpired
 *                   authorization; success retains it (`sessionRetained: true`); a failure, another
 *                   session id, or `endDeviceSigningSession` drops it (AttestationNativeModule.swift).
 *   - 'android':    the per-use key cannot be reused: every call prompts, nothing is retained
 *                   (AttestationNativeModule.kt delegates to signWithDeviceKey).
 *   - 'legacy':     a binary built before the session methods: they do not exist at all.
 *
 * `signWithDeviceKey` always prompts and never reads or drops the retained session.
 */
import { nativeSignHex, bytesFromBase64 } from './fake-native-p256-signer'

export type PromptPlatform = 'ios' | 'android' | 'legacy'

export interface PromptCountingNative {
	readonly platform: PromptPlatform
	/** Biometric prompts shown so far. */
	prompts: number
	/** Every digest (base64) signed, in order. */
	signed: string[]
	/** The session id native currently retains an authorization for (ios only). */
	retained: string | undefined
	/** The next sign (of either kind) rejects with this code, as a cancelled prompt would. */
	failNextWith: string | undefined
	/** Expires the retained authorization, as the 120 s native cap would. */
	expireRetained: () => void
	signWithDeviceKey: (alias: string, digestBase64: string, ...prompts: string[]) => Promise<{ signatureHex: string }>
	signWithDeviceKeySession?: (
		alias: string,
		digestBase64: string,
		title: string,
		subtitle: string,
		negative: string,
		sessionId: string,
	) => Promise<{ signatureHex: string; sessionRetained?: boolean }>
	endDeviceSigningSession?: (sessionId: string) => Promise<{ ended: boolean }>
}

export function makePromptCountingNative(priv: Uint8Array, platform: PromptPlatform): PromptCountingNative {
	const signPlatform = platform === 'android' ? 'android' : 'ios'
	const model: PromptCountingNative = {
		platform,
		prompts: 0,
		signed: [],
		retained: undefined,
		failNextWith: undefined,
		expireRetained: () => {
			model.retained = undefined
		},
		async signWithDeviceKey(_alias, digestBase64) {
			model.prompts++
			if (model.failNextWith !== undefined) {
				const code = model.failNextWith
				model.failNextWith = undefined
				throw Object.assign(new Error('fake native refusal'), { code })
			}
			model.signed.push(digestBase64)
			return { signatureHex: nativeSignHex(priv, signPlatform, bytesFromBase64(digestBase64)) }
		},
	}
	if (platform === 'ios') {
		model.signWithDeviceKeySession = async (_alias, digestBase64, _t, _s, _n, sessionId) => {
			const reuse = model.retained === sessionId
			if (!reuse) {
				model.retained = undefined
				model.prompts++
			}
			if (model.failNextWith !== undefined) {
				const code = model.failNextWith
				model.failNextWith = undefined
				model.retained = undefined
				throw Object.assign(new Error('fake native refusal'), { code })
			}
			model.retained = sessionId
			model.signed.push(digestBase64)
			return { signatureHex: nativeSignHex(priv, signPlatform, bytesFromBase64(digestBase64)), sessionRetained: true }
		}
		model.endDeviceSigningSession = async (sessionId) => {
			const ended = model.retained === sessionId
			if (ended) model.retained = undefined
			return { ended }
		}
	} else if (platform === 'android') {
		model.signWithDeviceKeySession = async (alias, digestBase64, t, s, n) => model.signWithDeviceKey(alias, digestBase64, t, s, n)
		model.endDeviceSigningSession = async () => ({ ended: false })
	}
	return model
}
