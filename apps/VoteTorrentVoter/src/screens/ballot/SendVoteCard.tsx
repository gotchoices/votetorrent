/**
 * SendVoteCard — "Send your vote" on the vote receipt (spike 102, applied).
 *
 * A saved vote is sent together with at least 2 other voters' votes (a vote pool) through the
 * authority's rendezvous. The card shows, per ballot, whether it is waiting for voters, waiting to
 * be confirmed, sent, or not sent — and what that means for the vote (it stays saved on this phone
 * until it is sent). While a ballot waits for its pool, the line says how many more voters must be
 * sending at the same time (POOL_MIN_BLOCK_SIZE in all), that leaving this screen stops the wait, and
 * that a vote still unsent when voting closes is not counted (run 2026-12-08 finding 2: "3 needed" left
 * two ready voters guessing). All work runs through `engines/vote-send-flow.ts`; this component only keeps
 * the statuses and never holds the opened record. No raw error text is ever shown. The status lines
 * the card shows are traced through `vtDebug` (silent unless the __DEV__ debug switch is on).
 */
import React, {useCallback, useEffect, useRef, useState} from 'react';
import {ActivityIndicator, Platform, Pressable, StyleSheet, Text, View} from 'react-native';
import {useTheme} from '@react-navigation/native';
import type {ExtendedTheme} from '@react-navigation/native';
import {useTranslation} from 'react-i18next';
import {POOL_MIN_BLOCK_SIZE} from '@votetorrent/vote-engine/rn';
import {useVoterApp} from '../../providers/VoterAppProvider';
import {GhostText, SkeletonFill, SkeletonText} from '../../components/Skeleton';
import {runVoteSendFlow} from '../../engines/vote-send-flow';
import type {VoteSendFlowResult} from '../../engines/vote-send-flow';
import type {BallotSendStatus, VoteSendingPort} from '../../engines/vote-sending';
import {VOTE_SENDING_PORT_ENGINE} from '../../engines/vote-sending-port';
import type {VoteRecordEnvelope} from '../../engines/vote-record-vault';
import {readVoteSent} from '../../engines/vote-sent-store';
import {idPrefix, vtDebug} from '../../engines/vt-debug';

type Outcome = Exclude<VoteSendFlowResult, {kind: 'done'}>['kind'];

const OUTCOME_KEY: Record<Outcome, string> = {
	'no-network': 'send.noNetwork',
	'no-rendezvous': 'send.noRendezvous',
	// no joined address answered: reuses existing copy (D-61, no new strings)
	'rendezvous-unreachable': 'send.failed',
	canceled: 'send.canceled',
	// resolved per platform at render (the biometric copy names the platform's own biometric)
	'biometric-unavailable': 'send.biometricUnavailable',
	unreadable: 'send.failed',
	failed: 'send.failed',
	'voting-closed': 'send.votingClosed',
	'election-key-missing': 'send.keyMissing',
	'window-unreadable': 'send.windowUnreadable',
};

export interface SendVoteCardProps {
	electionId: string
	electionRevision: number
	envelope: VoteRecordEnvelope
	/** the saved vote's ballots, in record order */
	ballotIds: readonly string[]
	/** told whenever "every ballot has been sent" changes, so the receipt stops saying "not sent" */
	onAllSentChange?: (allSent: boolean) => void
}

export default function SendVoteCard({electionId, electionRevision, envelope, ballotIds, onAllSentChange}: SendVoteCardProps) {
	const {getEngine, nowMs, getNetworkNode, getPoolMatchmaking} = useVoterApp();
	const node = getNetworkNode();
	const {colors, fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('ballot');
	// The biometric copy names the platform's own biometric (D-101); literal keys per branch so the
	// i18n parity scan resolves every key.
	const isIos = Platform.OS === 'ios';
	const [statuses, setStatuses] = useState<Record<string, BallotSendStatus>>({});
	const [outcome, setOutcome] = useState<Outcome | null>(null);
	const [sending, setSending] = useState(false);
	// The re-entry guard is a ref, not the state above (IN-04): two taps in one frame both see the
	// state before it re-renders and would start two sends (two queues, two record prompts).
	const inFlight = useRef(false);
	const mounted = useRef(true);
	const abort = useRef<AbortController | null>(null);

	useEffect(() => {
		mounted.current = true;
		readVoteSent(electionId, electionRevision)
			.then(sent => {
				if (!mounted.current) return;
				const known: Record<string, BallotSendStatus> = {};
				for (const [ballotId, cid] of Object.entries(sent)) known[ballotId] = {phase: 'sent', cid};
				setStatuses(prev => ({...known, ...prev}));
			})
			.catch(() => undefined);
		return () => {
			mounted.current = false;
			abort.current?.abort();
		};
	}, [electionId, electionRevision]);

	// Read what the send needs from the strand while the voter looks at the receipt, so pressing Send does
	// not wait behind a background read. Best effort: without it the send reads them itself.
	useEffect(() => {
		getEngine<VoteSendingPort>(VOTE_SENDING_PORT_ENGINE)
			.then(port => port.prime?.(electionId, electionRevision))
			.catch(() => undefined);
	}, [getEngine, electionId, electionRevision]);

	const allSent = ballotIds.length > 0 && ballotIds.every(id => statuses[id]?.phase === 'sent');
	useEffect(() => { onAllSentChange?.(allSent); }, [allSent, onAllSentChange]);

	// debug only: each change of the line a ballot shows, and the card's outcome line
	const shownLine = useRef<Record<string, string>>({});
	useEffect(() => {
		for (const id of ballotIds) {
			const st = statuses[id];
			const line = st === undefined ? 'none' : st.phase === 'not-sent' ? `not-sent:${st.reason}` : st.phase;
			const before = shownLine.current[id] ?? 'none';
			if (before !== line) {
				vtDebug('card', 'status', {ballot: idPrefix(id), from: before, to: line, size: st && (st.phase === 'waiting' || st.phase === 'joined') ? st.size : undefined, allSent});
				shownLine.current[id] = line;
			}
		}
	}, [statuses, ballotIds, allSent]);
	useEffect(() => {
		if (outcome !== null) vtDebug('card', 'outcome', {kind: outcome});
	}, [outcome]);

	const onSend = useCallback(async () => {
		if (inFlight.current) return;
		inFlight.current = true;
		vtDebug('card', 'send-pressed', {ballots: ballotIds.length});
		setSending(true);
		setOutcome(null);
		const controller = new AbortController();
		abort.current = controller;
		const consentPrompt = {
			title: t('send.consentPrompt.title'),
			subtitle: t('send.consentPrompt.subtitle'),
			negativeButton: t('send.consentPrompt.negativeButton'),
		};
		const recordPrompt = {
			title: t('send.recordPrompt.title'),
			subtitle: isIos ? t('send.recordPrompt.subtitle') : t('send.recordPrompt.subtitle.android'),
			negativeButton: t('send.recordPrompt.negativeButton'),
		};
		const result = await runVoteSendFlow({
			electionId,
			envelope,
			getEngine,
			node,
			getMatchmaking: getPoolMatchmaking,
			recordPrompt,
			consentPrompt,
			nowMs,
			signal: controller.signal,
			onStatus: (ballotId, status) => {
				if (mounted.current) setStatuses(prev => ({...prev, [ballotId]: status}));
			},
		}).catch((): VoteSendFlowResult => ({kind: 'failed'}));
		inFlight.current = false;
		if (!mounted.current) return;
		setSending(false);
		if (result.kind === 'done') {
			setStatuses(prev => {
				const next = {...prev};
				for (const b of result.ballots) next[b.ballotId] = b.status;
				return next;
			});
		} else {
			setOutcome(result.kind);
		}
	}, [ballotIds.length, t, isIos, electionId, envelope, getEngine, node, nowMs, getPoolMatchmaking]);

	const bodyFont = {fontFamily: fonts.regular.fontFamily, fontWeight: fonts.regular.fontWeight, fontSize: typeScale.body.fontSize, lineHeight: typeScale.body.lineHeight};
	const captionFont = {fontFamily: fonts.regular.fontFamily, fontWeight: fonts.regular.fontWeight, fontSize: typeScale.caption.fontSize, lineHeight: typeScale.caption.lineHeight};
	const mediumFont = {fontFamily: fonts.medium.fontFamily, fontWeight: fonts.medium.fontWeight};

	const lineFor = (status: BallotSendStatus | undefined): {text: string, tone: 'ok' | 'muted' | 'warn'} | null => {
		if (status === undefined) return null;
		switch (status.phase) {
			case 'waiting': {
				// `size` counts this voter's own vote; a block never forms below POOL_MIN_BLOCK_SIZE.
				const more = Math.max(0, POOL_MIN_BLOCK_SIZE - status.size);
				return {
					text: more > 0 ? t('send.waiting', {count: more, size: status.size, min: POOL_MIN_BLOCK_SIZE}) : t('send.waitingFull'),
					tone: 'muted',
				};
			}
			case 'joined': return {text: t('send.joined'), tone: 'muted'};
			case 'confirming': return {text: isIos ? t('send.confirming') : t('send.confirming.android'), tone: 'muted'};
			case 'sent': return {text: t('send.sent'), tone: 'ok'};
			case 'not-sent': return {text: t(status.reason === 'voting-closed' ? 'send.notSentClosed' : 'send.notSent'), tone: 'warn'};
		}
	};
	const toneColor = {ok: colors.success, muted: colors.textSecondary, warn: colors.error};
	const anyNotSent = ballotIds.some(id => statuses[id]?.phase === 'not-sent');

	return (
		<View testID="send-vote-card" style={styles.block}>
			<Text style={[bodyFont, mediumFont, {color: colors.text}]}>{t('send.heading')}</Text>
			{allSent ? (
				<Text testID="send-all-sent" style={[styles.line, bodyFont, mediumFont, {color: colors.success}]}>
					{t('send.allSent')}
				</Text>
			) : (
				<Text style={[styles.line, captionFont, {color: colors.textSecondary}]}>{t('send.explain')}</Text>
			)}
			{ballotIds.length > 1 || Object.keys(statuses).length > 0
				? ballotIds.map((ballotId, i) => {
					const line = lineFor(statuses[ballotId]);
					return line === null ? null : (
						<Text key={ballotId} testID={`send-ballot-${i}`} style={[styles.line, bodyFont, {color: toneColor[line.tone]}]}>
							{ballotIds.length > 1 ? `${t('send.ballotLabel', {index: i + 1})}: ` : ''}{line.text}
						</Text>
					);
				})
				: null}
			{!allSent ? (
				<>
					<Pressable
						testID="send-vote"
						accessibilityRole="button"
						disabled={sending}
						accessibilityState={{disabled: sending, busy: sending}}
						onPress={() => { void onSend(); }}
						style={[styles.button, styles.buttonRow, {backgroundColor: colors.primary, borderRadius: radii.pill, opacity: sending ? 0.5 : 1}]}>
						{/* The network check can take many seconds before the fingerprint prompt: show that the tap was taken. */}
						{sending ? <ActivityIndicator testID="send-vote-busy" color={colors.light} /> : null}
						<Text testID="send-vote-label" style={[styles.buttonLabel, {color: colors.light}]}>
							{t(anyNotSent || outcome !== null ? 'send.retryCta' : 'send.cta')}
						</Text>
					</Pressable>
					<Text style={[styles.line, captionFont, {color: colors.textSecondary}]}>{isIos ? t('send.hint') : t('send.hint.android')}</Text>
				</>
			) : null}
			{outcome !== null ? (
				<Text testID="send-outcome" accessibilityRole="alert" style={[styles.line, bodyFont, {color: colors.error}]}>{outcome === 'biometric-unavailable'
					? (isIos ? t('send.biometricUnavailable') : t('send.biometricUnavailable.android'))
					: t(OUTCOME_KEY[outcome])}</Text>
			) : null}
		</View>
	);
}

/**
 * The card's loading placeholder in its first state (one ballot, nothing sent yet): same block, lines
 * and button as the card, with the real copy sizing each block.
 */
export function SendVoteCardSkeleton() {
	const {fonts, type: typeScale, radii} = useTheme() as ExtendedTheme;
	const {t} = useTranslation('ballot');
	const isIos = Platform.OS === 'ios';
	const bodyFont = {fontFamily: fonts.regular.fontFamily, fontWeight: fonts.regular.fontWeight, fontSize: typeScale.body.fontSize, lineHeight: typeScale.body.lineHeight};
	const captionFont = {fontFamily: fonts.regular.fontFamily, fontWeight: fonts.regular.fontWeight, fontSize: typeScale.caption.fontSize, lineHeight: typeScale.caption.lineHeight};
	const mediumFont = {fontFamily: fonts.medium.fontFamily, fontWeight: fonts.medium.fontWeight};
	return (
		<View testID="send-vote-card-skeleton" style={styles.block}>
			<SkeletonText sample={t('send.heading')} style={{...bodyFont, ...mediumFont}} />
			<SkeletonText sample={t('send.explain')} style={{...StyleSheet.flatten(styles.line), ...captionFont}} />
			<SkeletonFill style={styles.button} radius={radii.pill}>
				<GhostText sample={t('send.cta')} style={styles.buttonLabel} />
			</SkeletonFill>
			<SkeletonText sample={isIos ? t('send.hint') : t('send.hint.android')} style={{...StyleSheet.flatten(styles.line), ...captionFont}} />
		</View>
	);
}

const styles = StyleSheet.create({
	block: {marginTop: 16},
	line: {marginTop: 8},
	button: {minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24, paddingVertical: 12, marginTop: 12},
	buttonRow: {flexDirection: 'row', gap: 8},
	buttonLabel: {fontWeight: '600'},
});
