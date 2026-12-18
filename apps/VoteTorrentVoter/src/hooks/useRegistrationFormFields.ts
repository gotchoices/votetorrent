/**
 * useRegistrationFormFields — the questions of the current election's registration form, from the
 * election's own `ElectionRegistrationField` policy (`registrationFormFields`, shared with the
 * registration ceremony, which places the answers by the same rows).
 *
 * `source` says where the questions came from, so the form never shows questions the election did
 * not ask:
 *  - `loading`: the read has not finished; `fields` is the default form, not to be shown as ready.
 *  - `election`: the election's own questions.
 *  - `defaults`: the election was read and has no questions of its own, so it asks the app's default
 *    questions (the same rule the ceremony applies).
 *  - `no-election`: this phone has no election to register for: it has not joined a network (checked
 *    first, because with no network open the elections read throws rather than returning none), or
 *    the joined network has no current election.
 *  - `failed`: reading the election or its questions failed; `retry` reads again.
 * `loaded` is true once `source` is no longer `loading`.
 */
import {useCallback, useEffect, useState} from 'react';
import {
	electionRegistrationForm,
	registrationFormFields,
	type RegistrationFormField,
} from '@votetorrent/workflows/voter';
import type {IRegistrationEngine} from '@votetorrent/vote-core';
import {useVoterApp} from '../providers/VoterAppProvider';
import {resolveCurrentElectionId} from '../engines/election-read';

export type RegistrationQuestionsSource =
	| 'loading'
	| 'election'
	| 'defaults'
	| 'no-election'
	| 'failed';

export interface RegistrationFormFieldsState {
	fields: RegistrationFormField[];
	/** True once the read has finished, whatever its outcome. */
	loaded: boolean;
	source: RegistrationQuestionsSource;
	/** Reads the election's questions again (after `failed`, or `no-election` once joined). */
	retry: () => void;
}

export function useRegistrationFormFields(): RegistrationFormFieldsState {
	const {getEngine, seededElectionId, hasNetwork, isConnecting} = useVoterApp();
	// No network joined (and none opening): there is nothing to read. A joined network that is still
	// connecting is read normally, since getEngine waits for the open to settle.
	const noNetwork = !hasNetwork && !isConnecting;
	const [attempt, setAttempt] = useState(0);
	const [state, setState] = useState<Omit<RegistrationFormFieldsState, 'retry'>>(() => ({
		fields: registrationFormFields(undefined),
		loaded: false,
		source: 'loading',
	}));
	const retry = useCallback(() => setAttempt(n => n + 1), []);
	useEffect(() => {
		let live = true;
		if (attempt > 0) setState(prev => ({...prev, loaded: false, source: 'loading'}));
		(async () => {
			if (noNetwork) {
				if (live)
					setState({fields: registrationFormFields(undefined), loaded: true, source: 'no-election'});
				return;
			}
			try {
				const electionId = await resolveCurrentElectionId({
					getEngine,
					fallbackElectionId: __DEV__ ? seededElectionId : undefined,
				});
				if (!electionId) {
					if (live)
						setState({fields: registrationFormFields(undefined), loaded: true, source: 'no-election'});
					return;
				}
				const rows = await (
					await getEngine<IRegistrationEngine>('registration')
				).getElectionRegistrationFields(electionId);
				const {fields, fromPolicy} = electionRegistrationForm(rows);
				if (live) setState({fields, loaded: true, source: fromPolicy ? 'election' : 'defaults'});
			} catch {
				if (live) setState(prev => ({...prev, loaded: true, source: 'failed'}));
			}
		})();
		return () => {
			live = false;
		};
	}, [getEngine, seededElectionId, attempt, noNetwork]);
	return {...state, retry};
}

