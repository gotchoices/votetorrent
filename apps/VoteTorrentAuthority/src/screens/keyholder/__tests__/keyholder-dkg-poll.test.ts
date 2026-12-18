import { DKG_POLL_INTERVAL_MS, keyholderDkgKeepsPolling, keyholderDkgShowsStayNotice } from '../keyholder-dkg-poll';

describe('keyholder-dkg-poll', () => {
  it('re-checks every 10 seconds', () => {
    expect(DKG_POLL_INTERVAL_MS).toBe(10_000);
  });

  it('keeps checking until a terminal state, and stops after a declined prompt', () => {
    for (const s of ['loading', 'pending', 'inProgress', 'complaint', null] as const) {
      expect(keyholderDkgKeepsPolling(s, false)).toBe(true);
      expect(keyholderDkgKeepsPolling(s, true)).toBe(false);
    }
    for (const s of ['complete', 'failed', 'thresholdTooLow'] as const) {
      expect(keyholderDkgKeepsPolling(s, false)).toBe(false);
    }
  });

  it('asks the keyholder to stay on the page only while a round is running', () => {
    expect(keyholderDkgShowsStayNotice('inProgress')).toBe(true);
    expect(keyholderDkgShowsStayNotice('complaint')).toBe(true);
    for (const s of ['loading', 'pending', 'complete', 'failed', 'thresholdTooLow', null] as const) {
      expect(keyholderDkgShowsStayNotice(s)).toBe(false);
    }
  });
});
