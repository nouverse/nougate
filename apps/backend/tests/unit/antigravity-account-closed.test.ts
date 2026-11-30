/**
 * An account Google has closed does not fail the request that reached it.
 *
 * Google answers such an account with a 403 whose reason is TOS_VIOLATION, whatever was asked. Passed on as the
 * request's own refusal, one closed account in a pool failed every request that rotation gave it ("Access denied:
 * unknown_error"), while the accounts beside it could have answered. It rests now and the next is asked; when none is
 * left the client is told in Google's words, not sent to wait for a quota window.
 *
 * The body below is Google's, as a closed account was answered, with nothing of the account in it. The accounts are
 * fakes held in the manager's memory; nothing here asks Google and nothing is saved by this process. The request
 * loop's own step saves the accounts file, so it runs in a process of its own with a scratch one
 * (`fixtures/closed-account-run.ts`).
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AntigravityAccount } from '@/providers/antigravity/auth/types';

const manager = await import('@/providers/antigravity/auth/manager');
const { parseGoogleError } = await import('@/providers/antigravity/upstream/errors');
const { maskAccount, summarizeExhaustion } = await import('@/providers/antigravity/upstream/executor');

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

const CONFIRM_WORDS = 'Verify your account to continue.';
const CONFIRM_BODY = JSON.stringify({
  error: {
    code: 403,
    message: CONFIRM_WORDS,
    status: 'PERMISSION_DENIED',
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.example/verify' } }],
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

  test('accounts Google wants confirmed by their owner are said so, where the answer was a quota to wait for', () => {
    const asked = 'Verify your account to continue.';
    const one = summarizeExhaustion({ ...base, attemptCount: 1, waiting: { count: 1, why: asked } });
    expect(one.status).toBe(403);
    expect((one.body as { error: { message: string; code: string } }).error).toMatchObject({
      message: `Google wants the owner of the account this could be asked on to confirm it first: ${asked}`,
      code: 'account_needs_owner',
    });
    // One closed and one waiting are both out of reach: still not a quota.
    const both = summarizeExhaustion({ ...base, attemptCount: 2, closed: { count: 1, why: GOOGLE_WORDS }, waiting: { count: 1, why: asked } });
    expect([both.status, JSON.stringify(both.body).includes('all 2 accounts')]).toEqual([403, true]);
    // Beside an account out of quota it is a quota: that one comes back.
    expect(summarizeExhaustion({ ...base, attemptCount: 2, lastStatus: 429, waiting: { count: 1, why: asked } }).status).toBe(429);
  });
});

describe('the accounts tried, as a client reads them', () => {
  test('are listed with their addresses masked: whoever holds a key does not learn whose accounts stand behind it', () => {
    const result = summarizeExhaustion({
      model: 'antigravity:gemini-3-flash',
      attemptCount: 2,
      attemptLogs: [
        { email: 'first.person@test.invalid', status: 429, reason: 'quota_exhausted' },
        { email: 'x@test.invalid', status: 429, reason: 'quota_exhausted' },
      ],
      unsupportedCount: 0,
      systemicErrorCount: 0,
      lastStatus: 429,
      resetTime: null,
    });
    const body = JSON.stringify(result.body);
    expect(body).not.toContain('first.person');
    expect((result.body as { error: { attempts: unknown } }).error.attempts).toEqual([
      { account: 'fi…@test.invalid', status: 429, reason: 'quota_exhausted' },
      { account: 'x…@test.invalid', status: 429, reason: 'quota_exhausted' },
    ]);
    expect(maskAccount('not-an-address')).toBe('an account');
  });
});

describe('a pool whose every account rests because Google closed it', () => {
  const resting = { [`sandbox|${manager.ACCOUNT_WIDE}`]: NOW + HOUR };

  test("is read with Google's words, so a request that can ask nobody says why", () => {
    before = hold(account('a@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }), account('b@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }));
    expect(manager.outOfReach('sandbox', NOW)).toEqual({ closed: { count: 2, why: GOOGLE_WORDS } });
  });

  test('is not one while an account is left to ask, a rest has ended, or the rest is another pool\'s', () => {
    before = hold(account('a@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }), account('b@test.invalid'));
    expect(manager.outOfReach('sandbox', NOW)).toBeNull();
    hold(account('a@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }));
    expect(manager.outOfReach('sandbox', NOW + HOUR + 1)).toBeNull();
    expect(manager.outOfReach('cli', NOW)).toBeNull();
    // An account resting for its quota was closed by nobody.
    hold(account('a@test.invalid', { cooldowns: resting }));
    expect(manager.outOfReach('sandbox', NOW)).toBeNull();
  });

  test('is not one with no account held: an empty pool is told as before', () => {
    before = hold();
    expect(manager.outOfReach('sandbox', NOW)).toBeNull();
  });

  test("an account flagged for its owner to confirm counts too, with what Google said of it", () => {
    const flagged = { type: 'CAPTCHA', url: 'https://accounts.example/verify', detectedAt: NOW, reason: 'validation_required', message: 'Verify your account to continue.' };
    before = hold(account('a@test.invalid', { challenge: flagged }), account('b@test.invalid', { closedWhy: GOOGLE_WORDS, cooldowns: resting }));
    expect(manager.outOfReach('sandbox', NOW)).toEqual({ closed: { count: 1, why: GOOGLE_WORDS }, waiting: { count: 1, why: 'Verify your account to continue.' } });
    // With an account left to ask, nobody is told anything of the flagged one.
    hold(account('a@test.invalid', { challenge: flagged }), account('b@test.invalid'));
    expect(manager.outOfReach('sandbox', NOW)).toBeNull();
    // Flagged with no words of Google's: said plainly, by its reason or as a confirmation asked.
    expect(manager.challengeWords({ reason: 'subscription_required' })).toBe('subscription_required');
    expect(manager.challengeWords(undefined)).toBe('Google asks for this account to be confirmed.');
  });
});

describe('the request loop, on a stand-in for Google', () => {
  test('rests the closed account and asks the next; alone, it answers in Google\'s words, asked once', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'nougate-closed-account-'));
    try {
      const child = Bun.spawn(['bun', 'run', join(import.meta.dir, 'fixtures', 'closed-account-run.ts')], {
        cwd: join(import.meta.dir, '..', '..'),
        env: { ...process.env, NOUGATE_HOME: scratch, ACCOUNTS_FILE: join(scratch, 'accounts.json'), CLOSED_BODY, CONFIRM_BODY },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const out = await new Response(child.stdout).text();
      const line = out.split('\n').find((one) => one.startsWith('RESULT '));
      if (!line) throw new Error(`the run printed no result (exit ${await child.exited}): ${(await new Response(child.stderr).text()).slice(-600)}`);
      const seen = JSON.parse(line.slice('RESULT '.length));

      // Beside another account: the closed one is asked, then the next, and the client has its answer.
      expect(seen.besideAnother.asked).toEqual(['closed@test.invalid', 'open@test.invalid']);
      expect(seen.besideAnother.status).toBe(200);
      expect(seen.besideAnother.body).toContain('open@test.invalid');
      // It rests about an hour, with Google's words kept for its card.
      expect(seen.rests.why).toBe(GOOGLE_WORDS);
      expect(seen.rests.until).toBeGreaterThan(55 * 60_000);
      expect(seen.rests.until).toBeLessThanOrEqual(HOUR);
      // While it rests, it is not asked at all.
      expect(seen.whileItRests.asked).toEqual(['open@test.invalid']);
      expect(seen.whileItRests.status).toBe(200);
      // Alone: asked once, not once per attempt, and the answer is Google's words.
      expect(seen.alone.asked).toEqual(['closed@test.invalid']);
      expect(seen.alone.status).toBe(403);
      expect(JSON.parse(seen.alone.body).error).toMatchObject({ code: 'account_disabled', message: `Google has closed the account this could be asked on: ${GOOGLE_WORDS}` });
      // Alone and resting: nobody is asked, and it still says why, where it said to wait for a quota.
      expect(seen.aloneWhileItRests.asked).toEqual([]);
      expect(seen.aloneWhileItRests.status).toBe(403);
      expect(JSON.parse(seen.aloneWhileItRests.body).error.message).toBe(`Google has closed the account this could be asked on: ${GOOGLE_WORDS}`);
      // An account Google wants confirmed: asked once and flagged, and both then and after the answer is what Google
      // asked, with no address in it, where it said the quota was spent.
      const confirm = `Google wants the owner of the account this could be asked on to confirm it first: ${CONFIRM_WORDS}`;
      expect(seen.toConfirm.asked).toEqual(['asked@test.invalid']);
      expect([seen.toConfirm.status, JSON.parse(seen.toConfirm.body).error.message]).toEqual([403, confirm]);
      expect(JSON.parse(seen.toConfirm.body).error.attempts).toEqual([{ account: 'as…@test.invalid', status: 403, reason: 'validation_required' }]);
      expect(seen.toConfirmAgain.asked).toEqual([]);
      expect([seen.toConfirmAgain.status, JSON.parse(seen.toConfirmAgain.body).error.message]).toEqual([403, confirm]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);
});
