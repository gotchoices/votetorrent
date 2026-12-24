/**
 * SendVoteCard (spike 102): the receipt's "Send your vote" card shows each ballot's pooling status
 * as the send flow reports it, says when everything is sent, maps every refusal to plain copy, and
 * never shows raw error text.
 */
import React from 'react';
import renderer from 'react-test-renderer';
import {Platform, StyleSheet} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {NavigationContainer} from '@react-navigation/native';
jest.mock('../../../providers/VoterAppProvider');
jest.mock('@votetorrent/attestation-native', () => ({}));
jest.mock('../../../engines/vote-send-flow', () => ({runVoteSendFlow: jest.fn()}));
import {VoterAppProvider} from '../../../providers/VoterAppProvider';
import {runVoteSendFlow} from '../../../engines/vote-send-flow';
import {recordVoteSent} from '../../../engines/vote-sent-store';
import SendVoteCard from '../SendVoteCard';
import {darkTheme, lightTheme} from '../../../theme/themes';
import i18n from '../../../i18n';

let tr: renderer.ReactTestRenderer | null = null;
const onAllSent = jest.fn();

async function flush() {
	for (let i = 0; i < 6; i++) {
		await renderer.act(async () => { await new Promise<void>(r => setTimeout(r, 0)); });
	}
}
async function mount(ballotIds = ['b1', 'b2'], theme = lightTheme) {
	await renderer.act(async () => {
		tr = renderer.create(
			<NavigationContainer theme={theme}>
				<VoterAppProvider>
					<SendVoteCard electionId="e1" electionRevision={1} envelope={{} as never} ballotIds={ballotIds} onAllSentChange={onAllSent} />
				</VoterAppProvider>
			</NavigationContainer>,
		);
	});
	await flush();
}
const hosts = (id: string) => tr!.root.findAll(n => typeof n.type === 'string' && n.props.testID === id);
const textOf = (n: renderer.ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(c => textOf(c as renderer.ReactTestInstance)).join(''));
const text = (id: string) => textOf(hosts(id)[0]!);
async function press(id: string) {
	const node = tr!.root.findAllByProps({testID: id}).find(n => typeof n.props.onPress === 'function');
	await renderer.act(async () => { node!.props.onPress(); });
	await flush();
}

beforeEach(async () => {
	await AsyncStorage.clear();
	await i18n.changeLanguage('en');
	jest.clearAllMocks();
});
const realOS = Platform.OS;
const setOS = (os: 'ios' | 'android') => Object.defineProperty(Platform, 'OS', {value: os, configurable: true});
afterEach(() => { renderer.act(() => tr?.unmount()); tr = null; setOS(realOS as 'ios'); });
const allText = () => JSON.stringify(tr!.toJSON());

describe('SendVoteCard', () => {
	// todo 2026-11-23-voter-send-vote-label-dark-mode-contrast: the label sits on the primary fill, so it takes
	// the fixed on-fill token `light` (as every other primary CTA does), never `background`, which is
	// near-black in dark mode.
	it.each([['light', lightTheme], ['dark', darkTheme]] as const)('the Send label uses the on-fill colour in the %s theme', async (_name, theme) => {
		await mount(['b1'], theme);
		const button = hosts('send-vote')[0]!;
		expect(StyleSheet.flatten(button.props.style).backgroundColor).toBe(theme.colors.primary);
		const label = hosts('send-vote-label')[0]!;
		expect(StyleSheet.flatten(label.props.style).color).toBe(theme.colors.light);
		expect(StyleSheet.flatten(label.props.style).color).not.toBe(theme.colors.background);
	});

	it('shows each ballot\'s status as the flow reports it, then "sent"', async () => {
		(runVoteSendFlow as jest.Mock).mockImplementation(async (deps: {onStatus: (b: string, s: unknown) => void}) => {
			deps.onStatus('b1', {phase: 'waiting', size: 2});
			deps.onStatus('b2', {phase: 'confirming'});
			return {kind: 'done', ballots: [{ballotId: 'b1', status: {phase: 'sent', cid: 'c1'}}, {ballotId: 'b2', status: {phase: 'sent', cid: 'c2'}}]};
		});
		await mount();
		expect(hosts('send-all-sent')).toHaveLength(0);
		await press('send-vote');
		expect(text('send-all-sent')).toBe('Your vote has been sent to the election.');
		expect(text('send-ballot-0')).toBe('Ballot 1: Sent to the election.');
		expect(hosts('send-vote')).toHaveLength(0);
		expect(onAllSent).toHaveBeenLastCalledWith(true);
	});

	// Run 2026-12-08 finding 2: two ready voters could not send, and "3 needed" did not say why or what to do.
	it.each([
		[1, "once 2 more voters are sending at the same time (1 of 3 so far)"],
		[2, "once 1 more voter is sending at the same time (2 of 3 so far)"],
	])('a vote waiting in a pool of %i says it is saved, how many more must send at once, and what a close means', async (size, needed) => {
		(runVoteSendFlow as jest.Mock).mockImplementation((deps: {onStatus: (b: string, s: unknown) => void}) => {
			deps.onStatus('b1', {phase: 'waiting', size});
			return new Promise(() => undefined);
		});
		await mount(['b1']);
		await press('send-vote');
		const line = text('send-ballot-0');
		expect(line).toContain('Saved on this phone, not sent yet.');
		expect(line).toContain(needed);
		expect(line).toContain('Keep this screen open.');
		expect(line).toContain('If voting closes first, your vote is not sent and will not be counted.');
		expect(line).not.toContain('needed)');
	});

	it('a pool already at the minimum says it is sent shortly', async () => {
		(runVoteSendFlow as jest.Mock).mockImplementation((deps: {onStatus: (b: string, s: unknown) => void}) => {
			deps.onStatus('b1', {phase: 'waiting', size: 3});
			return new Promise(() => undefined);
		});
		await mount(['b1']);
		await press('send-vote');
		expect(text('send-ballot-0')).toBe('Saved on this phone. Enough voters are sending now, so it is sent shortly. Keep this screen open.');
	});

	it('the waiting line reads in Spanish too', async () => {
		await i18n.changeLanguage('es');
		(runVoteSendFlow as jest.Mock).mockImplementation((deps: {onStatus: (b: string, s: unknown) => void}) => {
			deps.onStatus('b1', {phase: 'waiting', size: 2});
			return new Promise(() => undefined);
		});
		await mount(['b1']);
		await press('send-vote');
		expect(text('send-ballot-0')).toContain('cuando 1 votante más esté enviando al mismo tiempo (2 de 3 hasta ahora)');
	});

	it('a ballot whose pool never filled says so and offers a retry', async () => {
		(runVoteSendFlow as jest.Mock).mockResolvedValue({kind: 'done', ballots: [{ballotId: 'b1', status: {phase: 'not-sent', reason: 'voting-closed'}}]});
		await mount(['b1']);
		await press('send-vote');
		expect(text('send-ballot-0')).toContain('Not sent: voting closed before enough voters were ready');
		expect(text('send-ballot-0')).toContain('so this vote was not counted');
		expect(textOf(tr!.root.findAllByProps({testID: 'send-vote'}).find(n => typeof n.type === 'string')!)).toBe('Try again');
		expect(onAllSent).toHaveBeenLastCalledWith(false);
	});

	it('maps refusals to plain copy, never raw text', async () => {
		for (const [kind, copy] of [
			['no-network', "This phone isn't connected to an election network yet"],
			['canceled', 'Sending was cancelled'],
			['failed', "We couldn't send your vote"],
			['rendezvous-unreachable', "We couldn't send your vote"],
		] as const) {
			(runVoteSendFlow as jest.Mock).mockResolvedValueOnce({kind});
			await mount(['b1']);
			await press('send-vote');
			expect(text('send-outcome')).toContain(copy);
			renderer.act(() => tr?.unmount());
		}
		(runVoteSendFlow as jest.Mock).mockRejectedValueOnce(new Error('StreamStateError: raw internals'));
		await mount(['b1']);
		await press('send-vote');
		expect(text('send-outcome')).not.toContain('StreamStateError');
	});

	it('two taps in one frame start one send (IN-04)', async () => {
		let finish: (r: unknown) => void = () => undefined;
		(runVoteSendFlow as jest.Mock).mockImplementation(() => new Promise(r => { finish = r; }));
		await mount(['b1']);
		const node = tr!.root.findAllByProps({testID: 'send-vote'}).find(n => typeof n.props.onPress === 'function')!;
		// both taps land before React re-renders the disabled button
		await renderer.act(async () => {
			node.props.onPress();
			node.props.onPress();
		});
		await flush();
		expect(runVoteSendFlow).toHaveBeenCalledTimes(1);
		await renderer.act(async () => { finish({kind: 'done', ballots: [{ballotId: 'b1', status: {phase: 'not-sent', reason: 'stopped'}}]}); });
		await flush();
		// once that send has ended, a new tap starts a new send
		await press('send-vote');
		expect(runVoteSendFlow).toHaveBeenCalledTimes(2);
	});

	it('already-sent ballots read as sent on open, without pressing anything', async () => {
		await recordVoteSent('e1', 1, 'b1', 'cid-1');
		await mount(['b1']);
		expect(text('send-all-sent')).toBe('Your vote has been sent to the election.');
		expect(runVoteSendFlow).not.toHaveBeenCalled();
	});

	describe.each([
		['ios', 'ios', "You'll be asked for Face ID to open your saved vote", 'Confirm with Face ID to send.', "Face ID can't be checked right now", 'Use Face ID to send your saved vote'],
		['android', 'android', "You'll be asked for your fingerprint to open your saved vote", 'Confirm with your fingerprint to send.', "Your fingerprint can't be checked right now", 'Use your fingerprint to send your saved vote'],
	] as const)('biometric copy on %s', (_n, os, hint, confirming, unavailable, recordSubtitle) => {
		beforeEach(() => { setOS(os); });

		it('the hint names the platform biometric', async () => {
			await mount(['b1']);
			expect(allText()).toContain(hint);
		});

		it('the confirming line follows the platform', async () => {
			(runVoteSendFlow as jest.Mock).mockImplementation(async (deps: {onStatus: (b: string, s: unknown) => void}) => {
				deps.onStatus('b1', {phase: 'confirming'});
				return {kind: 'canceled'};
			});
			await mount(['b1']);
			await press('send-vote');
			expect(text('send-ballot-0')).toBe(confirming);
		});

		it('the biometric-unavailable outcome follows the platform', async () => {
			(runVoteSendFlow as jest.Mock).mockResolvedValueOnce({kind: 'biometric-unavailable'});
			await mount(['b1']);
			await press('send-vote');
			expect(text('send-outcome')).toContain(unavailable);
		});

		it('the record prompt subtitle follows the platform, the consent prompt is unchanged', async () => {
			(runVoteSendFlow as jest.Mock).mockResolvedValueOnce({kind: 'canceled'});
			await mount(['b1']);
			await press('send-vote');
			const deps = (runVoteSendFlow as jest.Mock).mock.calls[0][0] as {recordPrompt: {subtitle: string}, consentPrompt: {subtitle: string}};
			expect(deps.recordPrompt.subtitle).toBe(recordSubtitle);
			expect(deps.consentPrompt.subtitle).toBe(i18n.t('send.consentPrompt.subtitle', {ns: 'ballot'}));
		});
	});
});
