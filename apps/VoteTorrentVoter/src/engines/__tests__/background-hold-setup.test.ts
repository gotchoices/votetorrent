/**
 * The Voter's notification copy for background work (background-hold-setup.ts): the outcome check's own
 * reason, the "Registration approved" approval notice while a registration's answer waits for the
 * voter's fingerprint, and the one-off registered / refused notices, in both languages.
 */
import {Platform} from 'react-native';
import i18n from '../../i18n';
import {
	registrationOutcomeNotice,
	registrationUpdateOutcomeNotice,
	setRegistrationAnswerAwaited,
	voterApprovalNotice,
	voterBackgroundNotice,
} from '../background-hold-setup';

const originalOS = Platform.OS;

afterEach(async () => {
	setRegistrationAnswerAwaited(false);
	Object.defineProperty(Platform, 'OS', {value: originalOS, configurable: true});
	await i18n.changeLanguage('en');
});

describe('Voter background notification copy', () => {
	it('the outcome check has its own title', () => {
		expect(voterBackgroundNotice('registration-outcome').title).toBe('Checking your registration…');
		expect(voterBackgroundNotice('registration').title).toBe('Sending your registration…');
	});

	it('the approval notice is generic until a registration answer waits, then names the registration (Android: fingerprint)', () => {
		Object.defineProperty(Platform, 'OS', {value: 'android', configurable: true});
		expect(voterApprovalNotice()).toEqual({
			channelName: 'Background work',
			title: 'Open VoteTorrent to approve',
			text: 'A step needs your fingerprint or face. Open the app to continue.',
		});
		setRegistrationAnswerAwaited(true);
		expect(voterApprovalNotice()).toEqual({
			channelName: 'Background work',
			title: 'Registration approved',
			text: 'Open VoteTorrent to confirm with your fingerprint.',
		});
		setRegistrationAnswerAwaited(false);
		expect(voterApprovalNotice().title).toBe('Open VoteTorrent to approve');
	});

	it('iOS names Face ID', () => {
		Object.defineProperty(Platform, 'OS', {value: 'ios', configurable: true});
		setRegistrationAnswerAwaited(true);
		expect(voterApprovalNotice().text).toBe('Open VoteTorrent to confirm with Face ID.');
	});

	it('the outcome notices: registered with and without the election name, and refused', () => {
		expect(registrationOutcomeNotice('registered', 'City Council 2027')).toEqual({
			channelName: 'Registration updates',
			title: "You're registered to vote",
			text: 'You can vote in City Council 2027.',
		});
		expect(registrationOutcomeNotice('registered').text).toBe('Your registration is approved.');
		expect(registrationOutcomeNotice('rejected')).toEqual({
			channelName: 'Registration updates',
			title: "Your registration wasn't approved",
			text: 'Open VoteTorrent to check your registration.',
		});
	});

	it('the update outcome notices: applied, and refused (the registration stays), in both languages', async () => {
		expect(registrationUpdateOutcomeNotice('registered')).toEqual({
			channelName: 'Registration updates',
			title: 'Your registration details are updated',
			text: 'The election office approved your new details.',
		});
		expect(registrationUpdateOutcomeNotice('rejected')).toEqual({
			channelName: 'Registration updates',
			title: "Your registration update wasn't approved",
			text: 'Your registration stays as it was. Open VoteTorrent to check it.',
		});
		await i18n.changeLanguage('es');
		expect(registrationUpdateOutcomeNotice('registered').title).toBe('Se actualizaron los datos de tu registro');
		expect(registrationUpdateOutcomeNotice('rejected').text).toBe('Tu registro sigue como estaba. Abre VoteTorrent para revisarlo.');
	});

	it('an election name is not escaped (escapeValue is off)', () => {
		expect(registrationOutcomeNotice('registered', 'Town & Country').text).toBe('You can vote in Town & Country.');
	});

	it('Spanish', async () => {
		await i18n.changeLanguage('es');
		Object.defineProperty(Platform, 'OS', {value: 'android', configurable: true});
		setRegistrationAnswerAwaited(true);
		expect(voterApprovalNotice().title).toBe('Registro aprobado');
		expect(voterApprovalNotice().text).toBe('Abre VoteTorrent para confirmar con tu huella digital.');
		expect(voterBackgroundNotice('registration-outcome').title).toBe('Comprobando tu registro…');
		expect(registrationOutcomeNotice('registered', 'X')).toEqual({
			channelName: 'Novedades del registro',
			title: 'Ya estás registrado para votar',
			text: 'Puedes votar en X.',
		});
		expect(registrationOutcomeNotice('rejected').title).toBe('Tu registro no fue aprobado');
	});
});
