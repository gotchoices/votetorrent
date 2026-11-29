/**
 * useRegistrationFormFields — the questions of the current election's registration form, from the
 * election's own `ElectionRegistrationField` policy (`registrationFormFields`, shared with the
 * registration ceremony, which places the answers by the same rows).
 *
 * Until the policy read has finished the hook returns the app's default form with `loaded: false`.
 * Then `loaded` is true: with the policy's form, the default form for an election with no policy
 * rows, or the default form when there is no election or the read failed (the ceremony reads the
 * policy again when it builds the request).
 */
import {useEffect, useState} from 'react';
import {
	registrationFormFields,
	type RegistrationFormField,
} from '@votetorrent/workflows/voter';
import type {IRegistrationEngine} from '@votetorrent/vote-core';
import {useVoterApp} from '../providers/VoterAppProvider';
import {resolveCurrentElectionId} from '../engines/election-read';

export interface RegistrationFormFieldsState {
	fields: RegistrationFormField[];
	/** True once the policy read has finished, whatever its outcome. */
	loaded: boolean;
}

export function useRegistrationFormFields(): RegistrationFormFieldsState {
	const {getEngine, seededElectionId} = useVoterApp();
	const [state, setState] = useState<RegistrationFormFieldsState>(() => ({
		fields: registrationFormFields(undefined),
		loaded: false,
	}));

	useEffect(() => {
		let live = true;
		(async () => {
			try {
				const electionId = await resolveCurrentElectionId({
					getEngine,
					fallbackElectionId: __DEV__ ? seededElectionId : undefined,
				});
				const rows = electionId
					? await (
							await getEngine<IRegistrationEngine>('registration')
						).getElectionRegistrationFields(electionId)
					: undefined;
				if (live) setState({fields: registrationFormFields(rows), loaded: true});
			} catch {
				// Keep the default form; the ceremony reads the policy again when it builds the request.
				if (live) setState(prev => ({...prev, loaded: true}));
			}
		})();
		return () => {
			live = false;
		};
	}, [getEngine, seededElectionId]);

	return state;
}
