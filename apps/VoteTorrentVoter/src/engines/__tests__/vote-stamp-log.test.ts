/**
 * vote-stamp-log.test.ts: the `[vote-stamp]` device-log line carries counts and closed codes only.
 */
import { voteStampLine } from '../vote-stamp-log'

describe('voteStampLine', () => {
	it('V1 names each failed proxy request by index and code', () => {
		expect(voteStampLine({ asked: 2, tokens: 1, stored: 1, failed: [{ index: 1, code: 'http-503' }] }))
			.toBe('[vote-stamp] asked=2 tokens=1 stored=1 failed=tsa.1:http-503');
		expect(voteStampLine({ asked: 2, tokens: 0, stored: 0, failed: [{ index: 0, code: 'timeout' }, { index: 1, code: 'invalid-token:untrusted-signer' }] }))
			.toBe('[vote-stamp] asked=2 tokens=0 stored=0 failed=tsa.0:timeout,tsa.1:invalid-token:untrusted-signer');
	});

	it('V2 says none when nothing failed, and never prints a code that is not a closed word', () => {
		expect(voteStampLine({ asked: 1, tokens: 1, stored: 1, failed: [] })).toBe('[vote-stamp] asked=1 tokens=1 stored=1 failed=none');
		expect(voteStampLine({ asked: 1, tokens: 0, stored: 0, failed: [{ index: 0, code: 'https://tsa.example/a refused' }] }))
			.toBe('[vote-stamp] asked=1 tokens=0 stored=0 failed=tsa.0:other');
	});
});
