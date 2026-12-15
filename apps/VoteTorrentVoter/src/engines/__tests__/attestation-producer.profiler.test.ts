/**
 * attestation-producer.profiler.test.ts: in a profiled build each prompt-raising call of the real
 * producer (`produce`, `signDeviceKeyDigest`) is a `device sign: <kind>` span, so the fingerprint /
 * Face ID wait is not counted as the step's own work. Names only: never the digest or signature.
 * With no profiler installed (every normal build) the calls run unchanged.
 */
import type { AttestationChallenge } from '@votetorrent/vote-core'

const mockRealProducer = {
	provisionDeviceKey: jest.fn(async () => ({ publicKey: 'PUB', reprovisioned: false })),
	getCurrentDeviceKey: jest.fn(async () => ({ publicKey: 'PUB' })),
	produce: jest.fn(async () => ({ attestation: true })),
	signDeviceKeyDigest: jest.fn(async () => ({ signerUserId: 'u', signerKey: 'k', signature: 'SIG-HEX' })),
}
jest.mock('@votetorrent/attestation-native', () => ({
	createRealAttestationProducer: () => mockRealProducer,
	awaitForegroundForPrompt: async () => undefined,
}))
jest.mock('../../utils/dismissKeyboardForSystemPrompt', () => ({
	dismissKeyboardForSystemPrompt: async () => undefined,
}))

import { resolveAttestationProducer } from '../attestation-producer'

const CHALLENGE = { nonce: 'n', deviceKey: 'PUB' } as unknown as AttestationChallenge
const DIGEST = Uint8Array.from([1, 2, 3])

describe('attestation-producer: profiler spans (profiled builds)', () => {
	const g = globalThis as { __VT_PROFILER__?: unknown; __DEV__?: boolean }
	const originalDev = g.__DEV__
	let steps: string[]
	beforeEach(() => {
		g.__DEV__ = false // release rung -> real producer
		steps = []
		mockRealProducer.signDeviceKeyDigest.mockClear()
	})
	afterEach(() => {
		delete g.__VT_PROFILER__
		g.__DEV__ = originalDev
	})

	it('produce and sign each record their own span, in call order', async () => {
		g.__VT_PROFILER__ = {
			step: <T,>(name: string, fn: () => T): T => {
				steps.push(name)
				return fn()
			},
			wrapLeaves: <T,>(o: T): T => o,
		}
		const producer = resolveAttestationProducer()
		await producer.produce(CHALLENGE)
		const sig = await producer.signDeviceKeyDigest!(DIGEST)
		expect(sig.signature).toBe('SIG-HEX')
		expect(steps).toEqual(['device sign: produce', 'device sign: sign'])
		expect(steps.join(' ')).not.toContain('SIG-HEX')
	})

	it('a failing sign is still inside its span and rejects unchanged', async () => {
		g.__VT_PROFILER__ = {
			step: <T,>(name: string, fn: () => T): T => {
				steps.push(name)
				return fn()
			},
			wrapLeaves: <T,>(o: T): T => o,
		}
		const err = Object.assign(new Error('cancelled'), { code: 'USER_CANCELED' })
		mockRealProducer.signDeviceKeyDigest.mockRejectedValueOnce(err)
		const producer = resolveAttestationProducer()
		await expect(producer.signDeviceKeyDigest!(DIGEST)).rejects.toBe(err)
		expect(steps).toEqual(['device sign: sign'])
	})

	it('with no profiler installed the call runs unchanged', async () => {
		const producer = resolveAttestationProducer()
		const sig = await producer.signDeviceKeyDigest!(DIGEST)
		expect(sig.signature).toBe('SIG-HEX')
		expect(mockRealProducer.signDeviceKeyDigest).toHaveBeenCalledTimes(1)
		expect(steps).toEqual([])
	})
})
