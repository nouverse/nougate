/**
 * MiniMax Code, signed in and called as mcode does, against a stand-in for account.minimax.io and agent.minimax.io.
 *
 * The stand-in answers as 9router's tests have the real service answer (`tests/unit/minimax-code.test.js`,
 * `minimax-code-usage.test.js`: the device code in both of its shapes, the status envelope while waiting, a refusal
 * naming a spent balance under 402 or 403); no MiniMax account has been tried. Held: the device code asked for with
 * PKCE and mcode's client, and polled by its user code where MiniMax gives no device code; the account named by
 * MiniMax's signed account API; a refresh token spent on use replaced by the one handed back; a request from an
 * OpenAI client sent as Anthropic Messages to the agent gateway with mcode's headers, and its stream handed back as
 * OpenAI chunks; and a refusal naming a spent balance resting the account, where a bare 403 does not.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProxyConfig } from '@/config/manager';
import { ProviderUnavailableError } from '@/core/upstream-errors';
import { MiniMaxProvider } from '@/providers/minimax';
import { ask, json, sse, standIn, streamedText } from './fixtures/stand-in';

const ACCOUNT = 'https://account.minimax.io/oauth2';
const MESSAGES = 'https://agent.minimax.io/mavis/api/v1/llm/v1/messages';
const USER_INFO = 'https://agent.minimax.io/v1/api/user/info';

let dir: string;
let upstream: ReturnType<typeof standIn>;

beforeAll(async () => {
  await loadProxyConfig();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nougate-minimax-'));
  upstream = standIn();
});

afterEach(() => {
  upstream.restore();
  rmSync(dir, { recursive: true, force: true });
});

const frame = (payload: Record<string, unknown>) => `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`;
const answer = () =>
  sse(
    frame({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'MiniMax-M3', content: [], usage: { input_tokens: 9, output_tokens: 0 } } }),
    frame({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } }),
    frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } }),
    frame({ type: 'content_block_stop', index: 0 }),
    frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
    frame({ type: 'message_stop' }),
  );

function signedIn(more: Record<string, unknown> = {}) {
  const provider = new MiniMaxProvider(join(dir, 'accounts.json'));
  provider.pool.add({ id: '42', providerId: 'minimax-code', accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3_600_000, ...more } as any);
  return provider;
}

const form = (call: { body: string }) => new URLSearchParams(call.body);

describe('signing in', () => {
  test("with PKCE and mcode's client; waiting said in MiniMax's own envelope; the account named by its signed account API", async () => {
    let approved = false;
    upstream.on((call) =>
      call.url === `${ACCOUNT}/device/code`
        ? json({ device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://account.minimax.io/activate', expires_in: 300, interval: 5 })
        : null,
    );
    upstream.on((call) =>
      call.url === `${ACCOUNT}/token` ? (approved ? json({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 3600 }) : json({ status: 'pending' })) : null,
    );
    upstream.on((call) => (call.url.startsWith(USER_INFO) ? json({ statusInfo: { code: 0 }, data: { userInfo: { realUserID: '42', userEmail: 'person@example.com', name: 'Ada' } } }) : null));
    const provider = new MiniMaxProvider(join(dir, 'accounts.json'));

    expect(await provider.addAccount({})).toMatchObject({ step: 'device_flow', device_code: 'dev-1', user_code: 'ABCD-1234', interval: 5, expires_in: 300 });
    const asked = form(upstream.to(`${ACCOUNT}/device/code`)[0]);
    expect([asked.get('client_id'), asked.get('scope'), asked.get('audience'), asked.get('code_challenge_method')]).toEqual(['mcode-public', 'agent.default', 'agent-backend', 'S256']);

    expect(await provider.completeDeviceFlow('dev-1')).toEqual({ status: 'pending' });
    approved = true;
    expect((await provider.completeDeviceFlow('dev-1')).status).toBe('success');

    const polled = form(upstream.to(`${ACCOUNT}/token`)[0]);
    expect(polled.get('device_code')).toBe('dev-1');
    // The verifier sent with the poll is the one whose challenge started the sign-in.
    const challenge = Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(polled.get('code_verifier')!)))).toString('base64url');
    expect(challenge).toBe(asked.get('code_challenge')!);
    const signed = upstream.to(USER_INFO)[0].headers;
    expect(signed['x-signature']).toMatch(/^[0-9a-f]{32}$/);
    expect(signed.yy).toMatch(/^[0-9a-f]{32}$/);
    expect(provider.pool.get('42')).toMatchObject({ accessToken: 'at-new', refreshToken: 'rt-new', email: 'person@example.com', label: 'Ada' });
    // Neither the verifier nor how it was polled outlives the sign-in.
    expect(provider.pool.get('42')!.extra ?? {}).toEqual({});
  });

  test('with no device code given, polled by its user code, its wait read in milliseconds', async () => {
    upstream.on((call) =>
      call.url === `${ACCOUNT}/device/code` ? json({ user_code: 'XYZ-9', verification_uri: 'https://account.minimax.io/activate', expired_in: Date.now() + 60_000, interval: 1500 }) : null,
    );
    upstream.on((call) => (call.url === `${ACCOUNT}/token` ? json({ status: 'slow_down' }) : null));
    const provider = new MiniMaxProvider(join(dir, 'accounts.json'));
    const started: any = await provider.addAccount({});
    expect(started).toMatchObject({ device_code: 'XYZ-9', interval: 2 });
    expect(started.expires_in).toBeGreaterThan(55);
    expect(await provider.completeDeviceFlow('XYZ-9')).toEqual({ status: 'pending' });
    const polled = form(upstream.to(`${ACCOUNT}/token`)[0]);
    expect(polled.get('user_code')).toBe('XYZ-9');
    expect(polled.get('device_code')).toBeNull();
  });
});

describe('a request', () => {
  test("from an OpenAI client goes as Anthropic Messages with mcode's headers, and streams back as OpenAI chunks", async () => {
    upstream.on((call) => (call.url === MESSAGES ? answer() : null));
    expect(await streamedText(await ask(signedIn(), 'MiniMax-M3', { stream: true }))).toBe('Hello');
    const sent = upstream.to(MESSAGES)[0];
    expect(sent.headers).toMatchObject({ authorization: 'Bearer at-1', 'anthropic-version': '2023-06-01', 'user-agent': 'MiniMaxAgent', 'x-mavis-agent-id': 'main', 'x-mavis-session-id': 'session-1' });
    const body = JSON.parse(sent.body);
    expect(body.model).toBe('MiniMax-M3');
    expect(body.system).toBeDefined();
    expect(body.messages).toMatchObject([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  });

  test('with a token near its end spends the refresh token on a new pair, and keeps the new one', async () => {
    upstream.on((call) => (call.url === `${ACCOUNT}/token` ? json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 }) : null));
    upstream.on((call) => (call.url === MESSAGES ? (call.headers.authorization === 'Bearer at-2' ? answer() : json({ error: 'expired' }, 401)) : null));
    const provider = signedIn({ expiresAt: Date.now() + 5 * 60_000 });
    expect(await streamedText(await ask(provider, 'MiniMax-M3', { stream: true }))).toBe('Hello');
    const renewal = form(upstream.to(`${ACCOUNT}/token`)[0]);
    expect([renewal.get('grant_type'), renewal.get('refresh_token'), renewal.get('scope'), renewal.get('audience')]).toEqual(['refresh_token', 'rt-1', 'agent.default', 'agent-backend']);
    expect(provider.pool.get('42')).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
  });

  test('refused with a spent balance, under 402 or 403, rests the account', async () => {
    for (const [status, said] of [[403, { message: 'insufficient balance' }], [402, '额度已用完']] as const) {
      upstream.on((call) => (call.url === MESSAGES ? (typeof said === 'string' ? new Response(said, { status }) : json(said, status)) : null));
      const provider = signedIn();
      expect(await ask(provider, 'MiniMax-M3').catch((error) => error)).toBeInstanceOf(ProviderUnavailableError);
      expect(provider.pool.get('42')!.status).toBe('cooldown');
      upstream.restore();
      upstream = standIn();
      rmSync(join(dir, 'accounts.json'), { force: true });
    }
  });

  test('refused with a 403 that names no balance refuses the account: it pays, but does not rest as at a spent plan', async () => {
    upstream.on((call) => (call.url === MESSAGES ? json({ error: { message: 'invalid token' } }, 403) : null));
    const provider = signedIn();
    const before = provider.pool.get('42')!.healthScore;
    expect(await ask(provider, 'MiniMax-M3').catch((error) => error)).toBeInstanceOf(ProviderUnavailableError);
    expect(provider.pool.get('42')!.healthScore).toBeLessThan(before);
    expect(provider.pool.get('42')!.status).toBe('active');
  });
});
