/**
 * CertificationSection: lists certifications, opens at Certification Starts, certifies with one
 * signer for a 'mel' officer, and shows the engine's refusals in words.
 */
import React from 'react';
import renderer from 'react-test-renderer';

// The screen's strand-change subscriptions are inert here: this suite drives focus re-reads itself.
jest.mock("../../../../hooks/useStrandChanges", () => ({ useStrandChanges: () => undefined }));

jest.mock('react-native-vector-icons/FontAwesome6', () => 'FontAwesome6');
jest.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('@react-navigation/native', () => {
	return {
		useTheme: () => ({ colors: new Proxy({}, { get: () => '#000' }) }),
	};
});
let mockScopes: string[] | undefined = ['mel'];
jest.mock('../../../../hooks/useCurrentOfficerScopes', () => ({
	useCurrentOfficerScopes: () => ({ scopes: mockScopes, loading: false, refresh: () => undefined }),
}));
const mockCreateSigner = jest.fn(async () => async () => ({ signature: 's', signerKey: 'k', signerUserId: 'u' }));
jest.mock('../../../../engines/device-signer', () => ({ createDeviceSigner: () => mockCreateSigner() }));
jest.mock('../../../../hooks/useDeviceSigningErrorHandler', () => ({
	useDeviceSigningErrorHandler: () => () => ({ handled: false }),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { CertificationSection } = require('../CertificationSection');

const certified = { electionId: 'e1', authorityId: 'auth-1', electionRevision: 0, tallyRoot: 'r', outcome: 'positive', statement: 'All good', certifiedAt: '2026-11-30T00:00:00.000Z', status: 'certified' };

async function render(engine: object, props: Record<string, unknown> = {}) {
	let tr!: renderer.ReactTestRenderer;
	await renderer.act(async () => {
		tr = renderer.create(<CertificationSection electionEngine={engine} authorityId="auth-1" authorityName="County" certificationStartsMs={1000} now={() => 2000} {...props} />);
	});
	return tr;
}
const byId = (tr: renderer.ReactTestRenderer, id: string) => tr.root.findAll((n) => n.props.testID === id);
const text = (tr: renderer.ReactTestRenderer) => JSON.stringify(tr.toJSON());

beforeEach(() => {
	mockScopes = ['mel'];
	mockCreateSigner.mockClear();
});

describe('CertificationSection', () => {
	it('renders nothing for an engine without certifications (an older network)', async () => {
		const tr = await render({});
		expect(tr.toJSON()).toBeNull();
	});

	it('lists a certification under the authority name, and offers no form once the authority has certified', async () => {
		const tr = await render({ getCertifications: async () => [certified], certify: jest.fn() });
		expect(text(tr)).toContain('County');
		expect(text(tr)).toContain('All good');
		expect(byId(tr, 'election-certification-form')).toHaveLength(0);
	});

	it('before Certification Starts says when it opens, and offers no form', async () => {
		const tr = await render({ getCertifications: async () => [], certify: jest.fn() }, { now: () => 500 });
		expect(byId(tr, 'election-certification-not-open').length).toBeGreaterThan(0);
		expect(byId(tr, 'election-certification-form')).toHaveLength(0);
	});

	it('an officer without mel sees the certifications but no form', async () => {
		mockScopes = ['vrg'];
		const tr = await render({ getCertifications: async () => [], certify: jest.fn() });
		expect(byId(tr, 'election-certification-form')).toHaveLength(0);
	});

	it('certifies the chosen outcome and statement with one signer, then re-reads', async () => {
		let list: unknown[] = [];
		const certify = jest.fn(async () => { list = [{ ...certified, outcome: 'negative' }]; return list[0]; });
		const tr = await render({ getCertifications: async () => list, certify });
		await renderer.act(async () => { byId(tr, 'election-certification-outcome-negative')[0]!.findByProps({ label: 'certificationNegative' }).props.onPress(); });
		await renderer.act(async () => { tr.root.findByProps({ testID: 'election-certification-statement' }).props.onChangeText('Late precincts'); });
		await renderer.act(async () => { byId(tr, 'election-certification-submit')[0]!.findByProps({ fullWidth: true }).props.onPress(); });
		expect(mockCreateSigner).toHaveBeenCalledTimes(1);
		expect(certify).toHaveBeenCalledWith({ authorityId: 'auth-1', outcome: 'negative', statement: 'Late precincts' }, expect.any(Function));
		expect(text(tr)).toContain('certificationNegative');
		expect(byId(tr, 'election-certification-form')).toHaveLength(0);
	});

	// Device run 2026-12-10: after Face ID the button read "CERTIFY…" for ~1 m 50 s and nothing else said why.
	it('says it is saving while the certification is written, then that it is updating the list, then stops', async () => {
		let release!: () => void;
		let reread!: () => void;
		let list: unknown[] = [];
		let reads = 0;
		const certify = jest.fn(() => new Promise((r) => { release = () => { list = [certified]; r(list[0]); }; }));
		const getCertifications = jest.fn(() => (++reads === 1 ? Promise.resolve([]) : new Promise((r) => { reread = () => r(list); })));
		const tr = await render({ getCertifications, certify });
		await renderer.act(async () => { byId(tr, 'election-certification-submit')[0]!.findByProps({ fullWidth: true }).props.onPress(); });
		expect(text(tr)).toContain('certificationSavingStatus');
		expect(text(tr)).toContain('certificationCertifying');
		await renderer.act(async () => { release(); });
		expect(text(tr)).toContain('certificationSavedReading');
		expect(text(tr)).not.toContain('certificationSavingStatus');
		await renderer.act(async () => { reread(); });
		expect(byId(tr, 'election-certification-status')).toHaveLength(0);
		expect(text(tr)).toContain('County');
	});

	it('a refused certification never says it was certified', async () => {
		const certify = jest.fn(async () => { throw Object.assign(new Error('x'), { name: 'CertificationError', code: 'no-tally' }); });
		const tr = await render({ getCertifications: async () => [], certify });
		await renderer.act(async () => { byId(tr, 'election-certification-submit')[0]!.findByProps({ fullWidth: true }).props.onPress(); });
		expect(text(tr)).not.toContain('certificationSavedReading');
		expect(byId(tr, 'election-certification-status')).toHaveLength(0);
	});

	it('shows a refusal in words (no published tally)', async () => {
		const certify = jest.fn(async () => { throw Object.assign(new Error('x'), { name: 'CertificationError', code: 'no-tally' }); });
		const tr = await render({ getCertifications: async () => [], certify });
		await renderer.act(async () => { byId(tr, 'election-certification-submit')[0]!.findByProps({ fullWidth: true }).props.onPress(); });
		expect(text(tr)).toContain('certificationRefusedNoTally');
	});
});
