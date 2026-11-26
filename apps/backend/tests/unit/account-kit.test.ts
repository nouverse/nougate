/**
 * The account kit (`core/account-provider`): what every provider written on it does without saying so.
 *
 * A provider of the tests' own, on a stand-in upstream that answers as a device-code OAuth server and an OpenAI-style
 * API do. What is held: a sign-in started, waited on and finished, keeping what the poll handed back and not the
 * sign-in's own secrets; a token renewed before its end, once however many requests need it; a 401 renewed and asked
 * again; a refusal for good taking the account out; a limit resting the account and the next one asked; a request's
 * own 4xx handed back, costing no account anything; a model one account lacks asked of the next; and no account said
 * as none.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProxyConfig, loadProxyConfig } from '@/config/manager';
import { AccountProvider } from '@/core/account-provider/provider';
import { deviceTokenAnswer, postForm, refreshGrant } from '@/core/account-provider/oauth';
import type { AccountProviderSpec } from '@/core/account-provider/types';
import { ModelUnavailableError, NoAccountError } from '@/core/upstream-errors';
import { ask, json, standIn } from './fixtures/stand-in';

let dir: string;
let upstream: ReturnType<typeof standIn>;

beforeAll(async () => {
  await loadProxyConfig();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nougate-kit-'));
  upstream = standIn();
});

afterEach(() => {
  upstream.restore();
  rmSync(dir, { recursive: true, force: true });
});

const chat = (text: string) => json({ id: 'c1', object: 'chat.completion', model: 'up', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
const answered = async (response: Response) => (await response.json()).choices[0].message.content;

let refreshes = 0;

function spec(): AccountProviderSpec {
  return {
    id: 'kit',
    displayName: 'Kit',
    accountCopy: { label: 'Kit', hint: 'test', order: 99 },
    async startSignIn() {
      const { body } = await postForm('https://auth.test/device', { client_id: 'c' });
      return { device: { device_code: body.device_code, user_code: 'ABCD', verification_uri: 'https://auth.test/go', expires_in: 600, interval: 1 }, state: { secret: 'pkce-verifier' } };
    },
    async pollSignIn(deviceCode) {
      const { body } = await postForm('https://auth.test/token', { device_code: deviceCode });
      const answer = deviceTokenAnswer(body);
      return 'tokens' in answer ? { ...answer, extra: { deviceId: 'dev-1' } } : answer;
    },
    async identify() {
      return { id: 'person-1', email: 'person@test', extra: { kept: 'yes' } };
    },
    async refresh(account) {
      refreshes++;
      return refreshGrant('https://auth.test/token', { refresh_token: account.refreshToken ?? '' });
    },
    refreshLeadMs: 60_000,
    dialect: 'openai',
    call(account, body) {
      return { url: 'https://api.test/chat', headers: { Authorization: `Bearer ${account.accessToken}` }, body };
    },
    models: [{ id: 'm1' }],
  };
}

function provider(extra: Partial<AccountProviderSpec> = {}) {
  refreshes = 0;
  return new AccountProvider({ ...spec(), ...extra }, join(dir, 'accounts.json'));
}

function account(p: AccountProvider, id: string, token: string, more: Record<string, unknown> = {}, health?: number) {
  p.pool.add({ id, providerId: 'kit', accessToken: token, ...more } as any);
  if (health !== undefined) p.pool.get(id)!.healthScore = health;
}

const bearer = (call: { headers: Record<string, string> }) => call.headers.authorization;

describe('a sign-in by device code', () => {
  test("is started, waited on, and kept once finished: what the poll handed back is kept, the sign-in's secrets are not", async () => {
    let ready = false;
    upstream.on((call) => (call.url === 'https://auth.test/device' ? json({ device_code: 'dc-1' }) : null));
    upstream.on((call) =>
      call.url === 'https://auth.test/token'
        ? ready
          ? json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 })
          : json({ error: 'authorization_pending' }, 400)
        : null,
    );
    const p = provider();

    expect(await p.addAccount({})).toMatchObject({ step: 'device_flow', device_code: 'dc-1', user_code: 'ABCD' });
    expect(await p.completeDeviceFlow('dc-1')).toEqual({ status: 'pending' });

    ready = true;
    expect((await p.completeDeviceFlow('dc-1')).status).toBe('success');
    const kept = p.pool.get('person-1')!;
    expect(kept).toMatchObject({ accessToken: 'at-1', refreshToken: 'rt-1', email: 'person@test', status: 'active' });
    expect(kept.expiresAt! - Date.now()).toBeGreaterThan(3500_000);
    expect(kept.extra).toEqual({ deviceId: 'dev-1', kept: 'yes' });
    // A code finished is not polled again.
    expect(await p.completeDeviceFlow('dc-1')).toMatchObject({ status: 'expired' });
  });

  test('a code nobody started, or one refused, ends the sign-in and keeps nothing', async () => {
    upstream.on((call) => (call.url === 'https://auth.test/device' ? json({ device_code: 'dc-2' }) : null));
    upstream.on((call) => (call.url === 'https://auth.test/token' ? json({ error: 'access_denied', error_description: 'no' }, 400) : null));
    const p = provider();
    expect(await p.completeDeviceFlow('never-started')).toMatchObject({ status: 'expired' });
    await p.addAccount({});
    expect(await p.completeDeviceFlow('dc-2')).toEqual({ status: 'expired', error: 'access_denied: no' });
    expect(p.pool.list()).toEqual([]);
  });
});

describe('a spec', () => {
  test('says where a call goes or carries it itself, one of the two, or the provider does not load', () => {
    const { call, ...noCall } = spec();
    expect(() => new AccountProvider(noCall as AccountProviderSpec, join(dir, 'a.json'))).toThrow('one of the two');
    expect(() => new AccountProvider({ ...spec(), transport: async () => new Response('') }, join(dir, 'b.json'))).toThrow('one of the two');
    expect(call).toBeDefined();
  });
});

describe('a pasted token', () => {
  test('is kept as the account\'s access token, named as a signed-in one is, with no refresh to spend', async () => {
    const p = provider();
    const added = await p.addAccount({ token: '  pasted-token \n' });
    expect(added).toMatchObject({ id: 'person-1', email: 'person@test' });
    expect(p.pool.get('person-1')).toMatchObject({ accessToken: 'pasted-token', refreshToken: undefined, expiresAt: undefined });
    await expect(p.addAccount({ code: 'x' })).rejects.toThrow('device code');
  });
});

describe('a token', () => {
  test('ending within the lead is renewed before the call, once however many requests need it at once', async () => {
    upstream.on((call) =>
      call.url === 'https://auth.test/token'
        ? new Promise((resolve) => setTimeout(() => resolve(json({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 })), 20))
        : null,
    );
    upstream.on((call) => (call.url === 'https://api.test/chat' ? chat(bearer(call)) : null));
    const p = provider();
    account(p, 'a', 'at-old', { refreshToken: 'rt-old', expiresAt: Date.now() + 1000 });

    const answers = await Promise.all([ask(p, 'm1'), ask(p, 'm1'), ask(p, 'm1')]);
    expect(refreshes).toBe(1);
    for (const answer of answers) expect(await answered(answer)).toBe('Bearer at-new');
    expect(p.pool.get('a')).toMatchObject({ accessToken: 'at-new', refreshToken: 'rt-new' });
    // Renewed with the refresh token it had, as the refresh grant asks.
    expect(upstream.to('https://auth.test/token')[0].body).toContain('refresh_token=rt-old');
  });

  test('the upstream refuses (401) though its clock was good: renewed, and the call asked again', async () => {
    upstream.on((call) => (call.url === 'https://auth.test/token' ? json({ access_token: 'at-2', expires_in: 3600 }) : null));
    upstream.on((call) => (call.url === 'https://api.test/chat' ? (bearer(call) === 'Bearer at-2' ? chat('ok') : json({ error: 'expired' }, 401)) : null));
    const p = provider();
    account(p, 'a', 'at-1', { refreshToken: 'rt', expiresAt: Date.now() + 3_000_000 });
    expect((await ask(p, 'm1')).status).toBe(200);
    expect(refreshes).toBe(1);
    expect(p.pool.get('a')!.status).toBe('active');
  });

  test('a refresh refused for good takes the account out, and the next account answers', async () => {
    upstream.on((call) => (call.url === 'https://auth.test/token' ? json({ error: 'invalid_grant' }, 400) : null));
    upstream.on((call) => (call.url === 'https://api.test/chat' ? chat(bearer(call)) : null));
    const p = provider();
    account(p, 'gone', 'at-gone', { refreshToken: 'rt', expiresAt: Date.now() + 1000 }, 100);
    account(p, 'fine', 'at-fine', {}, 90);
    expect(await answered(await ask(p, 'm1'))).toBe('Bearer at-fine');
    expect(p.pool.get('gone')!.status).toBe('invalid');
  });
});

describe('a refusal', () => {
  test('at a limit (429) rests the account for as long as the upstream said, and the next account answers', async () => {
    upstream.on((call) =>
      call.url === 'https://api.test/chat'
        ? bearer(call) === 'Bearer limited' ? json({ error: 'rate limited' }, 429, { 'Retry-After': '7200' }) : chat('second')
        : null,
    );
    const p = provider();
    account(p, 'limited', 'limited', {}, 100);
    account(p, 'second', 'second-token', {}, 50);
    expect(await answered(await ask(p, 'm1'))).toBe('second');
    expect(p.pool.coolingUntil(p.pool.get('limited')!, 'm1') - Date.now()).toBeGreaterThan(7000_000);
  });

  test('of the request itself (400) is handed back as the upstream said it, and costs no account anything', async () => {
    upstream.on((call) => (call.url === 'https://api.test/chat' ? json({ error: { message: 'messages: field required' } }, 400) : null));
    const p = provider();
    account(p, 'a', 't');
    const before = p.pool.get('a')!.healthScore;
    const answer = await ask(p, 'm1');
    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ error: { message: 'messages: field required' } });
    expect(p.pool.get('a')!.healthScore).toBe(before);
    expect(upstream.to('https://api.test/chat')).toHaveLength(1);
  });

  test('of a model one account lacks asks the next; when none has it, the model is said not to be offered', async () => {
    upstream.on((call) =>
      call.url === 'https://api.test/chat' ? (bearer(call) === 'Bearer has' ? chat('from the one that has it') : json({ error: { code: 'model_not_found' } }, 400)) : null,
    );
    const p = provider();
    account(p, 'lacks', 'lacks', {}, 100);
    account(p, 'has', 'has', {}, 50);
    expect(await answered(await ask(p, 'm1'))).toBe('from the one that has it');

    p.pool.remove('has');
    await expect(ask(p, 'm1')).rejects.toBeInstanceOf(ModelUnavailableError);
  });

  test('with no account signed in is said as that: a credential to add', async () => {
    await expect(ask(provider(), 'm1')).rejects.toBeInstanceOf(NoAccountError);
  });
});

describe('a renewal', () => {
  test('that fails for a moment leaves the still-good token in use, and is not tried again at once', async () => {
    upstream.on((call) => (call.url === 'https://auth.test/token' ? json({ error: 'temporarily_unavailable' }, 503) : null));
    upstream.on((call) => (call.url === 'https://api.test/chat' ? chat(bearer(call)) : null));
    const p = provider();
    account(p, 'a', 'at-still-good', { refreshToken: 'rt', expiresAt: Date.now() + 30_000 });
    expect(await answered(await ask(p, 'm1'))).toBe('Bearer at-still-good');
    expect(await answered(await ask(p, 'm1'))).toBe('Bearer at-still-good');
    expect(refreshes).toBe(1);
    expect(p.pool.get('a')!.status).toBe('active');
  });

  test('after a 401 is not made when another request already renewed the token: the new one is used', async () => {
    const p = provider();
    account(p, 'a', 'at-old', { refreshToken: 'rt', expiresAt: Date.now() + 3_000_000 });
    upstream.on((call) => {
      if (call.url !== 'https://api.test/chat') return null;
      if (bearer(call) === 'Bearer at-renewed') return chat('ok');
      // Another request renewed the token while this one was out with the old one.
      p.pool.get('a')!.accessToken = 'at-renewed';
      return json({ error: 'expired' }, 401);
    });
    expect(await answered(await ask(p, 'm1'))).toBe('ok');
    expect(refreshes).toBe(0);
  });
});

describe('a refusal of the account', () => {
  test('(a 403 naming no spent plan) costs it as a fatal error, and the next account is asked', async () => {
    upstream.on((call) => (call.url === 'https://api.test/chat' ? (bearer(call) === 'Bearer blocked' ? json({ error: 'forbidden' }, 403) : chat('next')) : null));
    const p = provider();
    account(p, 'blocked', 'blocked', {}, 100);
    account(p, 'next', 'next-token', {}, 40);
    expect(await answered(await ask(p, 'm1'))).toBe('next');
    expect(p.pool.get('blocked')!.healthScore).toBe(100 + getProxyConfig().scoring.penalties.fatalError);
  });

  test('at a limit rests the whole account: its plan is the account\'s, not one model\'s', async () => {
    upstream.on((call) => (call.url === 'https://api.test/chat' ? json({ error: { message: 'rate limit' } }, 429) : null));
    const p = provider({ models: [{ id: 'm1' }, { id: 'm2' }] });
    account(p, 'a', 't');
    await ask(p, 'm1').catch(() => null);
    expect(p.pool.coolingUntil(p.pool.get('a')!, 'm2')).toBeGreaterThan(Date.now());
    expect(p.pool.best({ modelId: 'm2' })).toBeNull();
  });
});

describe('the rotation strategy', () => {
  test('is applied: round-robin takes each account in turn, healthiest the healthiest; another is refused', () => {
    const p = provider();
    account(p, 'a', 'ta', {}, 100);
    account(p, 'b', 'tb', {}, 50);
    expect([p.pool.best()!.id, p.pool.best()!.id]).toEqual(['a', 'a']);
    p.pool.setStrategy('round-robin');
    expect([p.pool.best()!.id, p.pool.best()!.id, p.pool.best()!.id]).toEqual(['a', 'b', 'a']);
    expect(() => p.pool.setStrategy('hybrid')).toThrow('Unknown strategy');
  });
});

describe('a model the provider does not list', () => {
  test('is sent with a default spec where validation is bypassed, as a custom provider sends one', () => {
    const p = provider();
    const config = getProxyConfig();
    const before = config.bypassModelValidation;
    try {
      config.bypassModelValidation = false;
      expect(p.getModelRegistry().getSpec('m-new')).toBeNull();
      config.bypassModelValidation = true;
      expect(p.getModelRegistry().getSpec('m-new')).toMatchObject({ modelId: 'm-new', upstreamModelId: 'm-new' });
    } finally {
      config.bypassModelValidation = before;
    }
  });
});
