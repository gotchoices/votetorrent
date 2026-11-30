/**
 * KeyholderScreen.dkgPoll.test.tsx — while the Keyholder screen stays focused it re-checks for a due
 * key-generation round every DKG_POLL_INTERVAL_MS, and tells the keyholder to keep the screen on and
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

const mockGetEngine = jest.fn(async () => undefined);

jest.mock('../../../providers/AppProvider', () => ({
  useApp: () => ({ getEngine: mockGetEngine }),
}));
// The Invite button shows only to an officer holding 'ik' (useCurrentOfficerScopes); default: such an officer.
let mockOfficerScopes: string[] | undefined = ['ik'];
jest.mock('../../../hooks/useCurrentOfficerScopes', () => ({
  useCurrentOfficerScopes: () => ({ scopes: mockOfficerScopes, loading: false, refresh: () => undefined }),
}));

jest.mock('../../../engines/keyholder-vault', () => ({
  resolveKeyholderKeyVault: () => ({}),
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

async function render() {
  let tr!: renderer.ReactTestRenderer;
  await renderer.act(async () => {
    tr = renderer.create(<KeyholderScreen />);
  });
  await renderer.act(async () => {
    await Promise.resolve();
    await Promise.resolve();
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


import { AppState } from 'react-native';
import { DKG_POLL_INTERVAL_MS } from '../keyholder-dkg-poll';

function setAppState(state: string) {
  Object.defineProperty(AppState, 'currentState', { configurable: true, get: () => state });
}

const inProgress = { status: { phase: 'in-progress', self: { isDisqualified: false } }, advanced: true, actions: [] };
const complete = { status: { phase: 'complete', self: { isDisqualified: false } }, advanced: true, actions: [] };
const pending = { status: { phase: 'not-started', self: { isDisqualified: false } }, advanced: false, actions: [] };

async function tick(ms = DKG_POLL_INTERVAL_MS) {
  await renderer.act(async () => {
    jest.advanceTimersByTime(ms);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

afterEach(() => {
  jest.useRealTimers();
});

describe('KeyholderScreen: the open screen keeps key generation moving', () => {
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

  it('P4: leaving the screen stops the re-checks', async () => {
    mockDriveKeyholderDkg.mockResolvedValue(inProgress);
    await render();
    await renderer.act(async () => {
      for (const cleanup of focusCleanups) if (typeof cleanup === 'function') cleanup();
    });
    await tick();
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(1);
  });

  it('P5: no check runs while the app is in the background; it resumes when the app is back', async () => {
    mockDriveKeyholderDkg.mockResolvedValue(inProgress);
    await render();
    setAppState('background');
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(1);
    setAppState('inactive'); // iOS: its own Face ID sheet is up
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(2);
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
    mockDriveKeyholderDkg.mockResolvedValueOnce(pending).mockResolvedValue(inProgress);
    const tr = await render();
    expect(hasTestID(tr, 'keyholder-dkg-stay-notice')).toBe(false);
    await tick();
    expect(mockDriveKeyholderDkg).toHaveBeenCalledTimes(2);
    expect(hasTestID(tr, 'keyholder-dkg-stay-notice')).toBe(true);
  });

  it('N1: while a round is running it shows a spinner and asks the keyholder to keep the screen on and stay on the page', async () => {
    mockDriveKeyholderDkg.mockResolvedValue(inProgress);
    const tr = await render();
    const notice = tr.root.findByProps({ testID: 'keyholder-dkg-stay-notice' });
    expect(notice.findAll((n) => (n.type as unknown) === 'ActivityIndicator').length).toBeGreaterThan(0);
    expect(notice.findAll((n) => n.props?.children === 'keyholderDkgStayOnPage').length).toBeGreaterThan(0);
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
