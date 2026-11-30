/**
 * CertificationSection: lists certifications, opens at Certification Starts, certifies with one
 * signer for a 'mel' officer, and shows the engine's refusals in words.
 */
import React from 'react';
import renderer from 'react-test-renderer';

jest.mock('react-native-vector-icons/FontAwesome6', () => 'FontAwesome6');
jest.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));
jest.mock('@react-navigation/native', () => {
	// eslint-disable-next-line @typescript-eslint/no-var-requires
	const { useEffect } = require('react');
	return {
		useTheme: () => ({ colors: new Proxy({}, { get: () => '#000' }) }),
		useFocusEffect: (cb: () => void) => { useEffect(() => { cb(); }, [cb]); },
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

	it('shows a refusal in words (no published tally)', async () => {
		const certify = jest.fn(async () => { throw Object.assign(new Error('x'), { name: 'CertificationError', code: 'no-tally' }); });
		const tr = await render({ getCertifications: async () => [], certify });
		await renderer.act(async () => { byId(tr, 'election-certification-submit')[0]!.findByProps({ fullWidth: true }).props.onPress(); });
		expect(text(tr)).toContain('certificationRefusedNoTally');
	});
});
