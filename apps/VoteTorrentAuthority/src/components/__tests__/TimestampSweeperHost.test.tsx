/**
 * TimestampSweeperHost: starts the block-timestamp sweeper over the networks engine once a network is
 * open, stops it on unmount and when the network goes away, and starts nothing without a network or with
 * an engine that cannot say which networks are open.
 */
import React from 'react';
import renderer from 'react-test-renderer';

let mockHasNetwork = true;
let mockNetworksEngine: unknown;
jest.mock('../../providers/AppProvider', () => ({
	useApp: () => ({ networksEngine: mockNetworksEngine, hasNetwork: mockHasNetwork }),
}));

const mockStop = jest.fn(async () => undefined);
const mockStart = jest.fn((_source: unknown) => ({ stop: mockStop }));
jest.mock('../../engines/timestamp-sweeper', () => ({
	...jest.requireActual('../../engines/timestamp-sweeper'),
	startAuthorityTimestampSweeper: (source: unknown) => mockStart(source),
}));

import { TimestampSweeperHost } from '../TimestampSweeperHost';

const engine = { getRecentNetworks: async () => [], getEstablishedContext: () => undefined };

beforeEach(() => {
	jest.clearAllMocks();
	mockHasNetwork = true;
	mockNetworksEngine = engine;
});

describe('TimestampSweeperHost', () => {
	it('H1 with a network: starts once over the networks engine and stops on unmount', async () => {
		let tr!: renderer.ReactTestRenderer;
		await renderer.act(async () => {
			tr = renderer.create(<TimestampSweeperHost />);
		});
		expect(tr.toJSON()).toBeNull();
		expect(mockStart).toHaveBeenCalledTimes(1);
		expect(mockStart.mock.calls[0]![0]).toBe(engine);
		await renderer.act(async () => {
			tr.update(<TimestampSweeperHost />);
		});
		expect(mockStart).toHaveBeenCalledTimes(1);
		await renderer.act(async () => tr.unmount());
		expect(mockStop).toHaveBeenCalledTimes(1);
	});

	it('H2 without a network it starts nothing', async () => {
		mockHasNetwork = false;
		await renderer.act(async () => {
			renderer.create(<TimestampSweeperHost />);
		});
		expect(mockStart).not.toHaveBeenCalled();
	});

	it('H3 an engine without getEstablishedContext starts nothing', async () => {
		mockNetworksEngine = { getRecentNetworks: async () => [] };
		await renderer.act(async () => {
			renderer.create(<TimestampSweeperHost />);
		});
		expect(mockStart).not.toHaveBeenCalled();
	});

	it('H4 the network going away stops the sweeper', async () => {
		let tr!: renderer.ReactTestRenderer;
		await renderer.act(async () => {
			tr = renderer.create(<TimestampSweeperHost />);
		});
		mockHasNetwork = false;
		await renderer.act(async () => {
			tr.update(<TimestampSweeperHost />);
		});
		expect(mockStop).toHaveBeenCalledTimes(1);
		expect(mockStart).toHaveBeenCalledTimes(1);
		await renderer.act(async () => tr.unmount());
		expect(mockStop).toHaveBeenCalledTimes(1);
	});
});
