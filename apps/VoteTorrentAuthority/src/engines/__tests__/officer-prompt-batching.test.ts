/**
 * officer-prompt-batching.test.ts — how many biometric prompts each officer action costs.
 *
 * The REAL device signer (`createDeviceSigner`, self-verification included), the REAL signing action
 * (`signing-action.ts`) and the REAL shared workflows (`approveRegistrationRequest`, `signTask`, the peer
 * sync binding) run against a prompt-counting model of the native module (`fake-native-prompt-counter.ts`).
 * The engines are fakes that sign the same digests, in the same order and with the same dependencies, as
 * the real engines do (cited per test): a Merkle-batched set first, then any digest that covers an earlier
 * signature or that no workflow predicted.
 *
 * Expected counts (iOS needs the native session methods; Android's per-use key cannot reuse a prompt):
 *   approve one registration ... iOS 1, Android 2 (the Registrant vrg digest covers the row signature)
 *   confirm a 3-option ballot .. 1 everywhere (Merkle batch)
 *   Peer Sync, nothing to sign . 0 everywhere
 *   Peer Sync, 3 challenges + 1 decision publish ... iOS 1, Android 10
 *   device-change approve ...... iOS 1, Android 3
 * Each block carries a negative control: the old wiring (no signing action) still costs the old count,
 * which the new assertion rejects.
 */

jest.mock('react-native', () => {
	const actual: Record<string, unknown> = jest.requireActual('react-native');
	let mockModel: Record<string, unknown> | undefined;
	const nativeProxy = new Proxy(
		{},
		{
			get: (_t, prop) => (mockModel ? mockModel[prop as string] : undefined),
			has: (_t, prop) => (mockModel ? prop in mockModel : false),
		},
	);
	const actualRegistry = actual.TurboModuleRegistry as { getEnforcing: (name: string) => unknown };
	const registry = new Proxy(actualRegistry, {
		get(target, prop, receiver) {
			if (prop === 'getEnforcing') return (name: string) => (name === 'AttestationNative' ? nativeProxy : target.getEnforcing(name));
			return Reflect.get(target, prop, receiver);
		},
	});
	let mockOS = 'ios';
	const platform = new Proxy(actual.Platform as Record<string, unknown>, {
		get(target, prop, receiver) {
			if (prop === 'OS') return mockOS;
			return Reflect.get(target, prop, receiver);
		},
	});
	return new Proxy(actual, {
		get(target, prop, receiver) {
			if (prop === 'TurboModuleRegistry') return registry;
			if (prop === 'Platform') return platform;
			if (prop === '__setNativeModel') return (model: Record<string, unknown>, os: string) => {
				mockModel = model;
				mockOS = os;
			};
			return Reflect.get(target, prop, receiver);
		},
	});
});

jest.mock('../device-user', () => ({
	getDeviceUser: jest.fn(),
	isRecoveryInProgress: jest.fn().mockResolvedValue(false),
}));

import { createHash } from 'crypto';
import { p256 } from '@noble/curves/nist.js';
import type { Signature, User } from '@votetorrent/vote-core';
import { UserKeyType } from '@votetorrent/vote-core';
import { approveRegistrationRequest, decideReassociation, signTask } from '@votetorrent/workflows/authority';
import { createDeviceSigner, type SignCallback } from '../device-signer';
import { beginSigningAction, runSigningAction, type SigningAction } from '../signing-action';
import { getDeviceUser } from '../device-user';
import { makePromptCountingNative, type PromptCountingNative, type PromptPlatform } from '../__fixtures__/fake-native-prompt-counter';
import { createPeerSyncBinding } from '../../screens/registration/attach-peer-sync-binding';

// eslint-disable-next-line @typescript-eslint/no-var-requires -- the hook exposed by the react-native mock above.
const { __setNativeModel: setNativeModel } = require('react-native') as {
	__setNativeModel: (model: PromptCountingNative, os: string) => void;
};

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const PRIV = p256.utils.randomSecretKey();
const OFFICER: User = {
	id: 'officer-1',
	name: 'Officer One',
	activeKeys: [{ key: hex(p256.getPublicKey(PRIV, true)), type: UserKeyType.p256, expiration: Date.now() + 86_400_000 }],
};

/** A distinct 32-byte digest per label. */
const d = (label: string): Uint8Array => Uint8Array.from(createHash('sha256').update(label).digest());
/** A digest that covers an earlier signature (e.g. a vrg AdminSigning over the row's own signature). */
const covering = (label: string, sig: Signature): Uint8Array => d(`${label}|${sig.signature}`);

let native: PromptCountingNative;
function install(platform: PromptPlatform): PromptCountingNative {
	native = makePromptCountingNative(PRIV, platform);
	setNativeModel(native, platform === 'android' ? 'android' : 'ios');
	return native;
}

beforeEach(() => {
	(getDeviceUser as jest.Mock).mockResolvedValue(OFFICER);
});

// ---------------------------------------------------------------------------------------------------
// The signing action itself
// ---------------------------------------------------------------------------------------------------

describe('device signer: one signing action shares one prompt where the platform allows it', () => {
	/** Three signatures, the third covering the second (the shape every chained officer write has). */
	async function threeSignatures(sign: SignCallback): Promise<void> {
		await sign(d('a'));
		const second = await sign(d('b'));
		await sign(covering('c', second));
	}

	it('iOS: an action signing three digests (two signers, one chained digest) costs ONE prompt, and end() drops the retained authorization', async () => {
		install('ios');
		const action = beginSigningAction();
		const first = await createDeviceSigner('Officer One', action);
		const second = await createDeviceSigner('Officer One', action);
		await first(d('a'));
		const sig = await second(d('b'));
		await first(covering('c', sig));
		expect(native.prompts).toBe(1);
		expect(native.retained).toBe(action.id);
		await action.end();
		expect(native.retained).toBeUndefined();
	});

	it('negative control: the same three signatures WITHOUT an action cost three prompts, which the one-prompt assertion rejects', async () => {
		install('ios');
		await threeSignatures(await createDeviceSigner('Officer One'));
		expect(native.prompts).toBe(3);
		expect(() => expect(native.prompts).toBe(1)).toThrow();
	});

	it('every new action prompts again: consent is never inherited from an earlier action', async () => {
		install('ios');
		await runSigningAction(async (action) => threeSignatures(await createDeviceSigner('Officer One', action)));
		await runSigningAction(async (action) => threeSignatures(await createDeviceSigner('Officer One', action)));
		expect(native.prompts).toBe(2);
	});

	it('a signer created WITHOUT the action (background or automatic work) still prompts per signature while the action is open', async () => {
		install('ios');
		await runSigningAction(async (action) => {
			const actionSign = await createDeviceSigner('Officer One', action);
			await actionSign(d('a'));
			const background = await createDeviceSigner('Officer One');
			await background(d('bg-1'));
			await background(d('bg-2'));
			await actionSign(d('b'));
		});
		// 1 for the action + 2 for the other signer; the action's second signature reused its own prompt.
		expect(native.prompts).toBe(3);
	});

	it('after end(), the same callback prompts per signature again', async () => {
		install('ios');
		const action = beginSigningAction();
		const sign = await createDeviceSigner('Officer One', action);
		await sign(d('a'));
		await action.end();
		await sign(d('b'));
		await sign(d('c'));
		expect(native.prompts).toBe(3);
	});

	it('a cancelled signature ends the reuse: the next signature of the action prompts again', async () => {
		install('ios');
		await runSigningAction(async (action) => {
			const sign = await createDeviceSigner('Officer One', action);
			await sign(d('a'));
			native.failNextWith = 'CANCELED';
			await expect(sign(d('b'))).rejects.toMatchObject({ code: 'CANCELED' });
			await sign(d('c'));
		});
		expect(native.prompts).toBe(2);
	});

	it('a reuse native refuses without a typed answer (BIOMETRIC_ERROR) falls back to ONE fresh prompt instead of failing the action', async () => {
		install('ios');
		await runSigningAction(async (action) => {
			const sign = await createDeviceSigner('Officer One', action);
			await sign(d('a'));
			native.failNextWith = 'BIOMETRIC_ERROR';
			await expect(sign(d('b'))).resolves.toMatchObject({ signerUserId: 'officer-1' });
			await sign(d('c'));
		});
		expect(native.prompts).toBe(2);
	});

	it('the native time cap ends the reuse: the next signature prompts again', async () => {
		install('ios');
		await runSigningAction(async (action) => {
			const sign = await createDeviceSigner('Officer One', action);
			await sign(d('a'));
			native.expireRetained();
			await sign(d('b'));
		});
		expect(native.prompts).toBe(2);
	});

	it('Android: the per-use key cannot reuse a prompt, so an action costs one prompt per signature (unchanged)', async () => {
		install('android');
		await runSigningAction(async (action) => threeSignatures(await createDeviceSigner('Officer One', action)));
		expect(native.prompts).toBe(3);
	});

	it('a binary without the session methods signs exactly as before, and end() never throws', async () => {
		install('legacy');
		const action = beginSigningAction();
		await threeSignatures(await createDeviceSigner('Officer One', action));
		await expect(action.end()).resolves.toBeUndefined();
		expect(native.prompts).toBe(3);
	});
});

// ---------------------------------------------------------------------------------------------------
// Approve one registration (RegistrationRequestApprovalScreen -> approveRegistrationRequest)
// ---------------------------------------------------------------------------------------------------

/**
 * The engine side of one approval, as the real engines sign it:
 *  - header + DG-2 decision + Registrant row + 3 tier rows are predicted (getRegistrantApprovalDigests) and,
 *    with the publication digest (decisionDigest), signed under ONE Merkle root
 *    (registration-approval.ts approveRegistrationRequest);
 *  - the Registrant row's own vrg ceremony signs a digest that COVERS the row signature, so it can never
 *    join the batch (registration-engine.ts, "can never share that batch");
 *  - the decision publication signs the predicted digest through the review session's decision signer.
 */
function makeApprovalWorld() {
	const header = d('header');
	const rows = ['dg2', 'registrant-row', 'tier-public', 'tier-private', 'tier-selective'].map(d);
	const publication = d('publication');
	let status = 'p';
	const tasksEngine = {
		getSignatureDigest: async () => header,
		getRegistrantApprovalDigests: async () => rows,
		getPreparedRegistrantDecidedAt: () => '2026-12-08T10:00:00.000Z',
		completeSignature: async (_task: unknown, result: { sign: SignCallback }) => {
			const signed: Signature[] = [];
			for (const row of rows) signed.push(await result.sign(row));
			await result.sign(covering('registrant-vrg', signed[1]!));
			status = 'a';
		},
	};
	const registrationEngine = {
		getRegistrationRequest: async () => ({ status }),
		publishRegistrationDecision: async (publisher: { publishDecision: (x: unknown) => Promise<string> }, requestId: string) => {
			const cursor = await publisher.publishDecision({ requestId, status: 'a', decidedAt: '2026-12-08T10:00:00.000Z' });
			return { requestId, outcome: 'published', cursor };
		},
	};
	const getEngine = async <T,>(name: string): Promise<T> => {
		if (name === 'signatureTasksEngine') return tasksEngine as T;
		if (name === 'registration') return registrationEngine as T;
		if (name === 'intake') return { createOpener: () => ({}) } as T;
		throw new Error(`unexpected engine ${name}`);
	};
	const createPeerStagingTransports = ({ decisionSigner }: { decisionSigner: { sign: SignCallback } }) => ({
		registration: {
			decisionDigest: async () => publication,
			publishDecision: async () => {
				await decisionSigner.sign(publication);
				return 'cursor-1';
			},
			close: async () => undefined,
		},
		association: { close: async () => undefined },
	});
	return { getEngine, createPeerStagingTransports };
}

/** The screen's wiring (RegistrationRequestApprovalScreen.handleApprove): one action for resolveSign and review.sign. */
async function approveOneRegistration(action: SigningAction | undefined): Promise<void> {
	const world = makeApprovalWorld();
	const resolveSign = () => createDeviceSigner('Device User', action);
	const result = await approveRegistrationRequest({
		getEngine: world.getEngine as never,
		requestId: 'req-1',
		task: { id: 'task-1', signatureType: 'registrant' } as never,
		checklist: ['id'],
		resolveSign,
		review: {
			getEngine: world.getEngine as never,
			createPeerStagingTransports: world.createPeerStagingTransports as never,
			authorityId: 'auth-1',
			sign: async (digest: Uint8Array) => (await resolveSign())(digest),
			resolveVault: () => ({}) as never,
		},
		closesRequestId: null,
	});
	expect(result.published.kind).toBe('published');
}

describe('approve one registration', () => {
	it('iOS: ONE prompt for the batch, the vrg ceremony and the publish', async () => {
		install('ios');
		await runSigningAction((action) => approveOneRegistration(action));
		expect(native.prompts).toBe(1);
		expect(native.retained).toBeUndefined();
	});

	it('Android: two prompts, by design (the vrg digest covers the row signature; the per-use key cannot reuse a prompt)', async () => {
		install('android');
		await runSigningAction((action) => approveOneRegistration(action));
		expect(native.prompts).toBe(2);
	});

	it('negative control: the old wiring (no action) costs two prompts on iOS, which the one-prompt assertion rejects', async () => {
		install('ios');
		await approveOneRegistration(undefined);
		expect(native.prompts).toBe(2);
		expect(() => expect(native.prompts).toBe(1)).toThrow();
	});
});

// ---------------------------------------------------------------------------------------------------
// Confirm a ballot with one question and three options (SignatureTaskScreen -> signTask)
// ---------------------------------------------------------------------------------------------------

/** finalizeBallot signs one row per question and per option (signature-tasks-engine.ts). */
function makeBallotTasksEngine(listsRowDigests: boolean) {
	const rows = ['question-1', 'option-1', 'option-2', 'option-3'].map(d);
	return {
		getSignatureDigest: async () => d('ballot-header'),
		getBallotConfirmationRowDigests: listsRowDigests ? async () => rows : undefined,
		completeSignature: async (_task: unknown, result: { sign?: SignCallback }) => {
			for (const row of rows) await result.sign!(row);
		},
	};
}

async function confirmBallot(listsRowDigests: boolean, withAction: boolean): Promise<void> {
	const tasksEngine = makeBallotTasksEngine(listsRowDigests) as never;
	const task = { id: 'task-b', signatureType: 'ballot' } as never;
	if (!withAction) {
		await signTask({ tasksEngine, task, createSigner: () => createDeviceSigner('Device User') });
		return;
	}
	await runSigningAction((action) => signTask({ tasksEngine, task, createSigner: () => createDeviceSigner('Device User', action) }));
}

describe('confirm a ballot with 3 options', () => {
	it.each<PromptPlatform>(['ios', 'android'])('%s: ONE prompt for the header, the question and the three options', async (platform) => {
		install(platform);
		await confirmBallot(true, true);
		expect(native.prompts).toBe(1);
	});

	it('negative control: an engine that does not list its row digests (no Merkle batch) costs five prompts on Android', async () => {
		install('android');
		await confirmBallot(false, true);
		expect(native.prompts).toBe(5);
		expect(() => expect(native.prompts).toBe(1)).toThrow();
	});

	it('iOS: the signing action still makes that unbatched confirmation one prompt', async () => {
		install('ios');
		await confirmBallot(false, true);
		expect(native.prompts).toBe(1);
	});
});

// ---------------------------------------------------------------------------------------------------
// Peer Sync (BulkImportSyncScreen -> the app's peer sync binding -> the shared binding)
// ---------------------------------------------------------------------------------------------------

/**
 * One sync's signing, as the real engines sign it (attach-peer-sync-binding.ts syncNowOnce):
 *  - (b) each unpublished registration decision: one publish signature through the staging transport's
 *    decision signer (p2p-registration-transport.ts signs before it inserts);
 *  - (c) LEG 1, each new first-association request: issue the AttestationChallenge, the 'p'->'c'
 *    transition (covering the challenge), and publish the 'c' decision (association-engine.ts).
 * Nothing staged and nothing unpublished: no signature at all.
 */
function makeSyncWorld(opts: { unpublished: string[]; pendingAssociations: string[] }) {
	const publishedOnce = new Set<string>();
	const regEngine = {
		getRegistrationRequest: async () => undefined,
		submitRegistrationRequest: async () => 'ok',
		listUnpublishedRegistrationDecisions: async () => opts.unpublished.filter((id) => !publishedOnce.has(id)),
		publishRegistrationDecision: async (publisher: { publishDecision: (x: unknown) => Promise<string> }, requestId: string) => {
			const cursor = await publisher.publishDecision({ requestId, status: 'a', decidedAt: '2026-12-08T10:00:00.000Z' });
			publishedOnce.add(requestId);
			return { requestId, outcome: 'published', cursor };
		},
		completeDuplicateClosures: async () => ({ completed: [], failed: [] }),
	};
	const processed = new Set<string>();
	const assocEngine = {
		getAssociationRequest: async () => undefined,
		submitAssociationRequest: async () => 'ok',
		submitAssociationAttestation: async () => undefined,
		processPendingAssociationRequests: async (_authorityId: string, sign: SignCallback) => {
			let challengesIssued = 0;
			for (const id of opts.pendingAssociations) {
				if (processed.has(id)) continue;
				const challenge = await sign(d(`challenge-${id}`));
				await sign(covering(`transition-${id}`, challenge));
				await sign(d(`publish-c-${id}`));
				processed.add(id);
				challengesIssued++;
			}
			return { challengesIssued, associated: 0, rejected: 0 };
		},
		processPendingReassociations: async () => ({ challengesIssued: 0, associated: 0, rejected: 0, awaitingReview: 0 }),
	};
	const getEngine = async <T,>(name: string): Promise<T> => {
		if (name === 'intake') return { createOpener: () => ({}) } as T;
		if (name === 'registration') return regEngine as T;
		if (name === 'association') return assocEngine as T;
		throw new Error(`unexpected engine ${name}`);
	};
	const empty = { delivered: [], unreadable: [] };
	const createTransports = ({ decisionSigner }: { decisionSigner: { sign: SignCallback } }) => ({
		registration: {
			readStagedRequestsReport: async () => empty,
			publishDecision: async (decision: { requestId: string }) => {
				await decisionSigner.sign(d(`publish-decision-${decision.requestId}`));
				return 'cursor';
			},
			close: async () => undefined,
		},
		association: {
			readStagedRequestsReport: async () => empty,
			readStagedAttestationsReport: async () => empty,
			close: async () => undefined,
		},
	});
	return { getEngine, createTransports, regEngine };
}

function makeBinding(
	world: ReturnType<typeof makeSyncWorld>,
	withAction: boolean,
	createActionSigner = (action: SigningAction) => createDeviceSigner('Device User', action),
) {
	return createPeerSyncBinding({
		getEngine: world.getEngine as never,
		createTransports: world.createTransports as never,
		createSigner: () => createDeviceSigner('Device User'),
		resolveVault: () => ({}) as never,
		...(withAction ? { createActionSigner } : {}),
	});
}

describe('Peer Sync', () => {
	it.each<PromptPlatform>(['ios', 'android'])('%s: a read-only sync (nothing staged, nothing to publish) prompts ZERO times', async (platform) => {
		install(platform);
		const binding = makeBinding(makeSyncWorld({ unpublished: [], pendingAssociations: [] }), true);
		await binding.syncNow({ authorityId: 'auth-1' });
		await binding.readCounts?.({ authorityId: 'auth-1' });
		expect(native.prompts).toBe(0);
	});

	it('iOS: one sync that publishes a decision and issues three challenges (10 signatures) costs ONE prompt', async () => {
		install('ios');
		const binding = makeBinding(makeSyncWorld({ unpublished: ['req-1'], pendingAssociations: ['a1', 'a2', 'a3'] }), true);
		await binding.syncNow({ authorityId: 'auth-1' });
		expect(native.signed).toHaveLength(10);
		expect(native.prompts).toBe(1);
		expect(native.retained).toBeUndefined();
	});

	it('iOS: each sync is its own action (one prompt each when both sign); a following sync with nothing new prompts zero times', async () => {
		install('ios');
		const world = makeSyncWorld({ unpublished: ['req-1'], pendingAssociations: ['a1'] });
		const binding = makeBinding(world, true);
		await binding.syncNow({ authorityId: 'auth-1' });
		await binding.syncNow({ authorityId: 'auth-1' });
		expect(native.prompts).toBe(1);
	});

	it('iOS: two overlapping syncs never share an action: the second starts after the first ended, with its own (one prompt each)', async () => {
		install('ios');
		const world = makeSyncWorld({ unpublished: [], pendingAssociations: [] });
		// Each sync finds one new decision to publish.
		const perSync = [['req-1'], ['req-2']];
		world.regEngine.listUnpublishedRegistrationDecisions = async () => perSync.shift() ?? [];
		const actions: SigningAction[] = [];
		const endedBeforeNext: boolean[] = [];
		const binding = makeBinding(world, true, (action) => {
			if (actions.length > 0) endedBeforeNext.push(actions[actions.length - 1]!.ended);
			actions.push(action);
			return createDeviceSigner('Device User', action);
		});
		await Promise.all([binding.syncNow({ authorityId: 'auth-1' }), binding.syncNow({ authorityId: 'auth-1' })]);
		expect(actions).toHaveLength(2);
		expect(actions[0]).not.toBe(actions[1]);
		expect(endedBeforeNext).toEqual([true]);
		expect(native.prompts).toBe(2);
	});

	it('Android: the same sync costs one prompt per signature (10), by design', async () => {
		install('android');
		const binding = makeBinding(makeSyncWorld({ unpublished: ['req-1'], pendingAssociations: ['a1', 'a2', 'a3'] }), true);
		await binding.syncNow({ authorityId: 'auth-1' });
		expect(native.prompts).toBe(10);
	});

	it('negative control: the old wiring (no createActionSigner) costs ten prompts on iOS, which the one-prompt assertion rejects', async () => {
		install('ios');
		const binding = makeBinding(makeSyncWorld({ unpublished: ['req-1'], pendingAssociations: ['a1', 'a2', 'a3'] }), false);
		await binding.syncNow({ authorityId: 'auth-1' });
		expect(native.prompts).toBe(10);
		expect(() => expect(native.prompts).toBe(1)).toThrow();
	});
});

// ---------------------------------------------------------------------------------------------------
// Approve a device change (AssociationRequestApprovalScreen -> decideReassociation)
// ---------------------------------------------------------------------------------------------------

/**
 * Re-association approve at a vrg threshold of 1 (reassociation/driver.ts): issue the AttestationChallenge,
 * the 'p'->'c' transition covering it, then publish the 'c' AssociationDecision through the review
 * session's association transport, whose decision signer is the screen's session signer.
 */
async function approveDeviceChange(action: SigningAction | undefined): Promise<void> {
	// The screen's wiring: the decision signer and the session's publish signer resolve the same action.
	const resolve = () => createDeviceSigner('Device User', action);
	const sessionSign: SignCallback = async (digest) => (await resolve())(digest);
	const association = {
		publishDecision: async () => {
			await sessionSign(d('publish-c'));
		},
	};
	const engine = {
		approveReassociation: async (_id: string, _o: unknown, sign: SignCallback, transport: typeof association) => {
			const challenge = await sign(d('challenge'));
			await sign(covering('transition', challenge));
			await transport.publishDecision();
			return { outcome: 'challenge-issued' };
		},
	};
	await decideReassociation({
		engine: engine as never,
		session: { association, opener: {} } as never,
		requestId: 'arq-1',
		kind: 'approve',
		registrantId: 'reg-1',
		sign: await resolve(),
	});
}

describe('approve a device change', () => {
	it('iOS: ONE prompt for the challenge, the transition and the publish', async () => {
		install('ios');
		await runSigningAction((action) => approveDeviceChange(action));
		expect(native.prompts).toBe(1);
	});

	it('Android: three prompts, by design (chained digests; per-use key)', async () => {
		install('android');
		await runSigningAction((action) => approveDeviceChange(action));
		expect(native.prompts).toBe(3);
	});

	it('negative control: the old wiring costs three prompts on iOS, which the one-prompt assertion rejects', async () => {
		install('ios');
		await approveDeviceChange(undefined);
		expect(native.prompts).toBe(3);
		expect(() => expect(native.prompts).toBe(1)).toThrow();
	});
});
