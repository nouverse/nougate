/**
 * Grok, signed in and called as Grok Build does, against a stand-in for auth.x.ai and cli-chat-proxy.grok.com.
 *
 * The stand-in answers in the shapes 9router's tests hold for the real service (its device code, its token answer,
 * the proxy's Responses events, its 402 at a spent credit, its billing answer); no xAI account has been tried. Held:
 * the sign-in as Grok Build asks for it and the account named by xAI's own id; a request from either client protocol
 * reaching the proxy as Grok Build's body with Grok Build's headers, and its answer handed back in the client's own
 * shape, streamed or whole; a token near its end renewed at xAI's token endpoint first; a spent credit resting the
 * account; and the billing read into the plan's bars.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProxyConfig } from '@/config/manager';
import { ProviderUnavailableError } from '@/core/upstream-errors';
import { GrokProvider, grokQuotas } from '@/providers/grok';
import { ask, json, jwt, sse, standIn, streamedText } from './fixtures/stand-in';

const AUTH = 'https://auth.x.ai/oauth2';
const PROXY = 'https://cli-chat-proxy.grok.com/v1';

let dir: string;
let upstream: ReturnType<typeof standIn>;

beforeAll(async () => {
  await loadProxyConfig();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nougate-grok-'));
  upstream = standIn();
});

afterEach(() => {
  upstream.restore();
  rmSync(dir, { recursive: true, force: true });
});

const event = (payload: Record<string, unknown>) => `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`;
const answer = () =>
  sse(
    event({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }),
    event({ type: 'response.output_text.delta', output_index: 0, delta: 'Hel' }),
    event({ type: 'response.output_text.delta', output_index: 0, delta: 'lo' }),
    event({ type: 'response.completed', response: { id: 'resp_1', status: 'completed', usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14 } } }),
  );

function signedIn(more: Record<string, unknown> = {}) {
  const provider = new GrokProvider(join(dir, 'accounts.json'));
  provider.pool.add({
    id: 'user-1',
    providerId: 'grok',
    email: 'person@example.com',
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: Date.now() + 3_600_000,
    extra: { email: 'person@example.com', userId: 'user-1', agentId: 'agent-1' },
    ...more,
  } as any);
  return provider;
}

const params = (call: { body: string }) => new URLSearchParams(call.body);

describe('signing in', () => {
  test("as Grok Build: its client and scopes, a code to approve, and the account named by xAI's own id", async () => {
    let approved = false;
    upstream.on((call) =>
      call.url === `${AUTH}/device/code`
        ? json({ device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://accounts.x.ai/device', verification_uri_complete: 'https://accounts.x.ai/device?code=ABCD-1234', expires_in: 900, interval: 5 })
        : null,
    );
    upstream.on((call) =>
      call.url === `${AUTH}/token`
        ? approved
          ? json({ access_token: 'at-new', refresh_token: 'rt-new', expires_in: 10800, id_token: jwt({ sub: 'user-1', email: 'person@example.com' }) })
          : json({ error: 'authorization_pending' }, 400)
        : null,
    );
    upstream.on((call) => (call.url === `${PROXY}/user` ? json({ userId: 'user-1', email: 'person@example.com', firstName: 'Ada', subscriptionTier: 'SuperGrok' }) : null));
    const provider = new GrokProvider(join(dir, 'accounts.json'));

    const started: any = await provider.addAccount({});
    expect(started).toMatchObject({ step: 'device_flow', device_code: 'dev-1', user_code: 'ABCD-1234', verification_uri: 'https://accounts.x.ai/device' });
    const asked = params(upstream.to(`${AUTH}/device/code`)[0]);
    expect(asked.get('client_id')).toBe('b1a00492-073a-47ea-816f-4c329264a828');
    expect(asked.get('scope')).toContain('grok-cli:access');
    expect(asked.get('referrer')).toBe('grok-build');
    expect(upstream.to(`${AUTH}/device/code`)[0].headers['user-agent']).toStartWith('grok-pager/');

    expect(await provider.completeDeviceFlow('dev-1')).toEqual({ status: 'pending' });
    approved = true;
    expect((await provider.completeDeviceFlow('dev-1')).status).toBe('success');

    const polled = params(upstream.to(`${AUTH}/token`)[0]);
    expect(polled.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:device_code');
    expect(upstream.to(`${PROXY}/user`)[0].headers['x-xai-token-auth']).toBe('xai-grok-cli');
    const kept = provider.pool.get('user-1')!;
    expect(kept).toMatchObject({ email: 'person@example.com', accessToken: 'at-new', refreshToken: 'rt-new' });
    expect(kept.extra).toMatchObject({ email: 'person@example.com', userId: 'user-1', subscriptionTier: 'SuperGrok' });
    expect(typeof kept.extra!.agentId).toBe('string');
  });
});

describe('a request', () => {
  test("from an OpenAI client reaches the proxy as Grok Build's body, and streams back as OpenAI chunks", async () => {
    upstream.on((call) => (call.url === `${PROXY}/responses` ? answer() : null));
    const response = await ask(signedIn(), 'grok-build', { stream: true });
    expect(response.status).toBe(200);
    expect(await streamedText(response)).toBe('Hello');

    const sent = upstream.to(`${PROXY}/responses`)[0];
    expect(sent.headers).toMatchObject({
      authorization: 'Bearer at-1',
      'x-grok-client-identifier': 'grok-shell',
      'x-grok-client-version': '1.0.116',
      'x-grok-model-override': 'grok-build',
      'x-grok-session-id': 'session-1',
      'x-grok-agent-id': 'agent-1',
      'x-grok-turn-idx': '1',
      'x-email': 'person@example.com',
      'x-userid': 'user-1',
    });
    const body = JSON.parse(sent.body);
    expect(body).toMatchObject({ model: 'grok-build', stream: true, store: false });
    expect(body.include).toContain('reasoning.encrypted_content');
    // Grok Build refuses an effort; the system message stays a system message.
    expect(body.reasoning).toEqual({ summary: 'concise' });
    expect(body.input[0]).toMatchObject({ type: 'message', role: 'system' });
    expect(Object.keys(body).every((key) => ['model', 'input', 'instructions', 'tools', 'tool_choice', 'stream', 'store', 'reasoning', 'include', 'temperature', 'top_p', 'max_output_tokens', 'parallel_tool_calls', 'text', 'metadata', 'prompt_cache_key'].includes(key))).toBe(true);
  });

  test('asked whole is still streamed from the proxy, and handed back whole; Grok 4.5 is given an effort', async () => {
    upstream.on((call) => (call.url === `${PROXY}/responses` ? answer() : null));
    const response = await ask(signedIn(), 'grok-4.5', { stream: false, body: { model: 'grok:grok-4.5', reasoning_effort: 'max', messages: [{ role: 'user', content: 'hi' }] } });
    expect((await response.json()).choices[0].message.content).toBe('Hello');
    const body = JSON.parse(upstream.to(`${PROXY}/responses`)[0].body);
    expect(body.stream).toBe(true);
    expect(body.reasoning.effort).toBe('xhigh');
  });

  test('from an Anthropic client is answered as Anthropic Messages', async () => {
    upstream.on((call) => (call.url === `${PROXY}/responses` ? answer() : null));
    const response = await ask(signedIn(), 'grok-build', { protocol: 'anthropic' });
    const message = await response.json();
    expect(message.type).toBe('message');
    expect(message.content.find((part: any) => part.type === 'text').text).toBe('Hello');
  });

  test("with a token near its end renews it at xAI's token endpoint first", async () => {
    upstream.on((call) => (call.url === `${AUTH}/token` ? json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 10800 }) : null));
    upstream.on((call) => (call.url === `${PROXY}/responses` ? (call.headers.authorization === 'Bearer at-2' ? answer() : json({ error: 'token expired' }, 401)) : null));
    const provider = signedIn({ expiresAt: Date.now() + 60_000 });
    expect(await streamedText(await ask(provider, 'grok-build', { stream: true }))).toBe('Hello');
    const renewal = params(upstream.to(`${AUTH}/token`)[0]);
    expect(renewal.get('grant_type')).toBe('refresh_token');
    expect(renewal.get('refresh_token')).toBe('rt-1');
    expect(renewal.get('client_id')).toBe('b1a00492-073a-47ea-816f-4c329264a828');
    expect(provider.pool.get('user-1')).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
  });

  test('refused at a spent credit (402) rests the account, and with no other the client is told to wait', async () => {
    upstream.on((call) =>
      call.url === `${PROXY}/responses` ? json({ code: 'personal-team-blocked:spending-limit', error: 'You have run out of credits' }, 402) : null,
    );
    const provider = signedIn();
    const refusal = await ask(provider, 'grok-build').catch((error) => error);
    expect(refusal).toBeInstanceOf(ProviderUnavailableError);
    expect(refusal.retryAfterSeconds).toBeGreaterThan(0);
    expect(provider.pool.get('user-1')!.status).toBe('cooldown');
  });
});

describe('a failure inside a stream that began 200', () => {
  const failed = (code: string, message: string) =>
    sse(
      event({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } }),
      event({ type: 'response.failed', response: { id: 'resp_1', status: 'failed', error: { code, message } } }),
    );

  test('at a usage limit is read before the account is credited: it rests, and the next account answers', async () => {
    upstream.on((call) => (call.url === `${PROXY}/responses` ? (call.headers.authorization === 'Bearer at-1' ? failed('usage_limit_reached', 'You have hit your limit') : answer()) : null));
    const provider = signedIn();
    provider.pool.get('user-1')!.healthScore = 100;
    provider.pool.add({ id: 'user-2', providerId: 'grok', accessToken: 'at-2', expiresAt: Date.now() + 3_600_000 } as any);
    provider.pool.get('user-2')!.healthScore = 50;
    expect(await streamedText(await ask(provider, 'grok-build', { stream: true }))).toBe('Hello');
    expect(provider.pool.get('user-1')!.status).toBe('cooldown');
  });

  test("of the request (a window exceeded) is handed back as the client's error, costing no account", async () => {
    upstream.on((call) => (call.url === `${PROXY}/responses` ? failed('context_length_exceeded', 'Your input exceeds the context window') : null));
    const provider = signedIn();
    const before = provider.pool.get('user-1')!.healthScore;
    const response = await ask(provider, 'grok-build', { stream: true });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('exceeds the context window');
    expect(provider.pool.get('user-1')!.healthScore).toBe(before);
  });
});

describe("the plan's use", () => {
  test('is read from the billing answer: the SuperGrok week, the on-demand credit, the monthly allowance', async () => {
    upstream.on((call) =>
      call.url === `${PROXY}/billing?format=credits`
        ? json({
            config: {
              currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-07-08T00:00:00+00:00', end: '2026-07-15T00:00:00+00:00' },
              creditUsagePercent: 99.0,
              onDemandCap: { val: 100 },
              onDemandUsed: { val: 35 },
              prepaidBalance: { val: 12.5 },
              billingPeriodEnd: '2026-07-15T00:00:00+00:00',
            },
          })
        : null,
    );
    const quotas = await signedIn().getQuotas();
    expect(quotas.map((quota) => [quota.label, quota.used, quota.limit])).toEqual([
      ['SuperGrok, this week', '99', '100'],
      ['On-demand credit', '35', '100'],
    ]);
    expect(upstream.to(`${PROXY}/billing`)[0].headers['x-xai-token-auth']).toBe('xai-grok-cli');
  });

  test('a cap of nothing, or a prepaid balance with no allowance, is drawn as no bar rather than a made-up one', () => {
    expect(grokQuotas('a', { config: { onDemandCap: { val: 0 }, onDemandUsed: { val: 0 }, prepaidBalance: { val: 12.5 } } })).toEqual([]);
    expect(grokQuotas('a', { monthlyLimit: { val: 1000 }, includedUsed: { val: 275 }, totalUsed: { val: 300 } })).toMatchObject([
      { label: 'Monthly included', used: '275', limit: '1000', remainingFraction: 0.725 },
    ]);
  });
});
