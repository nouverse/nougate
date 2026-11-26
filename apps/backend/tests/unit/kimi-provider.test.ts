/**
 * Kimi Code, signed in and called as its own CLI does, against a stand-in for auth.kimi.com and api.kimi.com/coding.
 *
 * The stand-in answers in the shapes 9router's code and tests hold for the real service (an RFC 8628 device code, the
 * `/usages` answer with its numbers as strings); no Kimi account has been tried. Held: one device id for an account's
 * whole life, sent in the `X-Msh-*` headers at sign-in, at every refresh and on every call; a request passed on as
 * Chat Completions and its stream handed back; a token near its end renewed first; a limit resting the account; and
 * the plan's week and rate window read from `/usages`.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProxyConfig } from '@/config/manager';
import { ProviderUnavailableError } from '@/core/upstream-errors';
import { KimiProvider } from '@/providers/kimi';
import { ask, json, jwt, sse, standIn, streamedText } from './fixtures/stand-in';

const AUTH = 'https://auth.kimi.com/api/oauth';
const API = 'https://api.kimi.com/coding/v1';

let dir: string;
let upstream: ReturnType<typeof standIn>;

beforeAll(async () => {
  await loadProxyConfig();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nougate-kimi-'));
  upstream = standIn();
});

afterEach(() => {
  upstream.restore();
  rmSync(dir, { recursive: true, force: true });
});

const chunk = (content: string) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'kimi-for-coding', choices: [{ index: 0, delta: { content } }] })}\n\n`;
const answer = () => sse(chunk('Hel'), chunk('lo'), 'data: [DONE]\n\n');

function signedIn(more: Record<string, unknown> = {}) {
  const provider = new KimiProvider(join(dir, 'accounts.json'));
  provider.pool.add({ id: 'kimi-user', providerId: 'kimi-code', accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3_600_000, extra: { deviceId: 'device-1' }, ...more } as any);
  return provider;
}

describe('signing in', () => {
  test('by device code, with one device id from the first call on, and the account named by the token', async () => {
    let approved = false;
    upstream.on((call) =>
      call.url === `${AUTH}/device_authorization`
        ? json({ device_code: 'dev-1', user_code: 'KIMI-42', verification_uri: 'https://www.kimi.com/code/authorize_device', expires_in: 600, interval: 5 })
        : null,
    );
    upstream.on((call) =>
      call.url === `${AUTH}/token`
        ? approved
          ? json({ access_token: jwt({ sub: 'kimi-user' }), refresh_token: 'rt-new', expires_in: 3600 })
          : json({ error: 'authorization_pending' }, 400)
        : null,
    );
    const provider = new KimiProvider(join(dir, 'accounts.json'));

    expect(await provider.addAccount({})).toMatchObject({ step: 'device_flow', device_code: 'dev-1', user_code: 'KIMI-42' });
    expect(new URLSearchParams(upstream.to(`${AUTH}/device_authorization`)[0].body).get('client_id')).toBe('17e5f671-d194-4dfb-9706-5516cb48c098');
    expect(await provider.completeDeviceFlow('dev-1')).toEqual({ status: 'pending' });
    approved = true;
    expect((await provider.completeDeviceFlow('dev-1')).status).toBe('success');

    const deviceIds = upstream.calls.map((call) => call.headers['x-msh-device-id']);
    expect(new Set(deviceIds).size).toBe(1);
    expect(upstream.calls.every((call) => call.headers['x-msh-platform'] === 'nougate')).toBe(true);
    const kept = provider.pool.get('kimi-user')!;
    expect(kept.refreshToken).toBe('rt-new');
    expect(kept.extra).toEqual({ deviceId: deviceIds[0] });
  });
});

describe('a request', () => {
  test('is passed on as Chat Completions with its own headers, and its stream handed back', async () => {
    upstream.on((call) => (call.url === `${API}/chat/completions` ? answer() : null));
    const response = await ask(signedIn(), 'kimi-for-coding', { stream: true });
    expect(await streamedText(response)).toBe('Hello');
    const sent = upstream.to(`${API}/chat/completions`)[0];
    expect(sent.headers).toMatchObject({ authorization: 'Bearer at-1', 'x-msh-device-id': 'device-1', 'x-msh-platform': 'nougate' });
    expect(JSON.parse(sent.body)).toMatchObject({ model: 'kimi-for-coding', stream: true });
  });

  test('with a token near its end renews it first, under the same device id', async () => {
    upstream.on((call) => (call.url === `${AUTH}/token` ? json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 }) : null));
    upstream.on((call) => (call.url === `${API}/chat/completions` ? (call.headers.authorization === 'Bearer at-2' ? answer() : json({ error: 'expired' }, 401)) : null));
    const provider = signedIn({ expiresAt: Date.now() + 60_000 });
    expect(await streamedText(await ask(provider, 'kimi-for-coding', { stream: true }))).toBe('Hello');
    const renewal = upstream.to(`${AUTH}/token`)[0];
    expect(new URLSearchParams(renewal.body).get('refresh_token')).toBe('rt-1');
    expect(renewal.headers['x-msh-device-id']).toBe('device-1');
  });

  test("refused at the plan's limit (429) rests the account, and with no other the client is told to wait", async () => {
    upstream.on((call) => (call.url === `${API}/chat/completions` ? json({ error: { message: 'rate limit reached' } }, 429) : null));
    const provider = signedIn();
    expect(await ask(provider, 'kimi-for-coding').catch((error) => error)).toBeInstanceOf(ProviderUnavailableError);
    expect(provider.pool.get('kimi-user')!.status).toBe('cooldown');
  });
});

describe("the plan's use", () => {
  test('is read from /usages: the week, and the rate window', async () => {
    upstream.on((call) =>
      call.url === `${API}/usages`
        ? json({
            user: { membership: { level: 'LEVEL_ADVANCED' } },
            usage: { limit: '100', used: '35', remaining: '65', resetTime: '2026-08-01T00:00:00Z' },
            limits: [{ window: { type: 'rate' }, detail: { limit: '60', remaining: '40', resetTime: '2026-07-29T12:00:00Z' } }],
          })
        : null,
    );
    const quotas = await signedIn().getQuotas();
    expect(quotas.map((quota) => [quota.label, quota.used, quota.limit, quota.remainingFraction])).toEqual([
      ['This week', '35', '100', 0.65],
      ['Rate window', '20', '60', 40 / 60],
    ]);
    expect(upstream.to(`${API}/usages`)[0].headers['x-msh-device-id']).toBe('device-1');
  });
});
