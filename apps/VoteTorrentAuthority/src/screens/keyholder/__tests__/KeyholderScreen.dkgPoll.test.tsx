/**
 * KeyholderScreen.dkgPoll.test.tsx — while the Keyholder screen stays focused it re-checks for a due
 * key-generation round every DKG_POLL_INTERVAL_MS (also with the app in the background, under a
 * key-generation hold), and tells the keyholder to keep the screen on and
 * stay on the page while a round is running. Same mocks as KeyholderScreen.dkgStatus.test.tsx
 * (`driveKeyholderDkg` mocked, real row-state mapping, `useFocusEffect` run once on mount).
 */

import React from 'react';
import renderer from 'react-test-renderer';

const mockDriveKeyholderDkg = jest.fn();
const focusCallbacks: Array<() => void | (() => void)> = [];
const focusCleanups: Array<void | (() => void)> = [];

jest.mock('../keyholder-dkg-driver', () => {
  const actual = jest.requireActual('../keyholder-dkg-driver');
  return {
    ...actual,
    driveKeyholderDkg: (...args: unknown[]) => mockDriveKeyholderDkg(...args),
  };
});

const mockGetElectionDetails = jest.fn(async () => ({ election: { id: 'election-1' } }));
const mockElectionEngine = { getElectionDetails: mockGetElectionDetails };

// The runner looks for this phone's own seats: its keyholder identities (none by default), a vault
// that holds their signing keys, and the engine's seat read.
let mockIdentities: Array<{ userId: string }> = [];
jest.mock('../../../engines/keyholder-identity', () => ({
  ...jest.requireActual('../../../engines/keyholder-identity'),
  listKeyholderIdentities: async () => mockIdentities,
}));
const mockListKeyholderSeats = jest.fn(async (userIds: readonly string[]) =>
  userIds.map((userId) => ({ electionId: 'election-1', revision: 1, userId })),
);
const mockGetEngine = jest.fn(async (name?: string) => (name === 'keyholderDkg' ? { listKeyholderSeats: mockListKeyholderSeats } : undefined));

jest.mock('../../../providers/AppProvider', () => ({
  useApp: () => ({ getEngine: mockGetEngine }),
}));
// The Invite button shows only to an officer holding 'ik' (useCurrentOfficerScopes); default: such an officer.
let mockOfficerScopes: string[] | undefined = ['ik'];
jest.mock('../../../hooks/useCurrentOfficerScopes', () => ({
  useCurrentOfficerScopes: () => ({ scopes: mockOfficerScopes, loading: false, refresh: () => undefined }),
}));

jest.mock('../../../engines/keyholder-vault', () => ({
  resolveKeyholderKeyVault: () => ({ hasSecret: async () => true }),
}));

jest.mock('react-native-vector-icons/FontAwesome6', () => 'FontAwesome6');

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

let mockRouteParams: { keyholder: { invite: { name: string }; result?: { invokedId: string; isAccepted?: boolean } }; electionEngine: typeof mockElectionEngine; authorityId?: string };

const mockSetOptions = jest.fn();
const mockNavigate = jest.fn();

jest.mock('@react-navigation/native', () => ({
  useTheme: () => ({
    colors: { accent: '#ACCENT0', textSecondary: '#888888', success: '#00FF00', warning: '#FFA500', error: '#FF0000' },
  }),
  useRoute: () => ({ params: mockRouteParams }),
  useNavigation: () => ({ navigate: mockNavigate, setOptions: mockSetOptions }),
  useFocusEffect: (callback: () => void | (() => void)) => {
    const React = require('react');
    React.useEffect(() => {
      focusCallbacks.push(callback);
      const c = callback();
      focusCleanups.push(c);
      return c;
    }, []);
  },
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const KeyholderScreenModule = require('../KeyholderScreen');
const KeyholderScreen = KeyholderScreenModule.default ?? KeyholderScreenModule.KeyholderScreen;

// The page is a view of the app-level key-generation runner; each test starts with a fresh one.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const runnerModule = require('../../../engines/keyholder-dkg-runner') as typeof import('../../../engines/keyholder-dkg-runner');

/** Lets the runner's chain (election read, watch, drive, view) settle; bounded, so a pending drive never hangs a test. */
async function flushRunner() {
  for (let i = 0; i < 25; i++) await Promise.resolve();
}


async function render() {
  let tr!: renderer.ReactTestRenderer;
  await renderer.act(async () => {
    tr = renderer.create(<KeyholderScreen />);
  });
  await renderer.act(async () => {
    await flushRunner();
  });
  return tr;
}

function hasTestID(tr: renderer.ReactTestRenderer, testID: string): boolean {
  return tr.root.findAll((n) => n.props?.testID === testID).length > 0;
}

/** Walks up from `instance` to the nearest ancestor whose host type is `'View'`. */
function nearestViewAncestor(instance: renderer.ReactTestInstance): renderer.ReactTestInstance {
  let node: renderer.ReactTestInstance | null = instance.parent;
  while (node && (node.type as unknown) !== 'View') {
    node = node.parent;
  }
  if (!node) throw new Error('nearestViewAncestor: no View ancestor found');
  return node;
}

beforeEach(() => {
  runnerModule.__resetKeyholderDkgRunnerForTests();
  mockIdentities = [];
  jest.clearAllMocks();
  jest.useFakeTimers();
  setAppState('active');
  focusCallbacks.length = 0;
  focusCleanups.length = 0;
  mockGetElectionDetails.mockResolvedValue({ election: { id: 'election-1' } });
  mockRouteParams = {
    keyholder: { invite: { name: 'Alice' }, result: { invokedId: 'user-1' } },
    electionEngine: mockElectionEngine,
    authorityId: 'auth-1',
  };
});


import { AppState, Platform } from 'react-native';
import { DKG_IDLE_POLL_INTERVAL_MS, DKG_POLL_INTERVAL_MS } from '../keyholder-dkg-poll';

function setAppState(state: string) {
  Object.defineProperty(AppState, 'currentState', { configurable: true, get: () => state });
}

const inProgress = { status: { phase: 'in-progress', self: { isDisqualified: false } }, advanced: true, actions: [] };
const complete = { status: { phase: 'complete', self: { isDisqualified: false } }, advanced: true, actions: [] };
const pending = { status: { phase: 'not-started', self: { isDisqualified: false } }, advanced: false, actions: [] };

async function tick(ms = DKG_POLL_INTERVAL_MS) {
  await renderer.act(async () => {
    jest.advanceTimersByTime(ms);
    await flushRunner();
  });
}

afterEach(() => {
  jest.useRealTimers();
});

describe('KeyholderScreen and the key-generation runner keep key generation moving', () => {
  it('P1: while a round is running it re-checks every interval without leaving the screen', async () => {
    mockDriveKeyholderDkg.mockResolvedValue(inProgress);
    await render();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(1);
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(2);
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(3);
  });

  it('P2: the status updates by itself, and checking stops once key generation is complete', async () => {
    mockDriveKeyholderDkg.mockResolvedValueOnce(inProgress).mockResolvedValue(complete);
    const tr = await render();
    expect(hasTestID(tr, 'keyholder-dkg-status-inProgress')).toBe(true);
    await tick();
    expect(hasTestID(tr, 'keyholder-dkg-status-complete')).toBe(true);
    await tick();
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(2);
  });

  it('P3: a declined prompt stops the re-checks, so the keyholder is not asked again every few seconds', async () => {
    mockDriveKeyholderDkg.mockResolvedValue({ ...inProgress, error: { authDenied: true } });
    await render();
    await tick();
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(1);
  });

  it('P4: leaving the screen stops the re-checks of a seat this phone does not hold (an officer following it)', async () => {
    mockDriveKeyholderDkg.mockResolvedValue(inProgress);
    await render();
    await renderer.act(async () => {
      for (const cleanup of focusCleanups) if (typeof cleanup === 'function') cleanup();
    });
    await tick();
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(1);
  });

  it('P10: this phone\'s own seat keeps going after the keyholder leaves the page (the app-level runner)', async () => {
    mockIdentities = [{ userId: 'user-1' }];
    mockDriveKeyholderDkg.mockResolvedValue(inProgress);
    await render();
    expect(mockListKeyholderSeats).toHaveBeenCalledWith(['user-1']);
    const before = mockDriveKeyholderDkg.mock.calls.length;
    await renderer.act(async () => {
      for (const cleanup of focusCleanups) if (typeof cleanup === 'function') cleanup();
    });
    await tick();
    await tick();
    expect(mockDriveKeyholderDkg.mock.calls.length).toBe(before + 2);
    expect(mockDriveKeyholderDkg).toHaveBeenLastCalledWith(expect.anything(), 'election-1', 'user-1');
  });

  // Changed contract (background work): the loop no longer pauses in the background. It runs under a
  // key-generation hold, which keeps the app running there; a round's fingerprint step waits for the app.
  it('P5: checks keep running while the app is in the background', async () => {
    mockDriveKeyholderDkg.mockResolvedValue(inProgress);
    await render();
    setAppState('background');
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(2);
    setAppState('inactive'); // iOS: its own Face ID sheet is up
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(3);
  });

  describe('the key-generation hold', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const workflows = require('@votetorrent/workflows') as typeof import('@votetorrent/workflows');
    const held: string[] = [];
    beforeEach(() => {
      held.length = 0;
      workflows.setBackgroundWorkPort({
        hold: (reason) => {
          held.push(reason);
          return () => { held.splice(held.lastIndexOf(reason), 1); };
        },
      });
    });
    afterEach(() => workflows.setBackgroundWorkPort(undefined));

    it('H1: holds while the loop polls and lets go once key generation is complete', async () => {
      mockDriveKeyholderDkg.mockResolvedValueOnce(inProgress).mockResolvedValue(complete);
      await render();
      expect(held).toEqual(['key-generation']);
      await tick();
      expect(held).toEqual([]);
    });

    it('H2: leaving the page lets go of the hold of a seat this phone does not hold', async () => {
      mockDriveKeyholderDkg.mockResolvedValue(inProgress);
      await render();
      expect(held).toEqual(['key-generation']);
      await renderer.act(async () => {
        for (const cleanup of focusCleanups) if (typeof cleanup === 'function') cleanup();
      });
      expect(held).toEqual([]);
    });

    it('H3: a declined prompt lets go of the hold with the loop', async () => {
      mockDriveKeyholderDkg.mockResolvedValue({ ...inProgress, error: { authDenied: true } });
      await render();
      expect(held).toEqual([]);
    });
  });

  it('P6: a check never starts while the previous one is still running', async () => {
    let release!: (v: unknown) => void;
    mockDriveKeyholderDkg.mockImplementationOnce(() => new Promise((r) => { release = r; })).mockResolvedValue(inProgress);
    await render();
    await tick();
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(1);
    await renderer.act(async () => { release(inProgress); await Promise.resolve(); await Promise.resolve(); });
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(2);
  });

  it('P7: a keyholder waiting for others to join keeps checking, so the first round starts once they do', async () => {
    // 2026-12-07: while only waiting, the runner re-checks every DKG_IDLE_POLL_INTERVAL_MS, not every 10 s
    // (a change to a key-generation table re-checks at once; KeyholderDkgRunnerHost).
    mockDriveKeyholderDkg.mockResolvedValueOnce(pending).mockResolvedValue(inProgress);
    const tr = await render();
    expect(hasTestID(tr, 'keyholder-dkg-stay-notice')).toBe(false);
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(1);
    await tick(DKG_IDLE_POLL_INTERVAL_MS - DKG_POLL_INTERVAL_MS);
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(2);
    expect(hasTestID(tr, 'keyholder-dkg-stay-notice')).toBe(true);
  });

  it('N1: while a round is running it shows a spinner and says key generation keeps going by itself', async () => {
    mockDriveKeyholderDkg.mockResolvedValue(inProgress);
    const tr = await render();
    const notice = tr.root.findByProps({ testID: 'keyholder-dkg-stay-notice' });
    expect(notice.findAll((n) => (n.type as unknown) === 'ActivityIndicator').length).toBeGreaterThan(0);
    // Key generation keeps going by itself (the runner): Android says it also runs in the background,
    // iPhone asks to keep the app open (jest renders as iOS).
    const copyKey = Platform.OS === 'ios' ? 'keyholderDkgRunsWhileOpen' : 'keyholderDkgRunsInBackground';
    expect(notice.findAll((n) => n.props?.children === copyKey).length).toBeGreaterThan(0);
  });

  it('N2: the notice goes away once key generation is complete, and is not shown for a failed generation', async () => {
    mockDriveKeyholderDkg.mockResolvedValueOnce(inProgress).mockResolvedValue(complete);
    const tr = await render();
    expect(hasTestID(tr, 'keyholder-dkg-stay-notice')).toBe(true);
    await tick();
    expect(hasTestID(tr, 'keyholder-dkg-stay-notice')).toBe(false);

    mockDriveKeyholderDkg.mockReset();
    mockDriveKeyholderDkg.mockResolvedValue({ status: { phase: 'failed', self: { isDisqualified: false } }, advanced: false, actions: [] });
    const tr2 = await render();
    expect(hasTestID(tr2, 'keyholder-dkg-stay-notice')).toBe(false);
  });
});
