/**
 * The registration form follows the election's own registration policy (useRegistrationFormFields):
 * each step shows only the policy's questions, required or optional as the policy says, the
 * authority's own fields appear under their policy names, a step with none of the policy's questions
 * is skipped, and the review lists exactly the policy's questions.
 */
import React from 'react';
import renderer from 'react-test-renderer';
import '../../../i18n';

const mockNavigate = jest.fn();
const mockReplace = jest.fn();
const mockUpdateField = jest.fn();
const mockUpdateExtraField = jest.fn();

jest.mock('@react-navigation/native', () => ({
	useNavigation: () => ({navigate: mockNavigate, replace: mockReplace, goBack: jest.fn(), popToTop: jest.fn()}),
	useTheme: () => ({
		colors: new Proxy({}, {get: () => '#000000'}),
		fonts: {
			regular: {fontFamily: 'System', fontWeight: '400'},
			medium: {fontFamily: 'System', fontWeight: '500'},
			semibold: {fontFamily: 'System', fontWeight: '600'},
			bold: {fontFamily: 'System', fontWeight: '700'},
		},
		type: {
			display: {fontSize: 40, lineHeight: 48},
			displaySmall: {fontSize: 28, lineHeight: 34},
			h1: {fontSize: 24, lineHeight: 32},
			h2: {fontSize: 20, lineHeight: 28},
			h3: {fontSize: 16, lineHeight: 24},
			body: {fontSize: 16, lineHeight: 24},
			caption: {fontSize: 14, lineHeight: 20},
			captionSmall: {fontSize: 12, lineHeight: 16},
		},
		radii: {pill: 999, lg: 16, md: 12, sm: 8},
	}),
}));

jest.mock('../../../providers/VoterAppProvider', () => ({
	useVoterApp: () => ({isInitialized: true}),
}));

type Field = {fieldName: string; kind: string; tier: string; required: boolean};
let mockFields: Field[] = [];
let mockLoaded = true;
let mockSource = 'election';
const mockRetry = jest.fn();
jest.mock('../../../hooks/useRegistrationFormFields', () => ({
	useRegistrationFormFields: () => ({fields: mockFields, loaded: mockLoaded, source: mockSource, retry: mockRetry}),
}));

let mockDraft: Record<string, unknown> = {};
jest.mock('../../../providers/RegistrationDraftProvider', () => ({
	useRegistrationDraft: () => ({draft: mockDraft, updateField: mockUpdateField, updateExtraField: mockUpdateExtraField}),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const RegisterPersonalScreen = require('../RegisterPersonalScreen').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const RegisterAddressPartyScreen = require('../RegisterAddressPartyScreen').default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const RegisterConfirmScreen = require('../RegisterConfirmScreen').default;

const EMPTY = {
	firstName: '',
	lastName: '',
	dob: '',
	email: '',
	phone: '',
	addressLine1: '',
	addressLine2: '',
	addressLine3: '',
	party: '',
	district: '',
	extraFields: {},
};

function render(Screen: React.ComponentType) {
	let tr!: renderer.ReactTestRenderer;
	renderer.act(() => {
		tr = renderer.create(<Screen />);
	});
	return tr;
}

const byId = (tr: renderer.ReactTestRenderer, id: string) => tr.root.findAll(n => n.props.testID === id && typeof n.type !== 'string');
const press = (tr: renderer.ReactTestRenderer, id: string) =>
	renderer.act(() => {
		byId(tr, id)[0]!.props.onPress();
	});
const text = (tr: renderer.ReactTestRenderer) => JSON.stringify(tr.toJSON());

beforeEach(() => {
	jest.clearAllMocks();
	mockLoaded = true;
	mockSource = 'election';
	mockDraft = {...EMPTY};
});

describe('the registration form follows the election\'s registration policy', () => {
	it('P1: step 1 shows only the policy\'s personal questions and honours optional ones', () => {
		mockFields = [
			{fieldName: 'LastName', kind: 'lastName', tier: 'public', required: true},
			{fieldName: 'email', kind: 'email', tier: 'private', required: false},
		];
		mockDraft = {...EMPTY, lastName: 'Doe'};
		const tr = render(RegisterPersonalScreen);
		expect(byId(tr, 'register-last-name').length).toBeGreaterThan(0);
		expect(byId(tr, 'register-email').length).toBeGreaterThan(0);
		for (const id of ['register-first-name', 'register-dob', 'register-phone']) expect(byId(tr, id)).toHaveLength(0);
		press(tr, 'register-continue');
		expect(mockNavigate).toHaveBeenCalledWith('RegisterAddressParty');
	});

	it('P2: a required question left blank stops step 1 with its error; a bad email is refused even when optional', () => {
		mockFields = [
			{fieldName: 'LastName', kind: 'lastName', tier: 'public', required: true},
			{fieldName: 'email', kind: 'email', tier: 'private', required: false},
		];
		mockDraft = {...EMPTY, email: 'not-an-email'};
		const tr = render(RegisterPersonalScreen);
		press(tr, 'register-continue');
		expect(mockNavigate).not.toHaveBeenCalled();
		expect(byId(tr, 'register-last-name')[0]!.props.error).toBeTruthy();
		expect(byId(tr, 'register-email')[0]!.props.error).toBeTruthy();
	});

	it('P3: a policy with no personal question skips step 1, but only once the policy is read', () => {
		mockFields = [{fieldName: 'District', kind: 'district', tier: 'public', required: true}];
		mockLoaded = false;
		mockSource = 'loading';
		render(RegisterPersonalScreen);
		expect(mockReplace).not.toHaveBeenCalled();
		mockLoaded = true;
		mockSource = 'election';
		render(RegisterPersonalScreen);
		expect(mockReplace).toHaveBeenCalledWith('RegisterAddressParty');
	});

	it('P4: step 2 shows the district and the authority\'s own fields under their names, and no party or address the policy does not ask', () => {
		mockFields = [
			{fieldName: 'District', kind: 'district', tier: 'public', required: true},
			{fieldName: 'Notes', kind: 'custom', tier: 'private', required: false},
			{fieldName: 'VoterId', kind: 'custom', tier: 'selective', required: true},
		];
		const tr = render(RegisterAddressPartyScreen);
		expect(byId(tr, 'register-district').length).toBeGreaterThan(0);
		expect(byId(tr, 'register-extra-VoterId')[0]!.props.placeholder).toBe('VoterId');
		expect(byId(tr, 'register-extra-Notes')[0]!.props.placeholder).toBe('Notes (optional)');
		for (const id of ['register-party', 'register-address-1', 'register-address-2', 'register-address-3']) expect(byId(tr, id)).toHaveLength(0);

		renderer.act(() => {
			byId(tr, 'register-extra-VoterId')[0]!.props.onChangeText('V-1');
		});
		expect(mockUpdateExtraField).toHaveBeenCalledWith('VoterId', 'V-1');

		press(tr, 'register-continue');
		expect(mockNavigate).not.toHaveBeenCalled();
		expect(byId(tr, 'register-district')[0]!.props.error).toBeTruthy();
		expect(byId(tr, 'register-extra-VoterId')[0]!.props.error).toBeTruthy();
		expect(byId(tr, 'register-extra-Notes')[0]!.props.error).toBeFalsy();

		mockDraft = {...EMPTY, district: 'North', extraFields: {VoterId: 'V-1'}};
		const filled = render(RegisterAddressPartyScreen);
		press(filled, 'register-continue');
		expect(mockNavigate).toHaveBeenCalledWith('RegisterConfirm');
	});

	it('P5: a policy with nothing for step 2 skips it to the review', () => {
		mockFields = [{fieldName: 'firstname', kind: 'firstName', tier: 'public', required: true}];
		render(RegisterAddressPartyScreen);
		expect(mockReplace).toHaveBeenCalledWith('RegisterConfirm');
	});

	it('P6: the review lists exactly the policy\'s questions, the authority\'s own under their names', () => {
		mockFields = [
			{fieldName: 'LastName', kind: 'lastName', tier: 'public', required: true},
			{fieldName: 'District', kind: 'district', tier: 'public', required: true},
			{fieldName: 'VoterId', kind: 'custom', tier: 'selective', required: true},
		];
		mockDraft = {...EMPTY, firstName: 'Jane', lastName: 'Doe', email: 'x@y.z', district: 'North', extraFields: {VoterId: 'V-1'}};
		const tr = render(RegisterConfirmScreen);
		const rows = tr.root.findAll(n => typeof n.props.testID === 'string' && n.props.testID.startsWith('register-review-') && typeof n.type === 'string');
		expect(rows.map(r => r.props.testID)).toEqual(['register-review-fullName', 'register-review-district', 'register-review-extra-VoterId']);
		const json = text(tr);
		expect(json).toContain('"Doe"');
		expect(json).not.toContain('Jane');
		expect(json).toContain('North');
		expect(json).toContain('VoterId');
		expect(json).toContain('V-1');
		expect(json).not.toContain('x@y.z');
	});

	it('P-N1: with no election on the phone, every step says to join first instead of showing the default questions', () => {
		mockSource = 'no-election';
		mockFields = [{fieldName: 'firstName', kind: 'firstName', tier: 'public', required: true}];
		for (const Screen of [RegisterPersonalScreen, RegisterAddressPartyScreen, RegisterConfirmScreen]) {
			const tr = render(Screen);
			expect(byId(tr, 'register-form-no-election').length).toBeGreaterThan(0);
			// No step dots on the notice: they would read as pages to swipe through.
			expect(byId(tr, 'step-dot-1')).toHaveLength(0);
			expect(byId(tr, 'register-first-name')).toHaveLength(0);
			expect(byId(tr, 'register-continue')).toHaveLength(0);
		}
		expect(mockReplace).not.toHaveBeenCalled();
	});

	it('P-N2: when the questions could not be read, the step says so and Try again reads them again', () => {
		mockSource = 'failed';
		mockFields = [{fieldName: 'firstName', kind: 'firstName', tier: 'public', required: true}];
		const tr = render(RegisterPersonalScreen);
		expect(byId(tr, 'register-form-questions-failed').length).toBeGreaterThan(0);
		expect(byId(tr, 'step-dot-1')).toHaveLength(0);
		expect(byId(tr, 'register-first-name')).toHaveLength(0);
		press(tr, 'register-questions-retry');
		expect(mockRetry).toHaveBeenCalledTimes(1);
	});

	it('P-N3: an election with no questions of its own shows the default form', () => {
		mockSource = 'defaults';
		mockFields = [{fieldName: 'firstName', kind: 'firstName', tier: 'public', required: true}];
		const tr = render(RegisterPersonalScreen);
		expect(byId(tr, 'register-first-name').length).toBeGreaterThan(0);
	});
});
