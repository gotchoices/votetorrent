/**
 * AdministratorInvitationScreen.test.tsx — INV-02/04/05 screen-layer coverage.
 *
 * Phase 39 plan 39-04 (DEBT-09 test-coverage backfill, todo
 * 2026-06-24-inv-02-04-05-test-coverage). No jest coverage previously existed
 * for this screen (21-14 was UAT-only). Scaffolded from
 * RevokeKeyScreen.test.tsx / AuthorityInvitationScreen.test.tsx (same
 * react-test-renderer + mock*-prefixed module slots convention).
 *
 * Pins two invariants (Admin analog of INV-02/04/05):
 *   INV-02 (send mode): onSend calls createOfficerInvite({...}) then
 *     saveInviteWithSigning(invite, 'rad', signer), and the resulting share
 *     text contains the ephemeral invitePrivate (D-05/D-06).
 *   INV-04/05 (accept mode, accept + decline): navigation.goBack() is called
 *     ONLY when respondToInvite resolves; on a thrown/rejected
 *     respondToInvite, goBack is NOT called and errorMessage is set (rendered
 *     by <InlineError>).
 */

import React from 'react';
import renderer from 'react-test-renderer';
import { Alert, Share, StyleSheet } from 'react-native';
import { globalStyles } from '../../../theme/styles';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/curves/utils.js';
import { stashInviteShare } from '../../invitations/invite-share-handoff';

function makeShare(type: string) {
  const priv = secp256k1.utils.randomSecretKey();
  const invitePrivate = bytesToHex(priv);
  return {
    invitePrivate,
    text: JSON.stringify({ invitePrivate, inviteKey: bytesToHex(secp256k1.getPublicKey(priv)), expiration: 'x', type, name: 'Invitee' }),
  };
}
const mockResolveInviteSlot = jest.fn(async (_key: string, _type: string): Promise<any> => ({ status: 'live', cid: 'slot-cid-1' }));

const mockGoBack = jest.fn();
// Every navigation call the screen can make is recorded, so "no param holds the private key" is
// checked against what the SCREEN writes (setParams, onward navigation), not against the route
// params only this test writes (REVIEW WR-R5-09).
const mockNavigate = jest.fn();
const mockSetParams = jest.fn();
const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockDispatch = jest.fn();
const mockUsePreventRemove = jest.fn();
const mockCopyToClipboard = jest.fn(async (_text: string) => true);
jest.mock('../../../utils/copyToClipboard', () => ({ copyToClipboard: (text: string) => mockCopyToClipboard(text) }));
/** What the stack does on Back: run the guard callback when it is armed, otherwise pop. */
function pressBack() {
  const calls = mockUsePreventRemove.mock.calls;
  const [prevent, cb] = calls[calls.length - 1];
  if (prevent) {
    renderer.act(() => {
      cb({ data: { action: { type: 'GO_BACK' } } });
    });
  } else {
    mockGoBack();
  }
}
function lastPrevent(): boolean {
  const calls = mockUsePreventRemove.mock.calls;
  return calls[calls.length - 1][0];
}
function leaveButtons(): Array<{ text: string; style?: string; onPress?: () => void }> {
  const calls = (Alert.alert as jest.Mock).mock.calls;
  return calls[calls.length - 1][2];
}
/** Navigation calls whose arguments carry a 64-hex secret or the given private key. */
function navigationLeaks(invitePrivate: string): string[] {
  const out: string[] = [];
  const all: Array<[string, jest.Mock]> = [
    ['navigate', mockNavigate],
    ['setParams', mockSetParams],
    ['replace', mockReplace],
    ['push', mockPush],
    ['dispatch', mockDispatch],
  ];
  for (const [name, fn] of all) {
    for (const call of fn.mock.calls) {
      const text = JSON.stringify(call) ?? '';
      if (/[0-9a-f]{64}/i.test(text) || text.includes(invitePrivate)) out.push(`${name}: ${text.slice(0, 120)}`);
    }
  }
  return out;
}
const mockSetOptions = jest.fn();

let mockRouteParams: {
  mode: 'send' | 'accept';
  shareToken?: string;
  authority?: { id: string };
  officerInit?: { name: string; title: string };
} = { mode: 'send', authority: { id: 'authority-1' } };

const mockCreateOfficerInvite = jest.fn();
const mockSaveInviteWithSigning = jest.fn(async (..._args: any[]) => {});
const mockAuthorityEngine = {
  createOfficerInvite: mockCreateOfficerInvite,
  saveInviteWithSigning: mockSaveInviteWithSigning,
};

const mockGetNetworkDetails = jest.fn(async () => ({ network: { name: 'Test Network' } }));
const mockNetworkEngine = { getDetails: mockGetNetworkDetails };

const mockRespondToInvite = jest.fn(async () => {});
const mockGetOfficerInvite = jest.fn(async (_cid: string): Promise<any> => undefined);
const mockInvitationEngine = {
  resolveInviteSlot: mockResolveInviteSlot,
  respondToInvite: mockRespondToInvite,
  getOfficerInvite: mockGetOfficerInvite,
};

// getEngine<T>(name, initParams?) — dispatch by engine name; 'authority' is
// keyed by authority.id (AdministratorInvitationScreen passes it as initParams).
const mockGetEngine = jest.fn(async (name: string) => {
  if (name === 'network') return mockNetworkEngine;
  if (name === 'invitations') return mockInvitationEngine;
  if (name === 'authority') return mockAuthorityEngine;
  return undefined;
});

jest.mock('react-native-vector-icons/FontAwesome6', () => 'FontAwesome6');

const mockShowToast = jest.fn();
jest.mock('../../../components/Toast', () => ({ useToast: () => mockShowToast }));
jest.mock('@votetorrent/attestation-native', () => ({ setSecureScreen: jest.fn(async () => true) }));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('../../../providers/SettingsProvider', () => ({
  useSettings: () => ({ showHelpIcons: false }),
}));

jest.mock('../../../providers/AppProvider', () => ({
  useApp: () => ({ getEngine: mockGetEngine }),
}));

jest.mock('../../../engines/device-signer', () => ({
  createDeviceSigner: jest.fn(async () => ({
    signature: 'sig',
    signerKey: 'device-pub-key',
    signerUserId: 'user-1',
  })),
}));
jest.mock('../../../engines/device-user', () => ({
  getOrCreateDeviceUser: jest.fn(async () => ({ id: 'user-1', name: 'Device User' })),
}));
// 66.1-07 (D-12): the officer accept sends the device user's id, name and current signing key.
// userId is the SAME id the device-user mock above returns.
const MOCK_PROVISIONING = {
  userId: 'user-1',
  name: 'Device User',
  signingKey: { key: '02' + 'cd'.repeat(32), type: 'P', expiration: 2_100_000_000_000 },
};
const mockGetOfficerAcceptProvisioning = jest.fn(async (): Promise<any> => MOCK_PROVISIONING);
jest.mock('../../../engines/officer-accept-provisioning', () => ({
  getOfficerAcceptProvisioning: (...a: unknown[]) => (mockGetOfficerAcceptProvisioning as any)(...a),
}));

jest.mock('@react-navigation/native', () => ({
  useTheme: () => ({
    colors: {
      primary: '#007AFF',
      background: '#FFFFFF',
      card: '#F2F2F7',
      text: '#000000',
      border: '#C6C6C8',
      notification: '#FF3B30',
      error: '#FF3B30',
      textSecondary: '#888888',
      important: '#FF9500',
      success: '#34C759',
    },
  }),
  useFocusEffect: (cb: () => void | (() => void)) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require('react').useEffect(cb, [cb]);
  },
  useRoute: () => ({ params: mockRouteParams }),
  useNavigation: () => ({
    goBack: mockGoBack,
    navigate: mockNavigate,
    setOptions: mockSetOptions,
    setParams: mockSetParams,
    replace: mockReplace,
    push: mockPush,
    dispatch: mockDispatch,
  }),
  usePreventRemove: (prevent: boolean, cb: (e: unknown) => void) => mockUsePreventRemove(prevent, cb),
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const AdministratorInvitationModule = require('../AdministratorInvitationScreen');
const AdministratorInvitationScreen =
  AdministratorInvitationModule.default ?? AdministratorInvitationModule.AdministratorInvitationScreen;

async function render() {
  let tr!: renderer.ReactTestRenderer;
  await renderer.act(async () => {
    tr = renderer.create(<AdministratorInvitationScreen />);
  });
  await renderer.act(async () => {
    await Promise.resolve();
  });
  return tr;
}

function buttonByTitle(tr: renderer.ReactTestRenderer, title: string) {
  return tr.root.findAll((n) => n.props?.title === title && typeof n.props?.onPress === 'function')[0];
}

beforeEach(() => {
  jest.clearAllMocks();
  mockRouteParams = { mode: 'send', authority: { id: 'authority-1' } };
  mockCreateOfficerInvite.mockReturnValue({
    invitePrivate: 'admin-ephemeral-private-hex',
    inviteKey: 'admin-invite-key-hex',
    inviteSignature: 'admin-invite-sig',
    expiration: '2027-01-01T00:00:00.000Z',
    type: 'o',
    name: 'New Officer',
    title: 'Clerk',
  });
  mockSaveInviteWithSigning.mockResolvedValue(undefined);
  mockRespondToInvite.mockResolvedValue(undefined);
  // clearAllMocks keeps implementations; re-apply so a one-off rejection never leaks into the next case.
  mockGetOfficerAcceptProvisioning.mockReset();
  mockGetOfficerAcceptProvisioning.mockImplementation(async () => MOCK_PROVISIONING);
});

describe('AdministratorInvitationScreen — INV-02 (send mode real invitePrivate sharing)', () => {
  it('WR-R3-08: a double tap on Send in one frame saves one invitation', async () => {
    const tr = await render();
    await renderer.act(async () => {
      const nameInput = tr.root.findAll(
        (n) => n.props?.title === 'name' && typeof n.props?.onChangeText === 'function',
      )[0];
      nameInput.props.onChangeText('New Name');
    });

    await renderer.act(async () => {
      const titleInput = tr.root.findAll(
        (n) => n.props?.title === 'title' && typeof n.props?.onChangeText === 'function',
      )[0];
      titleInput.props.onChangeText('Clerk');
    });
    const onPress = buttonByTitle(tr, 'send').props.onPress;
    await renderer.act(async () => {
      await Promise.all([onPress(), onPress()]);
    });
    expect(mockSaveInviteWithSigning).toHaveBeenCalledTimes(1);
  });

  it('onSend calls createOfficerInvite then saveInviteWithSigning("rad") and the share text contains invitePrivate', async () => {
    const tr = await render();

    await renderer.act(async () => {
      const nameInput = tr.root.findAll(
        (n) => n.props?.title === 'name' && typeof n.props?.onChangeText === 'function',
      )[0];
      nameInput.props.onChangeText('New Officer');
    });
    await renderer.act(async () => {
      const titleInput = tr.root.findAll(
        (n) => n.props?.title === 'title' && typeof n.props?.onChangeText === 'function',
      )[0];
      titleInput.props.onChangeText('Clerk');
    });

    await renderer.act(async () => {
      await buttonByTitle(tr, 'send').props.onPress();
      await Promise.resolve();
    });

    expect(mockCreateOfficerInvite).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'New Officer', title: 'Clerk' }),
    );
    expect(mockSaveInviteWithSigning).toHaveBeenCalledTimes(1);
    const [invitePassed, scopePassed] = mockSaveInviteWithSigning.mock.calls[0];
    expect(invitePassed).toEqual(
      expect.objectContaining({ invitePrivate: 'admin-ephemeral-private-hex' }),
    );
    expect(scopePassed).toBe('rad');

    // The share payload (what SHARE / COPY send) must carry invitePrivate — the invitee's only path
    // to reconstruct the ephemeral key and accept (D-06) — but the screen must never show it (BIO-4).
    const block = tr.root.findAll((n) => n.props?.testIDPrefix === 'administrator-invitation-share' && typeof n.props?.shareText === 'string')[0];
    expect(block.props.shareText).toContain('invitePrivate');
    expect(block.props.shareText).toContain('admin-ephemeral-private-hex');
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).not.toContain('invitePrivate');
    expect(rendered).not.toContain('admin-ephemeral-private-hex');
  });

  const sendAdmin = async (tr: renderer.ReactTestRenderer) => {
    await renderer.act(async () => {
      tr.root.findAll((n) => n.props?.title === 'name' && typeof n.props?.onChangeText === 'function')[0].props.onChangeText('New Officer');
    });
    await renderer.act(async () => {
      tr.root.findAll((n) => n.props?.title === 'title' && typeof n.props?.onChangeText === 'function')[0].props.onChangeText('Clerk');
    });
    await renderer.act(async () => {
      await buttonByTitle(tr, 'send').props.onPress();
      await Promise.resolve();
    });
  };

  describe('leave guard (unshared invite)', () => {
    let alertSpy: jest.SpyInstance;
    beforeEach(() => {
      alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
      mockCopyToClipboard.mockResolvedValue(true);
    });
    afterEach(() => {
      alertSpy.mockRestore();
    });
    const tap = async (tr: renderer.ReactTestRenderer, id: string) => {
      const b = tr.root.findAll((n) => n.props?.testID === id && typeof n.props?.onPress === 'function')[0];
      await renderer.act(async () => {
        await b.props.onPress();
      });
    };

    it('B1: before Send, Back pops with no Alert', async () => {
      await render();
      expect(lastPrevent()).toBe(false);
      pressBack();
      expect(mockGoBack).toHaveBeenCalledTimes(1);
      expect(alertSpy).not.toHaveBeenCalled();
    });

    it('B2: after Send, Back raises the confirm Alert and the screen stays', async () => {
      const tr = await render();
      await sendAdmin(tr);
      expect(tr.root.findAll((n) => n.props?.testID === 'administrator-invitation-share-ready').length).toBeGreaterThan(0);
      pressBack();
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(alertSpy.mock.calls[0][0]).toBe('inviteLeaveUnsharedTitle');
      expect(mockGoBack).not.toHaveBeenCalled();
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(tr.root.findAll((n) => n.props?.testID === 'administrator-invitation-share-ready').length).toBeGreaterThan(0);
    });

    it('B3: the destructive button dispatches the blocked GO_BACK', async () => {
      const tr = await render();
      await sendAdmin(tr);
      pressBack();
      const leave = leaveButtons().find((b) => b.style === 'destructive')!;
      leave.onPress!();
      expect(mockDispatch).toHaveBeenCalledWith({ type: 'GO_BACK' });
    });

    it('B4: after a confirmed Copy, Back pops with no Alert', async () => {
      const tr = await render();
      await sendAdmin(tr);
      await tap(tr, 'administrator-invitation-share-copy');
      expect(mockCopyToClipboard).toHaveBeenCalledTimes(1);
      pressBack();
      expect(mockGoBack).toHaveBeenCalledTimes(1);
      expect(alertSpy).not.toHaveBeenCalled();
    });

    it('B5: after a Share that resolves sharedAction, Back pops with no Alert', async () => {
      jest.spyOn(Share, 'share').mockResolvedValue({ action: Share.sharedAction } as never);
      const tr = await render();
      await sendAdmin(tr);
      await tap(tr, 'administrator-invitation-share-share');
      pressBack();
      expect(mockGoBack).toHaveBeenCalledTimes(1);
      expect(alertSpy).not.toHaveBeenCalled();
    });
  });
});

describe('AdministratorInvitationScreen - send mode prefill', () => {
  const inputByTitle = (tr: renderer.ReactTestRenderer, title: string) =>
    tr.root.findAll((n) => n.props?.title === title && typeof n.props?.onChangeText === 'function')[0];

  it('starts Name and Title from officerInit and keeps them editable', async () => {
    mockRouteParams = { mode: 'send', authority: { id: 'authority-1' }, officerInit: { name: 'Bea Two', title: 'Clerk' } };
    const tr = await render();
    expect(inputByTitle(tr, 'name').props.value).toBe('Bea Two');
    expect(inputByTitle(tr, 'title').props.value).toBe('Clerk');
    await renderer.act(async () => {
      inputByTitle(tr, 'name').props.onChangeText('Bea Three');
    });
    expect(inputByTitle(tr, 'name').props.value).toBe('Bea Three');
  });

  it('starts empty without officerInit', async () => {
    const tr = await render();
    expect(inputByTitle(tr, 'name').props.value).toBe('');
    expect(inputByTitle(tr, 'title').props.value).toBe('');
  });
});

describe('AdministratorInvitationScreen - expired share', () => {
  const withExp = (text: string, expiration: string) => JSON.stringify({ ...JSON.parse(text), expiration });

  it('shows the expired notice and disables Accept for a past, Z-less (UTC) expiration; no lookup, no signing', async () => {
    mockRouteParams = { mode: 'accept', shareToken: stashInviteShare(withExp(makeShare('of').text, '2020-01-01T00:00:00.000')) };
    const tr = await render();
    expect(tr.root.findAll((n) => n.props?.testID === 'invitation-expired-notice').length).toBeGreaterThan(0);
    expect(JSON.stringify(tr.toJSON())).toContain('invitationAcceptExpired');
    expect(buttonByTitle(tr, 'accept').props.disabled).toBe(true);
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
    });
    expect(mockResolveInviteSlot).not.toHaveBeenCalled();
    expect(mockGetOfficerInvite).not.toHaveBeenCalled();
    expect(mockRespondToInvite).not.toHaveBeenCalled();
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('a future expiration (Z-less) still resolves and stays acceptable', async () => {
    mockRouteParams = { mode: 'accept', shareToken: stashInviteShare(withExp(makeShare('of').text, new Date(Date.now() + 3_600_000).toISOString().replace('Z', ''))) };
    mockGetOfficerInvite.mockResolvedValue({ invite: { name: 'Invitee', title: 'Clerk', scopes: [] } });
    mockResolveInviteSlot.mockResolvedValue({ status: 'live', cid: 'slot-cid-1' });
    const tr = await render();
    expect(tr.root.findAll((n) => n.props?.testID === 'invitation-expired-notice')).toHaveLength(0);
    expect(mockResolveInviteSlot).toHaveBeenCalled();
    expect(buttonByTitle(tr, 'accept').props.disabled).toBe(false);
  });
});

describe('AdministratorInvitationScreen - accept mode resolves the slot from the paste', () => {
  const SLOT = 'slot-cid-1';
  let share!: { invitePrivate: string; text: string };
  beforeEach(() => {
    share = makeShare('of');
    mockRouteParams = { mode: 'accept', shareToken: stashInviteShare(share.text) };
    mockResolveInviteSlot.mockResolvedValue({ status: 'live', cid: SLOT });
    mockGetOfficerInvite.mockResolvedValue({ invite: { name: 'Invitee', title: 'Clerk', scopes: [] } });
  });

  // todo 2026-11-23-authority-invitation-accept-dead-controls: the Figma frame's Create User chip, user card and
  // SIGN button had empty handlers. Accept / Reject in the footer is the only answer, so none of them render
  // and no control on the accept screen is a no-op.
  it('accept mode has no Create User, user card or SIGN control, and no pressable with an empty handler', async () => {
    const tr = await render();
    const json = JSON.stringify(tr.toJSON());
    expect(json).not.toContain('createUser');
    expect(json).not.toContain('"sign"');
    expect(tr.root.findAll((n) => n.props.title === 'sign')).toHaveLength(0);
    const EMPTY = /^\s*(function\s*\w*\s*\(\)\s*\{\s*\}|\(\)\s*=>\s*\{\s*\})\s*$/;
    const dead = tr.root.findAll((n) => typeof n.props.onPress === 'function' && EMPTY.test(String(n.props.onPress)));
    expect(dead).toHaveLength(0);
    expect(buttonByTitle(tr, 'accept')).toBeDefined();
    expect(buttonByTitle(tr, 'reject')).toBeDefined();
  });

  it('resolves by (InviteKey, of), loads the invite from the resolved Cid, and accept signs with it', async () => {
    const tr = await render();
    expect(mockResolveInviteSlot).toHaveBeenCalledWith(expect.any(String), 'of');
    expect(mockGetOfficerInvite).toHaveBeenCalledWith(SLOT);
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    expect(mockRespondToInvite).toHaveBeenCalledWith(SLOT, true, share.invitePrivate, undefined, 'user-1', undefined, MOCK_PROVISIONING);
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('D-12: accept sends the device user id as invokedId and the provisioning as the 7th argument', async () => {
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    expect(mockGetOfficerAcceptProvisioning).toHaveBeenCalledTimes(1);
    expect(mockRespondToInvite).toHaveBeenCalledTimes(1);
    const args = (mockRespondToInvite.mock.calls[0] as unknown[]);
    expect(args).toHaveLength(7);
    const officer = args[6] as typeof MOCK_PROVISIONING;
    expect(officer).toEqual(MOCK_PROVISIONING);
    expect(officer.userId).toBe('user-1');
    expect(args[4]).toBe(officer.userId);
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('D-12: decline never reads the provisioning and keeps the three-argument call', async () => {
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'reject').props.onPress();
      await Promise.resolve();
    });
    expect(mockGetOfficerAcceptProvisioning).not.toHaveBeenCalled();
    expect(mockRespondToInvite.mock.calls[0]).toEqual([SLOT, false, share.invitePrivate]);
  });

  it('D-12: a phone with no signing key goes to secure signing setup before any engine call', async () => {
    mockGetOfficerAcceptProvisioning.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'NO_KEY_PROVISIONED' }));
    const tr = await render();
    const resolvesBefore = mockResolveInviteSlot.mock.calls.length;
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    expect(mockRespondToInvite).not.toHaveBeenCalled();
    expect(mockResolveInviteSlot.mock.calls.length).toBe(resolvesBefore);
    expect(mockNavigate).toHaveBeenCalledWith('ProvisionSigningKey', { reason: 'first-run' });
    const errorWrap = tr.root.findByProps({ testID: 'administrator-invitation-error' });
    expect(errorWrap.findAll((n) => typeof n.props?.message === 'string' && n.props.message !== '')).toHaveLength(0);
    expect(JSON.stringify(tr.toJSON())).not.toContain('invitationAcceptFailed');
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('D-12: an engine officer-provisioning-required refusal shows the set-up-signing copy, no engine text', async () => {
    mockRespondToInvite.mockRejectedValueOnce(Object.assign(new Error('InvitationEngine: officer provisioning engine text'), { code: 'officer-provisioning-required' }));
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).toContain('adminChangeAcceptNeedsSigningKey');
    expect(rendered).not.toContain('InvitationEngine');
    expect(rendered).not.toContain('engine text');
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('decline signs with the resolved Cid and navigates back', async () => {
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'reject').props.onPress();
      await Promise.resolve();
    });
    expect(mockRespondToInvite).toHaveBeenCalledWith(SLOT, false, share.invitePrivate);
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('a respondToInvite failure maps to invitationAcceptFailed, shows no engine text, does not navigate', async () => {
    mockRespondToInvite.mockRejectedValueOnce(new Error('InvitationEngine.respondToInvite: InviteSlot not found for Cid: x'));
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    const rendered = JSON.stringify(tr.toJSON());
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(rendered).toContain('invitationAcceptFailed');
    expect(rendered).not.toContain('InvitationEngine');
    expect(rendered).not.toContain('Cid');
  });

  it('the refusal copy renders inside the screen padding, not flush at x=0 (UAT gap 4 item 6)', async () => {
    mockRespondToInvite.mockRejectedValueOnce(new Error('boom'));
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    const wrapper = tr.root.findByProps({ testID: 'administrator-invitation-error' });
    const style = StyleSheet.flatten(wrapper.props.style);
    expect(style.paddingHorizontal).toBe(globalStyles.container.padding);
    // the copy itself is a descendant of the padded wrapper
    const texts = wrapper.findAll((n) => n.props?.children === 'invitationAcceptFailed');
    expect(texts.length).toBeGreaterThan(0);
  });

  it('not-found renders invitationAcceptNotFound and never navigates', async () => {
    mockResolveInviteSlot.mockResolvedValue({ status: 'not-found' });
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    expect(JSON.stringify(tr.toJSON())).toContain('invitationAcceptNotFound');
    expect(mockRespondToInvite).not.toHaveBeenCalled();
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('a withdrawn or expired share renders invitationAcceptNoLongerValid, disables accept and reject, and never signs', async () => {
    mockResolveInviteSlot.mockResolvedValue({ status: 'no-longer-valid' });
    const tr = await render();
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).toContain('invitationAcceptNoLongerValid');
    expect(rendered).not.toContain('InvitationEngine');
    expect(rendered).not.toContain('Cid');
    expect(buttonByTitle(tr, 'accept').props.disabled).toBe(true);
    expect(buttonByTitle(tr, 'reject').props.disabled).toBe(true);
    expect(mockRespondToInvite).not.toHaveBeenCalled();
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('an engine-side refusal that races past the helper renders the generic failure copy, not the engine text', async () => {
    mockRespondToInvite.mockRejectedValueOnce(new Error('InvitationEngine.respondToInvite: This invitation was withdrawn or has expired'));
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).toContain('invitationAcceptFailed');
    expect(rendered).not.toContain('InvitationEngine');
    expect(rendered).not.toContain('withdrawn');
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('a share of another type renders invitationAcceptWrongType and never signs', async () => {
    mockRouteParams = { mode: 'accept', shareToken: stashInviteShare(makeShare('k').text) };
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
      await Promise.resolve();
    });
    expect(JSON.stringify(tr.toJSON())).toContain('invitationAcceptWrongType');
    expect(mockRespondToInvite).not.toHaveBeenCalled();
  });

  it('with no paste, accept and reject are disabled and the paste hint shows', async () => {
    mockRouteParams = { mode: 'accept' };
    const tr = await render();
    expect(buttonByTitle(tr, 'accept').props.disabled).toBe(true);
    expect(buttonByTitle(tr, 'reject').props.disabled).toBe(true);
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).toContain('invitationAcceptPasteHint');
    expect(rendered).not.toContain('"loading"');
  });

  it('uses the shared paste placeholder, not hardcoded English', async () => {
    mockRouteParams = { mode: 'accept' };
    const tr = await render();
    expect(JSON.stringify(tr.toJSON())).toContain('invitationAcceptPastePlaceholder');
  });

  it('labels the paste field once: no duplicate invitationKey heading above the input (UAT 62 K)', async () => {
    const tr = await render();
    const labels = tr.root.findAll((n) => (n.type as unknown) === 'Text' && n.props.children === 'invitationKey');
    expect(labels).toHaveLength(1);
  });
});

describe('AdministratorInvitationScreen - hardened accept (masked share, press-time resolve, latch, honest copy)', () => {
  const SLOT = 'slot-cid-1';
  const originalGetEngine = mockGetEngine.getMockImplementation() as any;
  let share!: { invitePrivate: string; text: string };
  const coded = (code: string) => Object.assign(new Error('engine text'), { code });
  const textInputs = (tr: renderer.ReactTestRenderer) => tr.root.findAll((n) => String(n.type) === 'TextInput');
  const byTestId = (tr: renderer.ReactTestRenderer, id: string) =>
    tr.root.findAll((n) => n.props?.testID === id && typeof n.props?.onPress === 'function')[0];
  const press = async (tr: renderer.ReactTestRenderer, title: string) => {
    await renderer.act(async () => {
      await buttonByTitle(tr, title).props.onPress();
      await Promise.resolve();
    });
  };
  beforeEach(() => {
    share = makeShare('of');
    mockRouteParams = { mode: 'accept', shareToken: stashInviteShare(share.text) };
    mockResolveInviteSlot.mockResolvedValue({ status: 'live', cid: SLOT });
    mockGetOfficerInvite.mockResolvedValue({ invite: { name: 'Invitee', title: 'Clerk', scopes: [] } });
  });
  afterEach(() => {
    mockGetEngine.mockImplementation(originalGetEngine);
  });

  it('opened with a shareToken: loads the share, shows only the summary, no field or param holds the private key', async () => {
    const tr = await render();
    expect(mockResolveInviteSlot).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(tr.toJSON())).toContain('invitationPastedSummary');
    expect(textInputs(tr).filter((n) => String(n.props.value ?? '').includes(share.invitePrivate))).toHaveLength(0);
    expect(JSON.stringify(tr.toJSON())).not.toContain(share.invitePrivate);
    expect(navigationLeaks(share.invitePrivate)).toEqual([]);
    expect(mockGetOfficerInvite).toHaveBeenCalledTimes(1);
  });

  it('gap7/WR-01: accept re-resolves at press time so a resend made while open is answered on the new head', async () => {
    mockResolveInviteSlot.mockReset();
    mockResolveInviteSlot.mockResolvedValueOnce({ status: 'live', cid: 'head-A' }).mockResolvedValue({ status: 'live', cid: 'head-B' });
    const tr = await render();
    await press(tr, 'accept');
    expect(mockRespondToInvite).toHaveBeenCalledWith('head-B', true, share.invitePrivate, undefined, 'user-1', undefined, MOCK_PROVISIONING);
  });

  it.each([
    ['invite-no-longer-valid', 'invitationAcceptNoLongerValid'],
    ['invite-superseded', 'invitationAcceptSuperseded'],
    ['invite-already-answered', 'invitationAcceptAlreadyAnswered'],
  ])('a respondToInvite refusal coded %s renders %s', async (code, key) => {
    mockRespondToInvite.mockRejectedValueOnce(coded(code));
    const tr = await render();
    await press(tr, 'accept');
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).toContain(key);
    expect(rendered).not.toContain('engine text');
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('gap6/IN-04: a double tap sends one respondToInvite and the footer is disabled while it is in flight', async () => {
    let release!: () => void;
    mockRespondToInvite.mockImplementationOnce(() => new Promise<void>((r) => { release = r; }));
    const tr = await render();
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    await renderer.act(async () => {
      first = buttonByTitle(tr, 'accept').props.onPress();
      second = buttonByTitle(tr, 'accept').props.onPress();
      await new Promise((r) => setTimeout(r, 0));
    });
    // In flight the Accept button reads "Accepting…" with a spinner, and both buttons are off.
    const footerButton = (which: 'accept' | 'reject') =>
      tr.root.findAll((n) => n.props?.testID === `signature-task-footer-${which}` && typeof n.props?.title === 'string' && typeof n.props?.onPress === 'function')[0];
    expect(footerButton('accept').props.title).toBe('acceptingBusy');
    expect(footerButton('accept').props.disabled).toBe(true);
    expect(footerButton('reject').props.disabled).toBe(true);
    await renderer.act(async () => {
      release();
      await Promise.all([first, second]);
    });
    expect(mockRespondToInvite).toHaveBeenCalledTimes(1);
  });

  it('a saved accept shows a confirmation', async () => {
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
    });
    expect(mockShowToast).toHaveBeenCalledWith('administratorAcceptSuccess', { testID: 'administrator-accept-success' });
  });

  it('a saved reject shows a confirmation', async () => {
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'reject').props.onPress();
    });
    expect(mockShowToast).toHaveBeenCalledWith('invitationRejectedToast', { testID: 'administrator-reject-success' });
  });

  it('a failed accept shows no confirmation', async () => {
    mockRespondToInvite.mockRejectedValueOnce(new Error('boom'));
    const tr = await render();
    await renderer.act(async () => {
      await buttonByTitle(tr, 'accept').props.onPress();
    });
    expect(mockShowToast).not.toHaveBeenCalled();
    expect(mockGoBack).not.toHaveBeenCalled();
  });

  it('gap9/IN-08: a stale error is cleared when an expired share is pasted after Clear', async () => {
    mockRespondToInvite.mockRejectedValueOnce(new Error('boom'));
    const tr = await render();
    await press(tr, 'accept');
    expect(JSON.stringify(tr.toJSON())).toContain('invitationAcceptFailed');
    await renderer.act(async () => {
      byTestId(tr, 'administrator-invitation-paste-clear').props.onPress();
    });
    expect(JSON.stringify(tr.toJSON())).not.toContain('invitationAcceptFailed');
    const expired = JSON.stringify({ ...JSON.parse(makeShare('of').text), expiration: '2020-01-01T00:00:00.000' });
    await renderer.act(async () => {
      tr.root.findAll((n) => n.props?.testID === 'administrator-invitation-paste-input' && typeof n.props?.onChangeText === 'function')[0].props.onChangeText(expired);
    });
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).not.toContain('invitationAcceptFailed');
    expect(rendered).toContain('invitationAcceptExpired');
  });

  // REVIEW WR-R5-07: the check above is satisfied by Clear alone. These put the stale error in place
  // AT the moment of the next paste (the field's value replaced while the error shows), so only the
  // paste effect itself can clear it.
  const pasteField = (tr: renderer.ReactTestRenderer) =>
    tr.root.findAll((n) => n.props?.testIDPrefix === 'administrator-invitation-paste' && typeof n.props?.onChangeText === 'function')[0];

  it('gap9/IN-08: an expired share pasted while a stale error shows clears it and shows only the expired notice', async () => {
    mockRespondToInvite.mockRejectedValueOnce(new Error('boom'));
    const tr = await render();
    await press(tr, 'accept');
    expect(JSON.stringify(tr.toJSON())).toContain('invitationAcceptFailed');
    const expired = JSON.stringify({ ...JSON.parse(makeShare('of').text), expiration: '2020-01-01T00:00:00.000' });
    await renderer.act(async () => {
      pasteField(tr).props.onChangeText(expired);
    });
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).not.toContain('invitationAcceptFailed');
    expect(rendered).toContain('invitationAcceptExpired');
  });

  it('gap9/IN-08: a parse-failing paste while a stale error shows clears it, and a following expired share keeps it clear', async () => {
    mockRespondToInvite.mockRejectedValueOnce(new Error('boom'));
    const tr = await render();
    await press(tr, 'accept');
    expect(JSON.stringify(tr.toJSON())).toContain('invitationAcceptFailed');
    await renderer.act(async () => {
      pasteField(tr).props.onChangeText('not a share');
    });
    let rendered = JSON.stringify(tr.toJSON());
    expect(rendered).not.toContain('invitationAcceptFailed');
    expect(rendered).not.toContain('invitationAcceptExpired');
    const expired = JSON.stringify({ ...JSON.parse(makeShare('of').text), expiration: '2020-01-01T00:00:00.000' });
    await renderer.act(async () => {
      pasteField(tr).props.onChangeText(expired);
    });
    rendered = JSON.stringify(tr.toJSON());
    expect(rendered).not.toContain('invitationAcceptFailed');
    expect(rendered).toContain('invitationAcceptExpired');
  });

  it('gap6/IN-03: a non-share load failure shows the load copy, not "could not respond"', async () => {
    mockResolveInviteSlot.mockRejectedValue(new Error('disk exploded'));
    const tr = await render();
    const rendered = JSON.stringify(tr.toJSON());
    expect(rendered).toContain('invitationLoadFailed');
    expect(rendered).not.toContain('invitationAcceptFailed');
    expect(rendered).not.toContain('disk exploded');
  });

  it('gap6/IN-03: the no-network error shows invitationNeedsNetwork', async () => {
    mockGetEngine.mockImplementation(async (name: string) => {
      if (name === 'invitations') throw Object.assign(new Error('no network'), { noNetworkEstablished: true });
      return originalGetEngine(name);
    });
    const tr = await render();
    expect(JSON.stringify(tr.toJSON())).toContain('invitationNeedsNetwork');
  });
});

describe('officer cohorts: an invitation that lets the officer invite voters', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { CadreNodeContext } = require('../../../providers/cadre-node-context');
  const GRANT = 'sereus-owner-grant:1.secret';
  const makeNode = (owners: string[]) => ({
    getIdentityOwnerKey: () => ({ publicKeyB64: 'ME', privateKeyB64: 'x' }),
    getIdentityOwnerSigner: () => ({}),
    getControlDatabase: () => ({ getOwnerKeys: async () => new Set(owners) }),
    getSeedBootstrapService: () => ({ canAuthorize: () => true }),
    createOwnerGrant: jest.fn(async () => ({ encoded: GRANT, reach: 'anywhere' })),
    redeemOwnerGrant: jest.fn(async (): Promise<any> => ({ ownerKey: 'ME', alreadyOwner: false })),
    wireOwnKeyIfOwner: jest.fn(async () => true),
  });
  const renderWith = async (node: unknown) => {
    let tr!: renderer.ReactTestRenderer;
    await renderer.act(async () => {
      tr = renderer.create(
        <CadreNodeContext.Provider value={{ node }}>
          <AdministratorInvitationScreen />
        </CadreNodeContext.Provider>,
      );
    });
    await renderer.act(async () => {
      await new Promise((r) => setImmediate(r));
    });
    return tr;
  };
  const byId = (tr: renderer.ReactTestRenderer, id: string, prop: string) =>
    tr.root.findAll((n) => n.props?.testID === id && typeof n.props?.[prop] === 'function')[0];
  const send = async (tr: renderer.ReactTestRenderer) => {
    await renderer.act(async () => {
      await buttonByTitle(tr, 'send').props.onPress();
    });
    return tr.root.findAll((n) => typeof n.props?.shareText === 'string')[0].props.shareText as string;
  };
  beforeEach(() => {
    jest.doMock('@serfab/cadre-core', () => ({ decodeOwnerGrant: (e: string) => ({ e }) }), { virtual: true });
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => (console.warn as jest.Mock).mockRestore());

  it('is off by default, and on it puts the owner grant in the share without showing it', async () => {
    const node = makeNode(['ME']);
    const off = await send(await renderWith(node));
    expect(node.createOwnerGrant).not.toHaveBeenCalled();
    expect(off).not.toContain('ownerGrant');

    const tr = await renderWith(node);
    await renderer.act(async () => {
      byId(tr, 'officer-invite-voters-toggle', 'onValueChange').props.onValueChange(true);
    });
    expect(JSON.parse(await send(tr)).ownerGrant).toBe(GRANT);
    expect(node.createOwnerGrant).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(tr.toJSON())).not.toContain('secret');
  });

  it('is not offered on a phone that is not an owner', async () => {
    const tr = await renderWith(makeNode(['SOMEONE']));
    expect(byId(tr, 'officer-invite-voters-toggle', 'onValueChange')).toBeUndefined();
  });

  const acceptWithGrant = async (node: unknown) => {
    mockRouteParams = { mode: 'accept' };
    mockGetOfficerInvite.mockResolvedValue({ invite: { name: 'B', title: 'T', scopes: ['vrg'] } });
    const text = JSON.stringify({ ...JSON.parse(makeShare('of').text), expiration: '2999-01-01T00:00:00', ownerGrant: GRANT });
    const tr = await renderWith(node);
    await renderer.act(async () => {
      tr.root.findAll((n) => n.props?.testIDPrefix === 'administrator-invitation-paste')[0].props.onChangeText(text);
      await new Promise((r) => setImmediate(r));
    });
    await renderer.act(async () => {
      await tr.root.findAll((n) => typeof n.props?.onAccept === 'function')[0].props.onAccept();
    });
    return tr;
  };

  it('redeems it after the accept is written', async () => {
    const node = makeNode([]);
    await acceptWithGrant(node);
    expect(mockRespondToInvite).toHaveBeenCalledTimes(1);
    expect(node.redeemOwnerGrant).toHaveBeenCalledTimes(1);
    expect(node.wireOwnKeyIfOwner).toHaveBeenCalledTimes(1);
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });

  it('a failed redeem keeps the screen, and Try again redeems without answering twice', async () => {
    const node = makeNode([]);
    node.redeemOwnerGrant.mockRejectedValueOnce(new Error('alone'));
    const tr = await acceptWithGrant(node);
    expect(mockGoBack).not.toHaveBeenCalled();
    expect(JSON.stringify(tr.toJSON())).toContain('officerInviteVotersPending');
    await renderer.act(async () => {
      await byId(tr, 'officer-invite-voters-retry', 'onPress').props.onPress();
    });
    expect(node.redeemOwnerGrant).toHaveBeenCalledTimes(2);
    expect(mockRespondToInvite).toHaveBeenCalledTimes(1);
    expect(mockGoBack).toHaveBeenCalledTimes(1);
  });
});
