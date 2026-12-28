/**
 * ResultsScreen.test.tsx — the Voter results screen picks the Timeline's election, computes its results through
 * the 'electionResults' engine, and renders each outcome. Mounted inside a real ThemeProvider with real Voter i18n.
 * The engine itself is covered by vote-engine's election-results.spec.ts.
 */
import React from 'react';
import renderer from 'react-test-renderer';
import {Text} from 'react-native';
import {ThemeProvider} from '@react-navigation/native';
import i18n from '../../../i18n';
import {lightTheme} from '../../../theme/themes';

const ELECTION_ID = 'election-1';

const TALLIED = {
	status: 'tallied',
	electionId: ELECTION_ID,
	revision: 1,
	threshold: 2,
	keyholdersUsed: 2,
	blockCount: 1,
	totals: {blocks: 1, entries: 3, valid: 3, invalid: 0, excluded: 0, undecryptable: 0, disputed: 0},
	ballots: [
		{
			ballotId: 'ballot-1',
			description: 'Fruit poll',
			votes: 3,
			valid: 3,
			invalid: 0,
			excluded: 0,
			disputed: 0,
			questions: [
				{
					code: 'Q1', title: 'Favourite fruit', type: 'select', counted: true, answered: 3, blank: 0,
					options: [
						{code: 'A', title: 'Apple', count: 2},
						{code: 'B', title: 'Banana', count: 1},
						{code: 'C', title: 'Mango', count: 0},
					],
				},
			],
		},
	],
	disputed: [],
	tallyRoot: 'ab',
	blockRoot: 'cd',
	tally: {},
};

let mockResults: unknown = TALLIED;
// The officer-published tally (ElectionTally) the phone reads back; an Error makes the engine unavailable.
let mockPublication: unknown = null;
const mockReadPublishedTally = jest.fn(async (_id: string, _rev: number, _recomputed: unknown) => mockPublication);
const PUBLISHED = {
	electionId: 'e', revision: 1, blockRoot: 'cd', tallyRoot: 'ab', blockCount: 1, publishedAt: '2026-11-02T10:00:00.000Z',
	publisherUserId: 'officer-1', publisherKey: '02aa', signatureValid: true, treeCheck: {ok: true}, matchesRecomputed: true, tally: {},
};
let mockElections: Array<{id: string}> = [{id: ELECTION_ID}];
const mockGetElectionResults = jest.fn(async (_id: string) => {
	if (mockResults instanceof Error) throw mockResults;
	return mockResults;
});
const mockGetEngine = jest.fn(async (name: string) => {
	if (name === 'elections') {
		return {getElections: async () => mockElections.map(e => ({...e, title: 't', authorityName: 'a', date: Date.now() + 86_400_000, type: 'adhoc'}))};
	}
	if (name === 'electionResults') return {getElectionResults: mockGetElectionResults};
	if (name === 'tallyPublication') {
		if (mockPublication instanceof Error) throw mockPublication;
		return {readPublishedTally: mockReadPublishedTally};
	}
	throw new Error(`unexpected getEngine call: ${name}`);
});

jest.mock('../../../providers/VoterAppProvider', () => ({
	useVoterApp: () => ({getEngine: mockGetEngine, seededElectionId: undefined}),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const ResultsScreen = require('../ResultsScreen').default;

const mounted: renderer.ReactTestRenderer[] = [];

async function mount() {
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(
			<ThemeProvider value={lightTheme}>
				<ResultsScreen />
			</ThemeProvider>,
		);
		for (let i = 0; i < 30; i++) await Promise.resolve();
	});
	mounted.push(tr);
	return tr;
}

function text(tr: renderer.ReactTestRenderer, testID: string): string {
	const node = tr.root.findAll(n => n.props?.testID === testID && n.type === Text)[0];
	if (!node) throw new Error(`no ${testID}`);
	const parts: string[] = [];
	const walk = (n: renderer.ReactTestInstance | string) => {
		if (typeof n === 'string') parts.push(n);
		else n.children.forEach(walk);
	};
	walk(node);
	return parts.join('');
}

const has = (tr: renderer.ReactTestRenderer, testID: string) => tr.root.findAll(n => n.props?.testID === testID).length > 0;

beforeEach(async () => {
	mockResults = TALLIED;
	mockPublication = null;
	mockElections = [{id: ELECTION_ID}];
	mockGetElectionResults.mockClear();
	mockReadPublishedTally.mockClear();
	await renderer.act(async () => {
		await i18n.changeLanguage('en');
	});
});

afterEach(() => {
	for (const tr of mounted.splice(0)) renderer.act(() => tr.unmount());
});

describe('ResultsScreen', () => {
	it('counts the picked election and shows each option with its share', async () => {
		const tr = await mount();
		expect(mockGetElectionResults).toHaveBeenCalledWith(ELECTION_ID);
		expect(text(tr, 'results-valid-total')).toBe('Valid votes: 3');
		expect(text(tr, 'results-count-Q1-A')).toBe('2 (67%)');
		expect(text(tr, 'results-count-Q1-B')).toBe('1 (33%)');
		expect(text(tr, 'results-count-Q1-C')).toBe('0 (0%)');
		expect(has(tr, 'results-not-counted')).toBe(false);
	});

	it('says nothing about disputed voters when there are none', async () => {
		const tr = await mount();
		expect(has(tr, 'results-disputed-ballot-1')).toBe(false);
	});

	it('shows the disputed voters of a ballot, and that only the first vote recorded is counted', async () => {
		const ballot = {...TALLIED.ballots[0]!, disputed: 2};
		mockResults = {
			...TALLIED,
			totals: {...TALLIED.totals, disputed: 2},
			ballots: [ballot],
			disputed: [{ballotId: 'ballot-1', registrantId: 'reg-1'}, {ballotId: 'ballot-1', registrantId: 'reg-2'}],
		};
		const tr = await mount();
		expect(text(tr, 'results-disputed-ballot-1')).toBe('2 voters disputed: each sent two different votes. Only the first one recorded is counted.');
		// the counts are the engine's, unchanged; no registrant id reaches the voter's screen
		expect(text(tr, 'results-valid-total')).toBe('Valid votes: 3');
		expect(JSON.stringify(tr.toJSON())).not.toContain('reg-1');
	});

	it('uses the singular for one disputed voter, and Spanish copy in Spanish', async () => {
		mockResults = {...TALLIED, ballots: [{...TALLIED.ballots[0]!, disputed: 1}], disputed: [{ballotId: 'ballot-1', registrantId: 'reg-1'}]};
		const tr = await mount();
		expect(text(tr, 'results-disputed-ballot-1')).toBe('1 voter disputed: sent two different votes. Only the first one recorded is counted.');
		await renderer.act(async () => {
			await i18n.changeLanguage('es');
		});
		expect(text(tr, 'results-disputed-ballot-1')).toBe('1 votante en disputa: envió dos votos diferentes. Solo se cuenta el primero registrado.');
	});

	it('shows the locked state and the released count before the keys are released', async () => {
		mockResults = {status: 'awaiting-keys', electionId: ELECTION_ID, phase: 'releasing', revision: 1, threshold: 2, participants: 2, releasedCount: 1, releasingKeysAt: null};
		const tr = await mount();
		expect(has(tr, 'results-awaiting-keys')).toBe(true);
		expect(text(tr, 'results-released-count')).toBe('1 of 2 needed keys released');
	});

	it('explains a refusal in plain words and never shows the engine reason code', async () => {
		mockResults = {status: 'unavailable', electionId: ELECTION_ID, reason: 'secret-mismatch', detail: 'x'};
		const tr = await mount();
		expect(text(tr, 'results-unavailable-reason')).toBe("The released key shares don't match this election's key, so the votes can't be decrypted.");
		expect(text(tr, 'results-unavailable-reason')).not.toContain('secret-mismatch');
	});

	it.each([
		['election-key-inconsistent', "The released key shares don't match this election's key, so the votes can't be decrypted."],
		['insufficient-shares', "The election key couldn't be rebuilt from the key shares this phone has received."],
		['no-timeline', "This phone doesn't have the current version of the election yet. Wait a minute, then tap Refresh."],
		['duplicate-block', "Some of the vote data on this phone didn't pass its checks, so it can't be counted."],
		['read-failed', "This phone couldn't read the election data. Try again in a moment."],
		['some-future-code', "The votes can't be counted on this phone right now."],
	])('maps reason %s to plain copy', async (reason, copy) => {
		mockResults = {status: 'unavailable', electionId: ELECTION_ID, reason, detail: 'x'};
		const tr = await mount();
		expect(text(tr, 'results-unavailable-reason')).toBe(copy);
		expect(text(tr, 'results-unavailable-reason')).not.toContain(reason);
	});

	it('every plain-copy key exists in English and Spanish', () => {
		for (const k of ['keyMismatch', 'keyNotRebuilt', 'electionIncomplete', 'voteDataFailed', 'readFailed', 'general']) {
			const key = `results.unavailable.${k}`;
			expect(i18n.getResource('en', 'timeline', key)).toEqual(expect.any(String));
			expect(i18n.getResource('es', 'timeline', key)).toEqual(expect.any(String));
			expect(i18n.getResource('es', 'timeline', key)).not.toBe(i18n.getResource('en', 'timeline', key));
		}
	});

	it('says there is no election when the phone has none, without computing anything', async () => {
		mockElections = [];
		const tr = await mount();
		expect(has(tr, 'results-no-election')).toBe(true);
		expect(mockGetElectionResults).not.toHaveBeenCalled();
	});

	it('shows a failure when the engine throws, and Refresh computes again', async () => {
		mockResults = new Error('boom');
		const tr = await mount();
		expect(has(tr, 'results-failed')).toBe(true);
		mockResults = TALLIED;
		const refresh = tr.root.findAll(n => n.props?.testID === 'results-refresh' && typeof n.props.onPress === 'function')[0]!;
		await renderer.act(async () => {
			refresh.props.onPress();
			for (let i = 0; i < 30; i++) await Promise.resolve();
		});
		expect(mockGetElectionResults).toHaveBeenCalledTimes(2);
		expect(text(tr, 'results-valid-total')).toBe('Valid votes: 3');
	});

	it('says no vote blocks have reached the phone (never a bare 0) when it has none yet', async () => {
		mockResults = {...TALLIED, blockCount: 0, totals: {...TALLIED.totals, blocks: 0, entries: 0, valid: 0}};
		const tr = await mount();
		expect(has(tr, 'results-no-blocks')).toBe(true);
		expect(has(tr, 'results-valid-total')).toBe(false);
	});

	it('says no votes were cast (not "wait and refresh") once an officer published a checked count of zero blocks', async () => {
		mockResults = {...TALLIED, blockCount: 0, totals: {...TALLIED.totals, blocks: 0, entries: 0, valid: 0}};
		mockPublication = {...PUBLISHED, blockCount: 0};
		const tr = await mount();
		expect(text(tr, 'results-no-votes-cast')).toBe('No votes were cast in this election.');
		expect(has(tr, 'results-no-blocks')).toBe(false);
	});

	it('keeps the wait line for zero blocks when the published zero count fails its checks', async () => {
		mockResults = {...TALLIED, blockCount: 0, totals: {...TALLIED.totals, blocks: 0, entries: 0, valid: 0}};
		mockPublication = {...PUBLISHED, blockCount: 0, signatureValid: false};
		const tr = await mount();
		expect(has(tr, 'results-no-blocks')).toBe(true);
		expect(has(tr, 'results-no-votes-cast')).toBe(false);
	});

	it('says the official count is not published yet, after reading the published tally with this phone\'s own tree', async () => {
		const tr = await mount();
		expect(mockReadPublishedTally).toHaveBeenCalledWith((TALLIED as {electionId: string}).electionId, 1, TALLIED.tally);
		expect(text(tr, 'results-not-published')).toBe('An election officer has not published the official count yet.');
		expect(has(tr, 'results-published')).toBe(false);
	});

	it('says the published count matches this phone when its checks pass and its roots equal the recount', async () => {
		mockPublication = PUBLISHED;
		const tr = await mount();
		expect(text(tr, 'results-published-matches')).toContain('It matches the count on this phone.');
		expect(has(tr, 'results-not-published')).toBe(false);
	});

	// todo 2026-11-23-voter-results-date-follows-phone-locale: the published date follows the app's language,
	// never the phone's locale (stubbed here so a device-locale format would show up as DEVICE-LOCALE).
	it.each([
		['en', 'November'],
		['es', 'noviembre'],
	])('formats the published date in the app language (%s)', async (lng, month) => {
		const deviceLocale = jest.spyOn(Date.prototype, 'toLocaleString').mockReturnValue('DEVICE-LOCALE');
		try {
			await renderer.act(async () => {
				await i18n.changeLanguage(lng);
			});
			mockPublication = PUBLISHED;
			const tr = await mount();
			const line = text(tr, 'results-published-matches');
			expect(line).toContain(month);
			expect(line).toContain('2026');
			expect(line).not.toContain('DEVICE-LOCALE');
		} finally {
			deviceLocale.mockRestore();
		}
	});

	it('names both block counts when the published count differs from this phone\'s', async () => {
		mockPublication = {...PUBLISHED, blockCount: 4, matchesRecomputed: false};
		const tr = await mount();
		expect(text(tr, 'results-published-differs')).toBe(
			'An election officer published a count from 4 vote blocks, and this phone counted 1. This phone may not have every vote block yet.',
		);
	});

	it('warns not to rely on a published count whose signature or tree check fails, even if its roots match', async () => {
		mockPublication = {...PUBLISHED, signatureValid: false};
		let tr = await mount();
		expect(has(tr, 'results-published-invalid')).toBe(true);
		expect(has(tr, 'results-published-matches')).toBe(false);
		mockPublication = {...PUBLISHED, treeCheck: {ok: false, reason: 'root-mismatch', detail: 'x'}};
		tr = await mount();
		expect(tr.root.findAll(n => n.props?.testID === 'results-published-invalid').length).toBeGreaterThan(0);
	});

	it('shows the results with no publication line when the published tally cannot be read', async () => {
		mockPublication = new Error('no engine');
		const tr = await mount();
		expect(text(tr, 'results-valid-total')).toBe('Valid votes: 3');
		expect(has(tr, 'results-not-published')).toBe(false);
		expect(has(tr, 'results-published')).toBe(false);
	});

	it('renders in Spanish', async () => {
		await renderer.act(async () => {
			await i18n.changeLanguage('es');
		});
		const tr = await mount();
		expect(text(tr, 'results-valid-total')).toBe('Votos válidos: 3');
	});
});
