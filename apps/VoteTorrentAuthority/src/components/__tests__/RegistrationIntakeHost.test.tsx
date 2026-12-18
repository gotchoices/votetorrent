/**
 * RegistrationIntakeHost — asks for an intake pass when a network is open and whenever a staged
 * registration/association row changes; does nothing without a network; unsubscribes on unmount.
 */
import React from 'react';
import renderer from 'react-test-renderer';

let mockHasNetwork = true;
const mockGetEngine = jest.fn();
const mockResolveDeviceSigner = jest.fn();
jest.mock('../../providers/AppProvider', () => ({
	useApp: () => ({ getEngine: mockGetEngine, hasNetwork: mockHasNetwork, resolveDeviceSigner: mockResolveDeviceSigner }),
}));

const mockUnsubscribe = jest.fn();
let mockListener: (() => unknown) | undefined;
const mockSubscribe = jest.fn((_tables: string[], listener: () => unknown, _opts: unknown) => {
	mockListener = listener;
	return mockUnsubscribe;
});
jest.mock('../../engines/strand-changes', () => ({
	strandChanges: { subscribe: (...a: [string[], () => unknown, unknown]) => mockSubscribe(...a) },
}));

const mockRequest = jest.fn(async () => undefined);
const mockStop = jest.fn();
jest.mock('../../engines/registration-auto-intake', () => ({
	createAutoIntakeRunner: () => ({ request: mockRequest, stop: mockStop }),
}));
jest.mock('../../engines/authority-presence', () => ({ officerAuthoritiesWithScope: jest.fn() }));
jest.mock('../../screens/registration/officer-intake-key', () => ({ readOfficerIntakeKeyState: jest.fn() }));

import { AUTO_INTAKE_BACKSTOP_MS, RegistrationIntakeHost, STAGING_TABLES } from '../RegistrationIntakeHost';

beforeEach(() => {
	jest.clearAllMocks();
	mockHasNetwork = true;
	mockListener = undefined;
});

describe('RegistrationIntakeHost', () => {
	it('H1 with a network: one pass at once, and one per staged-row change', async () => {
		let tr!: renderer.ReactTestRenderer;
		await renderer.act(async () => {
			tr = renderer.create(<RegistrationIntakeHost />);
		});
		expect(tr.toJSON()).toBeNull();
		expect(mockRequest).toHaveBeenCalledTimes(1);
		expect(mockSubscribe).toHaveBeenCalledTimes(1);
		const [tables, , opts] = mockSubscribe.mock.calls[0]!;
		expect(tables).toEqual(STAGING_TABLES);
		expect(tables).toEqual([
			'Registration.RegistrationRequestStaging',
			'Registration.AssociationRequestStaging',
			'Registration.AssociationAttestationStaging',
		]);
		expect(opts).toEqual({ label: 'registration-auto-intake', backstopMs: AUTO_INTAKE_BACKSTOP_MS });

		await renderer.act(async () => {
			await mockListener?.();
		});
		expect(mockRequest).toHaveBeenCalledTimes(2);

		await renderer.act(async () => tr.unmount());
		expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
		expect(mockStop).toHaveBeenCalledTimes(1);
	});

	it('H2 without a network it neither runs nor subscribes', async () => {
		mockHasNetwork = false;
		await renderer.act(async () => {
			renderer.create(<RegistrationIntakeHost />);
		});
		expect(mockRequest).not.toHaveBeenCalled();
		expect(mockSubscribe).not.toHaveBeenCalled();
	});
});
