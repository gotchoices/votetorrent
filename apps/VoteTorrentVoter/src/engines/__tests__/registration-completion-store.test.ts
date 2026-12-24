/**
 * registration-completion-store: the record that this phone finished registering for an election, and
 * the read that says whether a fresh registration would replace the voting key that registration uses
 * (run 2026-12-08 finding 11: a re-registration on the emulator rotated its Android key and cost the
 * voter their vote).
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
	REGISTRATION_COMPLETION_KEY,
	clearRegistrationCompletion,
	findCompletedRegistrationAtRisk,
	readRegistrationCompletion,
	writeRegistrationCompletion,
} from '../registration-completion-store';
import type {RegistrationCompletionRecord} from '../registration-completion-store';

const RECORD: RegistrationCompletionRecord = {
	version: 1,
	electionId: 'election-1',
	authorityId: 'authority-1',
	registrantId: 'registrant-1',
	deviceKey: 'P256_PUB',
	completedAt: '2026-12-08T08:03:50.000Z',
};

function keyError(code: string) {
	return Object.assign(new Error('no key'), {code});
}

function deps(options: {
	elections?: Array<{id: string; date: number}> | Error;
	key?: string | Error;
	fallbackElectionId?: string;
} = {}) {
	const getElections = jest.fn(async () => {
		const e = options.elections ?? [{id: 'election-1', date: Date.now()}];
		if (e instanceof Error) throw e;
		return e;
	});
	const getCurrentDeviceKey = jest.fn(async () => {
		const k = options.key ?? 'P256_PUB';
		if (k instanceof Error) throw k;
		return {publicKey: k};
	});
	const getEngine = jest.fn(async (name: string) => {
		if (name === 'elections') return {getElections};
		throw new Error(`unexpected engine ${name}`);
	});
	return {
		getEngine: getEngine as unknown as <T>(engineName: string) => Promise<T>,
		getCurrentDeviceKey,
		fallbackElectionId: options.fallbackElectionId,
		getElections,
	};
}

beforeEach(async () => {
	await AsyncStorage.clear();
});

describe('registration completion record', () => {
	it('round-trips, keeping only its known fields', async () => {
		await writeRegistrationCompletion({...RECORD, name: 'Jane Doe'} as RegistrationCompletionRecord);
		expect(await readRegistrationCompletion()).toEqual(RECORD);
		expect(JSON.parse((await AsyncStorage.getItem(REGISTRATION_COMPLETION_KEY)) as string)).not.toHaveProperty('name');
	});

	it('reads a missing, malformed or unparsable record as none', async () => {
		expect(await readRegistrationCompletion()).toBeNull();
		await AsyncStorage.setItem(REGISTRATION_COMPLETION_KEY, JSON.stringify({...RECORD, deviceKey: ''}));
		expect(await readRegistrationCompletion()).toBeNull();
		await AsyncStorage.setItem(REGISTRATION_COMPLETION_KEY, JSON.stringify({...RECORD, completedAt: 'not a time'}));
		expect(await readRegistrationCompletion()).toBeNull();
		await AsyncStorage.setItem(REGISTRATION_COMPLETION_KEY, '{');
		expect(await readRegistrationCompletion()).toBeNull();
	});

	it('clear removes it', async () => {
		await writeRegistrationCompletion(RECORD);
		await clearRegistrationCompletion();
		expect(await AsyncStorage.getItem(REGISTRATION_COMPLETION_KEY)).toBeNull();
	});
});

describe('findCompletedRegistrationAtRisk', () => {
	it('no record: null, and reads neither the key nor the election', async () => {
		const d = deps();
		expect(await findCompletedRegistrationAtRisk(d)).toBeNull();
		expect(d.getCurrentDeviceKey).not.toHaveBeenCalled();
		expect(d.getElections).not.toHaveBeenCalled();
	});

	it('same election and the same key still on the phone: the record (a new registration would replace it)', async () => {
		await writeRegistrationCompletion(RECORD);
		expect(await findCompletedRegistrationAtRisk(deps())).toEqual(RECORD);
	});

	it('the phone holds another key already: null (nothing left to protect)', async () => {
		await writeRegistrationCompletion(RECORD);
		expect(await findCompletedRegistrationAtRisk(deps({key: 'OTHER_KEY'}))).toBeNull();
	});

	it.each(['DEVICE_KEY_ABSENT', 'DEVICE_KEY_INVALIDATED'])('the key is gone (%s): null', async code => {
		await writeRegistrationCompletion(RECORD);
		expect(await findCompletedRegistrationAtRisk(deps({key: keyError(code)}))).toBeNull();
	});

	it('any other key-read failure keeps the record: ask before replacing, never after', async () => {
		await writeRegistrationCompletion(RECORD);
		expect(await findCompletedRegistrationAtRisk(deps({key: new Error('keystore busy')}))).toEqual(RECORD);
	});

	it('the network lists another election: null (that one needs its own registration)', async () => {
		await writeRegistrationCompletion(RECORD);
		expect(await findCompletedRegistrationAtRisk(deps({elections: [{id: 'election-2', date: Date.now()}]}))).toBeNull();
	});

	it('the election read fails or lists nothing: the record is kept', async () => {
		await writeRegistrationCompletion(RECORD);
		expect(await findCompletedRegistrationAtRisk(deps({elections: new Error('QuereusError')}))).toEqual(RECORD);
		expect(await findCompletedRegistrationAtRisk(deps({elections: []}))).toEqual(RECORD);
	});

	it('an empty list falls back to the dev seed election, as the ceremony does', async () => {
		await writeRegistrationCompletion(RECORD);
		expect(await findCompletedRegistrationAtRisk(deps({elections: [], fallbackElectionId: 'election-seed'}))).toBeNull();
		expect(await findCompletedRegistrationAtRisk(deps({elections: [], fallbackElectionId: 'election-1'}))).toEqual(RECORD);
	});
});
