/**
 * RegistrationRunnerHost — mounted once at app level (App.tsx, inside VoterAppProvider): when the app has
 * opened its network, it resumes a registration this phone left waiting for the officer's decision
 * (engines/registration-runner.ts `resumeStoredRegistrationOnLaunch`). The resume runs in the background
 * hold with no prompt; the voter is asked for a fingerprint only once the officer's challenge arrives,
 * by the "Registration approved" notification when they are away. An attempt whose wait the voter ended with
 * Stop is not resumed here (only their own press resumes it). Renders nothing.
 */
import {useEffect} from 'react';
import {useVoterApp} from '../providers/VoterAppProvider';
import {trackCommits, useCommitShareTracker} from '../hooks/useCommitShare';
import {resumeStoredRegistrationOnLaunch} from '../engines/registration-runner';

export function RegistrationRunnerHost(): null {
	const {isInitialized, hasNetwork, isConnecting, getEngine, seededElectionId} = useVoterApp();
	const commitTracker = useCommitShareTracker();
	useEffect(() => {
		if (!isInitialized || !hasNetwork || isConnecting) return;
		// Once per process (the runner keeps the flag); never throws.
		resumeStoredRegistrationOnLaunch({
			getEngine,
			fallbackElectionId: __DEV__ ? seededElectionId : undefined,
			trackSubmit: (actionKey, fn) => trackCommits(commitTracker, actionKey, fn),
		}).catch(() => undefined);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [isInitialized, hasNetwork, isConnecting]);
	return null;
}
