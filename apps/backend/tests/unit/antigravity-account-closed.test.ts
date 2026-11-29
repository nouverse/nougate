/**
 * An account Google has closed does not fail the request that reached it.
 *
 * Google answers such an account with a 403 whose reason is TOS_VIOLATION, whatever was asked. Passed on as the
 * request's own refusal, one closed account in a pool failed every request that rotation gave it ("Access denied:
 * unknown_error"), while the accounts beside it could have answered. It rests now and the next is asked; when none is
 * left the client is told in Google's words, not sent to wait for a quota window.
 *
 * The body below is Google's, as a closed account was answered, with nothing of the account in it. The accounts are
 * fakes held in the manager's memory; nothing here asks Google and nothing is saved.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import type { AntigravityAccount } from '@/providers/antigravity/auth/types';

const manager = await import('@/providers/antigravity/auth/manager');
const { parseGoogleError } = await import('@/providers/antigravity/upstream/errors');
const { summarizeExhaustion } = await import('@/providers/antigravity/upstream/executor');

const GOOGLE_WORDS =
  'This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.';

const CLOSED_BODY = JSON.stringify({
  error: {
    code: 403,
    message: GOOGLE_WORDS,
    status: 'PERMISSION_DENIED',
    details: [
      {
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
        reason: 'TOS_VIOLATION',
        domain: 'cloudcode-pa.googleapis.com',
        metadata: { uiMessage: 'true', appeal_url: 'https://forms.example/appeal', appeal_url_link_text: 'Submit Appeal' },
      },
    ],
  },
});

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function account(email: string, more: Partial<AntigravityAccount> = {}): AntigravityAccount {
  return { email, refreshToken: 'fake-refresh-token', accessToken: 'fake-access-token', expiresAt: NOW + HOUR, projectId: 'fake-project', healthScore: 100, lastUsed: 0, tokenUsage: 0, ...more };
}

/** Put these accounts, and only these, in the manager's memory. Nothing is written. */
function hold(...accounts: AntigravityAccount[]): AntigravityAccount[] {
  const held = manager.getAccounts();
  const before = [...held];
  held.splice(0, held.length, ...accounts);
  return before;
}

let before: AntigravityAccount[] | null = null;
afterEach(() => {
  if (before) hold(...before);
  before = null;
});

describe("Google's answer to a closed account", () => {
  test('is read as the account closed, with its words kept', () => {
    const parsed = parseGoogleError(CLOSED_BODY);
    expect(parsed.isAccountClosed).toBe(true);
    expect(parsed.reason).toBe('account_disabled');
    expect(parsed.status).toBe(403);
    expect(parsed.message).toBe(GOOGLE_WORDS);
    // Not a model the account lacks, a quota or a validation: each of those is handled another way.
    expect([parsed.isModelUnsupported, parsed.isQuotaExhausted, parsed.isChallengeRequired]).toEqual([false, false, false]);
  });

  test('another 403 is not: a permission refused for a project closes no account', () => {
    const body = JSON.stringify({ error: { code: 403, message: 'Permission denied on resource project x.', status: 'PERMISSION_DENIED', details: [{ '@type': 't', reason: 'CONSUMER_INVALID' }] } });
    expect(parseGoogleError(body).isAccountClosed).toBe(false);
  });
});

describe('what the client is told when closed accounts are all there is', () => {
  const base = { model: 'antigravity:gemini-3-flash', attemptLogs: [], unsupportedCount: 0, systemicErrorCount: 0, lastStatus: 403, resetTime: '58m' };

  test("the one account asked is closed: a 403 in Google's words, not a quota to wait for", () => {
    const result = summarizeExhaustion({ ...base, attemptCount: 1, closed: { count: 1, why: GOOGLE_WORDS } });
    expect(result.status).toBe(403);
    const error = (result.body as { error: { message: string; code: string; type: string } }).error;
    expect(error.message).toBe(`Google has closed the account this could be asked on: ${GOOGLE_WORDS}`);
    expect([error.type, error.code]).toEqual(['access_denied', 'account_disabled']);
  });

  test('none could be asked, the whole pool resting for it: the same answer, with how many', () => {
    const result = summarizeExhaustion({ ...base, attemptCount: 0, lastStatus: 0, closed: { count: 2, why: GOOGLE_WORDS } });
    expect(result.status).toBe(403);
    expect(JSON.stringify(result.body)).toContain('Google has closed all 2 accounts this could be asked on');
  });

  test('a closed account beside one out of quota is still a quota: that one comes back', () => {
    const result = summarizeExhaustion({ ...base, attemptCount: 2, lastStatus: 429, closed: { count: 1, why: GOOGLE_WORDS } });
    expect(result.status).toBe(429);
    expect(JSON.stringify(result.body)).toContain('Next reset in 58m');
  });

  test('nothing closed is as before', () => {
    expect(summarizeExhaustion({ ...base, attemptCount: 0, lastStatus: 0 }).status).toBe(429);
  });
});

describe('a pool whose every account rests because Google closed it', () => {
  const resting = { [`sandbox|${manager.ACCOUNT_WIDE}`]: NOW + HOUR };

  test("is read with Google's words, so a request that can ask nobody says why", () => {
    before = hold(account('a@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }), account('b@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }));
    expect(manager.closedPool('sandbox', NOW)).toEqual({ count: 2, why: GOOGLE_WORDS });
  });

  test('is not one while an account is left to ask, a rest has ended, or the rest is another pool\'s', () => {
    before = hold(account('a@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }), account('b@test.invalid'));
    expect(manager.closedPool('sandbox', NOW)).toBeNull();
    hold(account('a@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }));
    expect(manager.closedPool('sandbox', NOW + HOUR + 1)).toBeNull();
    expect(manager.closedPool('cli', NOW)).toBeNull();
    // An account resting for its quota was closed by nobody.
    hold(account('a@test.invalid', { cooldowns: resting }));
    expect(manager.closedPool('sandbox', NOW)).toBeNull();
  });

  test('is not one with no account held: an empty pool is told as before', () => {
    before = hold();
    expect(manager.closedPool('sandbox', NOW)).toBeNull();
  });
});
