/**
 * background-hold-setup.ts — wires the shared background hold (@votetorrent/attestation-native's
 * background-hold.ts) into the Voter: the translated notification copy, the workflows port, and the
 * Android headless keep-alive task. Called once from index.js.
 *
 * Long operations (a network join, a registration and its decision wait, a vote send, and any write
 * still held only on this phone) hold it, so they keep running when the voter leaves the app: on
 * Android for as long as they run (an ongoing notification says so), on iPhone for the few seconds iOS
 * allows.
 *
 * Registration (registration-runner.ts): once the officer has issued the challenge, the answer needs
 * the voter's fingerprint. A voter who is away then sees "Registration approved, open VoteTorrent to
 * confirm" instead of the generic approval notice (`setRegistrationAnswerAwaited`). After the answer,
 * the app keeps checking the outcome under its own reason, `registration-outcome`, and posts a one-off
 * notice when the voter is registered or refused (`registrationOutcomeNotice`).
 */
import {Platform} from 'react-native';
import {
	configureBackgroundHold,
	holdBackground,
	registerBackgroundKeepAliveTask,
	type AppNotice,
	type BackgroundNotice,
} from '@votetorrent/attestation-native';
import {setBackgroundWorkPort} from '@votetorrent/workflows';
import i18n from '../i18n';

/** The reasons the Voter holds, each with its own notification title. */
export const VOTER_BACKGROUND_REASONS = ['network-join', 'registration', 'registration-outcome', 'vote-send', 'share-changes'] as const;

/** The notification for `reason`; an unknown reason gets the generic title. */
export function voterBackgroundNotice(reason: string): BackgroundNotice {
	const known = (VOTER_BACKGROUND_REASONS as readonly string[]).includes(reason);
	return {
		channelName: i18n.t('common:background.channel'),
		title: i18n.t(known ? `common:background.${reason}.title` : 'common:background.generic.title'),
		text: i18n.t('common:background.text'),
	};
}

/** True while a registration's challenge is issued and its answer waits for the voter's fingerprint. */
let registrationAnswerAwaited = false;

/** Set by the registration runner from the challenge until the run ends. */
export function setRegistrationAnswerAwaited(awaited: boolean): void {
	registrationAnswerAwaited = awaited;
}

/** The notification while a fingerprint or Face ID step waits for the voter to open the app. */
export function voterApprovalNotice(): BackgroundNotice {
	if (registrationAnswerAwaited) {
		return {
			channelName: i18n.t('common:background.channel'),
			title: i18n.t('common:background.approval.registration.title'),
			text:
				Platform.OS === 'android'
					? i18n.t('common:background.approval.registration.text.android')
					: i18n.t('common:background.approval.registration.text'),
		};
	}
	return {
		channelName: i18n.t('common:background.channel'),
		title: i18n.t('common:background.approval.title'),
		text: i18n.t('common:background.approval.text'),
	};
}

/** The one-off notice when the registration is decided; the election's name when it is known. */
export function registrationOutcomeNotice(outcome: 'registered' | 'rejected', electionName?: string): AppNotice {
	const channelName = i18n.t('common:registrationOutcome.channel');
	if (outcome === 'rejected') {
		return {
			channelName,
			title: i18n.t('common:registrationOutcome.rejected.title'),
			text: i18n.t('common:registrationOutcome.rejected.text'),
		};
	}
	return {
		channelName,
		title: i18n.t('common:registrationOutcome.registered.title'),
		text: electionName
			? i18n.t('common:registrationOutcome.registered.textElection', {election: electionName})
			: i18n.t('common:registrationOutcome.registered.text'),
	};
}

/** The one-off notice when an "Update registration" is decided ('registered': the new details apply). */
export function registrationUpdateOutcomeNotice(outcome: 'registered' | 'rejected'): AppNotice {
	const channelName = i18n.t('common:registrationOutcome.channel');
	if (outcome === 'rejected') {
		return {
			channelName,
			title: i18n.t('common:registrationOutcome.updateRejected.title'),
			text: i18n.t('common:registrationOutcome.updateRejected.text'),
		};
	}
	return {
		channelName,
		title: i18n.t('common:registrationOutcome.updated.title'),
		text: i18n.t('common:registrationOutcome.updated.text'),
	};
}

export function setUpBackgroundHold(): void {
	configureBackgroundHold({noticeFor: voterBackgroundNotice, approvalNotice: voterApprovalNotice});
	setBackgroundWorkPort({hold: reason => holdBackground(reason)});
	registerBackgroundKeepAliveTask();
}
