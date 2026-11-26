/**
 * Z.ai's GLM Coding Plan, signed in as ZCode does, against a stand-in for zcode.z.ai and api.z.ai.
 *
 * The stand-in answers as 9router's own test of this flow has the real service answer (`tests/unit/glm-oauth.test.js`,
 * `glm-usage.test.js`); no Z.ai account has been tried. Held: the poll token of Nougate's own starting and reading the
 * flow; the Z.ai token exchanged for the plan's key, found or made under the person's own project and never a team's;
 * the key as the account's credential, named by Z.ai's user id; a request passed on to the plan's endpoint and its
 * stream handed back; a key refused taking the account out (there is no refresh: a new sign-in brings it back); a
 * limit resting the account; and the plan's windows read from the monitor.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProxyConfig } from '@/config/manager';
import { ProviderUnavailableError } from '@/core/upstream-errors';
import { GlmProvider, glmQuotas } from '@/providers/glm';
import { ask, json, sse, standIn, streamedText } from './fixtures/stand-in';

const ZCODE = 'https://zcode.z.ai/api/v1/oauth/cli';
const API = 'https://api.z.ai';
const KEYS = `${API}/api/biz/v1/organization/org-1/projects/p-1/api_keys`;

let dir: string;
let upstream: ReturnType<typeof standIn>;

beforeAll(async () => {
  await loadProxyConfig();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nougate-glm-'));
  upstream = standIn();
});

afterEach(() => {
  upstream.restore();
  rmSync(dir, { recursive: true, force: true });
});

/** Z.ai's side of a sign-in, as 9router's test has it, with the plan's key already made or not. */
function zai(options: { ready: () => boolean; existingKey?: boolean }) {
  upstream.on((call) =>
    call.url === `${ZCODE}/init`
      ? json({ code: 0, data: { authorize_url: 'https://chat.z.ai/api/oauth/authorize?x=1', flow_id: 'flow-123', poll_interval_sec: 2, expires_at: Math.floor(Date.now() / 1000) + 300 } })
      : null,
  );
  upstream.on((call) =>
    call.url === `${ZCODE}/poll/flow-123`
      ? options.ready()
        ? json({ code: 0, data: { status: 'ready', token: 'zcode-jwt', providerId: 'zai', user: { user_id: 'u-1', name: 'Feavy', email: 'feavy@example.com' }, zai: { access_token: 'zai-oauth-token', refresh_token: 'zai-refresh-token' } } })
        : json({ code: 0, data: { status: 'pending' } })
      : null,
  );
  upstream.on((call) => (call.url === `${API}/api/auth/z/login` ? json({ code: 200, data: { access_token: 'zai-business-jwt' } }) : null));
  upstream.on((call) =>
    call.url === `${API}/api/biz/customer/getCustomerInfo`
      ? json({
          code: 200,
          data: {
            organizations: [
              { organizationId: 'team-org', organizationName: 'Team', projects: [{ projectId: 'team-p', projectName: 'Shared', projectType: '2' }] },
              // A team's project listed first in the person's own organisation, and their own not named "default".
              {
                organizationId: 'org-1',
                organizationName: '默认机构',
                projects: [
                  { projectId: 'team-p2', projectName: 'Team work', projectType: '2' },
                  { projectId: 'p-1', projectName: 'Mine', projectType: '1' },
                ],
              },
            ],
          },
        })
      : null,
  );
  upstream.on((call) =>
    call.url === KEYS && call.method === 'GET' ? json({ code: 200, data: options.existingKey ? [{ apiKey: 'key123', name: 'zcode-api-key' }] : [] }) : null,
  );
  upstream.on((call) => (call.url === KEYS && call.method === 'POST' ? json({ code: 200, data: { apiKey: 'key123', name: 'zcode-api-key' } }) : null));
  upstream.on((call) => (call.url === `${KEYS}/copy/key123` ? json({ code: 200, data: { secretKey: 'secret456' } }) : null));
}

function signedIn() {
  const provider = new GlmProvider(join(dir, 'accounts.json'));
  provider.pool.add({ id: 'u-1', providerId: 'glm', email: 'feavy@example.com', accessToken: 'key123.secret456' } as any);
  return provider;
}

const chunk = (content: string) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'glm-5.3', choices: [{ index: 0, delta: { content } }] })}\n\n`;

describe('signing in', () => {
  test("as ZCode: the flow read back with Nougate's own poll token, and the plan's key made under the person's own project", async () => {
    let ready = false;
    zai({ ready: () => ready });
    const provider = new GlmProvider(join(dir, 'accounts.json'));

    expect(await provider.addAccount({})).toMatchObject({ step: 'device_flow', device_code: 'flow-123', verification_uri: 'https://chat.z.ai/api/oauth/authorize?x=1' });
    const init = upstream.to(`${ZCODE}/init`)[0];
    expect(JSON.parse(init.body)).toEqual({ provider: 'zai' });
    expect(await provider.completeDeviceFlow('flow-123')).toEqual({ status: 'pending' });
    ready = true;
    expect((await provider.completeDeviceFlow('flow-123')).status).toBe('success');

    // The flow is read with the token that started it.
    expect(new Set(upstream.to(`${ZCODE}/`).map((call) => call.headers.authorization)).size).toBe(1);
    expect(JSON.parse(upstream.to(`${API}/api/auth/z/login`)[0].body)).toEqual({ token: 'zai-oauth-token' });
    expect(upstream.calls.some((call) => call.url.includes('team-'))).toBe(false);
    expect(upstream.to(KEYS).filter((call) => call.method === 'POST')).toHaveLength(1);
    const kept = provider.pool.get('u-1')!;
    expect(kept).toMatchObject({ accessToken: 'key123.secret456', email: 'feavy@example.com', label: 'Feavy' });
    expect(kept.refreshToken).toBeUndefined();
  });

  test('a plan key already there is used, not made again', async () => {
    zai({ ready: () => true, existingKey: true });
    const provider = new GlmProvider(join(dir, 'accounts.json'));
    await provider.addAccount({});
    expect((await provider.completeDeviceFlow('flow-123')).status).toBe('success');
    expect(upstream.to(KEYS).filter((call) => call.method === 'POST')).toHaveLength(0);
    expect(provider.pool.get('u-1')!.accessToken).toBe('key123.secret456');
  });
});

describe('a request', () => {
  test("is passed on to the plan's own endpoint with its key, and its stream handed back", async () => {
    upstream.on((call) => (call.url === `${API}/api/coding/paas/v4/chat/completions` ? sse(chunk('Hel'), chunk('lo'), 'data: [DONE]\n\n') : null));
    expect(await streamedText(await ask(signedIn(), 'glm-5.3', { stream: true }))).toBe('Hello');
    const sent = upstream.to(`${API}/api/coding/paas/v4/chat/completions`)[0];
    expect(sent.headers.authorization).toBe('Bearer key123.secret456');
    expect(JSON.parse(sent.body).model).toBe('glm-5.3');
  });

  test('with its key refused takes the account out: there is no refresh, a new sign-in brings it back', async () => {
    upstream.on((call) => (call.url.startsWith(`${API}/api/coding`) ? json({ error: { code: '1000', message: 'Authentication failed' } }, 401) : null));
    const provider = signedIn();
    await expect(ask(provider, 'glm-5.3')).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(provider.pool.get('u-1')!.status).toBe('invalid');
  });

  test("refused at the plan's limit (429) rests the account", async () => {
    upstream.on((call) => (call.url.startsWith(`${API}/api/coding`) ? json({ error: { message: 'Usage limit reached' } }, 429) : null));
    const provider = signedIn();
    expect(await ask(provider, 'glm-5.3').catch((error) => error)).toBeInstanceOf(ProviderUnavailableError);
    expect(provider.pool.get('u-1')!.status).toBe('cooldown');
  });
});

describe("the plan's use", () => {
  test("is read from Z.ai's monitor: the five-hour window and the week", async () => {
    upstream.on((call) =>
      call.url === `${API}/api/monitor/usage/quota/limit`
        ? json({
            code: 200,
            msg: 'Operation successful',
            data: {
              limits: [
                { type: 'CREDIT_LIMIT', unit: 3, number: 5, usage: 2000, currentValue: 0, remaining: 1999, percentage: 25, nextResetTime: Date.now() + 3_600_000 },
                { type: 'CREDIT_LIMIT', unit: 6, number: 1, usage: 10000, currentValue: 0, remaining: 9999, percentage: 10, nextResetTime: Date.now() + 86_400_000 * 3 },
              ],
              level: 'lite',
            },
            success: true,
          })
        : null,
    );
    const quotas = await signedIn().getQuotas();
    expect(quotas.map((quota) => [quota.label, quota.used, quota.limit, quota.unit])).toEqual([
      ['Every 5 hours', '25', '100', '%'],
      ['This week', '10', '100', '%'],
    ]);
    expect(quotas[1].resetIn).toMatch(/^[23]d/);
    expect(upstream.to(`${API}/api/monitor`)[0].headers.authorization).toBe('Bearer key123.secret456');
  });

  test('a token window with no unit is still drawn, under a plain name', () => {
    const quotas = glmQuotas('u-1', { code: 200, data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 40 }], level: 'standard' } });
    expect(quotas).toMatchObject([{ label: 'Tokens', used: '40', limit: '100', remainingFraction: 0.6 }]);
  });
});
