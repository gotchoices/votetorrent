/**
 * useRegistrationFormFields reports where the questions came from, so the form shows the default
 * questions only for an election that has none of its own.
 */
import React from 'react';
import renderer from 'react-test-renderer';

let mockElectionId: string | undefined = 'e1';
let mockHasNetwork = true;
let mockIsConnecting = false;
let mockRows: unknown[] | Error = [];
const mockGetFields = jest.fn(async () => {
	if (mockRows instanceof Error) throw mockRows;
	return mockRows;
});

jest.mock('../../providers/VoterAppProvider', () => ({
	useVoterApp: () => ({
		getEngine: mockGetEngine,
		seededElectionId: undefined,
		hasNetwork: mockHasNetwork,
		isConnecting: mockIsConnecting,
	}),
}));
const mockGetEngine = jest.fn(async () => ({getElectionRegistrationFields: mockGetFields}));
jest.mock('../../engines/election-read', () => ({
	resolveCurrentElectionId: jest.fn(async () => mockElectionId),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {useRegistrationFormFields} = require('../useRegistrationFormFields');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const {resolveCurrentElectionId: mockResolve} = require('../../engines/election-read');

let latest: any;
function Probe() {
	latest = useRegistrationFormFields();
	return null;
}

let tree: renderer.ReactTestRenderer | undefined;
async function mount() {
	await renderer.act(async () => {
		tree = renderer.create(<Probe />);
	});
	return latest;
}

beforeEach(() => {
	mockElectionId = 'e1';
	mockRows = [];
	mockHasNetwork = true;
	mockIsConnecting = false;
	mockGetFields.mockClear();
	mockGetEngine.mockClear();
	mockResolve.mockClear();
});

describe('useRegistrationFormFields', () => {
	it('the election\'s own rows give source "election"', async () => {
		mockRows = [{fieldName: 'District', tier: 'public', requirement: 'required'}];
		const s = await mount();
		expect(s.source).toBe('election');
		expect(s.fields.map((f: any) => f.fieldName)).toEqual(['District']);
	});

	it('an election with no rows gives the default questions with source "defaults"', async () => {
		const s = await mount();
		expect(s.source).toBe('defaults');
		expect(s.fields.length).toBeGreaterThan(0);
	});

	it('no election on the phone gives "no-election" and reads no questions', async () => {
		mockElectionId = undefined;
		const s = await mount();
		expect(s.source).toBe('no-election');
		expect(mockGetFields).not.toHaveBeenCalled();
	});

	it('a failed read gives "failed", and retry reads again', async () => {
		mockRows = new Error('strand not reachable');
		const s = await mount();
		expect(s.source).toBe('failed');
		mockRows = [{fieldName: 'District', tier: 'public', requirement: 'required'}];
		await renderer.act(async () => {
			s.retry();
		});
		expect(latest.source).toBe('election');
		expect(mockGetFields).toHaveBeenCalledTimes(2);
	});

	it('no network joined gives "no-election" (not "failed") and touches no engine', async () => {
		// With no network open the real elections read throws ("Network context not established"),
		// which used to surface as "failed"; it must not be reached at all.
		mockHasNetwork = false;
		const s = await mount();
		expect(s.source).toBe('no-election');
		expect(s.loaded).toBe(true);
		expect(mockResolve).not.toHaveBeenCalled();
		expect(mockGetEngine).not.toHaveBeenCalled();
	});

	it('a joined network that is still connecting is read normally', async () => {
		mockHasNetwork = false;
		mockIsConnecting = true;
		mockRows = [{fieldName: 'District', tier: 'public', requirement: 'required'}];
		const s = await mount();
		expect(s.source).toBe('election');
		expect(mockResolve).toHaveBeenCalledTimes(1);
	});

	it('joining a network afterwards reads the election\'s questions', async () => {
		mockHasNetwork = false;
		const s = await mount();
		expect(s.source).toBe('no-election');
		mockHasNetwork = true;
		mockRows = [{fieldName: 'District', tier: 'public', requirement: 'required'}];
		await renderer.act(async () => {
			tree!.update(<Probe />);
		});
		expect(latest.source).toBe('election');
	});
});
