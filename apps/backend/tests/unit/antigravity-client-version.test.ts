/**
 * What an Antigravity request claims to be decides what Google lists and serves it.
 *
 * On 2026-11-30 one account was asked for its models five ways. As the IDE (2.8.0, and 2.9.0, its
 * release that day) or under a bare "antigravity", the one Gemini 4 model was the nameless
 * `gemini-4-hydrogen-sonar`. As Antigravity's desktop app, `antigravity/hub/2.33.0`, with nothing
 * else changed, it had Hydrogen's four levels and the other Gemini 4 models. A generate goes the same
 * way: `gemini-4-hydrogen-low` answered 404 as the IDE and "ok" as the Hub. So every request, the
 * model list's among them, names the Hub.
 *
 * Google also answers a client older than its supported floor with "This version of Antigravity is
 * no longer supported" as the reply: the version is the Hub's current release.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import type { AntigravityAccount } from '@/providers/antigravity/auth/types';
import { requestAvailableModels } from '@/providers/antigravity/api/quota';
import { antigravitySpecs, parseListedModels } from '@/providers/antigravity/config/model-specs';
import { generateFingerprint, getClientHeaders } from '@/providers/antigravity/upstream/headers';
import { ANTIGRAVITY_HUB_REPLY } from './fixtures/upstream-models';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('what an Antigravity request claims to be', () => {
  test("is the Hub at its current release, on the fingerprint's own platform", () => {
    const fingerprint = generateFingerprint('a@example.com');
    expect(getClientHeaders('token', fingerprint)['User-Agent']).toBe(`antigravity/hub/2.33.0 ${fingerprint.platform}`);
    expect(['darwin/x64', 'darwin/arm64']).toContain(fingerprint.platform);
    expect(fingerprint.userAgent).toBe(`antigravity/hub/2.33.0 ${fingerprint.platform}`);
  });

  test('also for an account whose fingerprint was made when requests claimed the IDE', () => {
    const kept = { ...generateFingerprint('a@example.com'), platform: 'darwin/arm64', userAgent: 'antigravity/2.8.0 darwin/arm64' };
    expect(getClientHeaders('token', kept)['User-Agent']).toBe('antigravity/hub/2.33.0 darwin/arm64');
  });

  test('and the model list is asked for under it, never under a bare "antigravity"', async () => {
    const sent: Record<string, string>[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(init?.headers as Record<string, string>);
      return new Response(JSON.stringify({ models: {} }), { status: 200 });
    }) as typeof fetch;
    const account = { email: 'a@example.com', projectId: 'p', accessToken: 't', refreshToken: 'r', fingerprint: generateFingerprint('a@example.com') } as unknown as AntigravityAccount;
    await requestAvailableModels(account, 'https://daily-cloudcode-pa.googleapis.com');
    expect(sent.map((headers) => headers['User-Agent'])).toEqual([`antigravity/hub/2.33.0 ${account.fingerprint!.platform}`]);
  });
});

describe('the list Google gives the Hub', () => {
  const listed = parseListedModels(ANTIGRAVITY_HUB_REPLY);
  const specs = antigravitySpecs(listed);
  const ids = specs.map((spec) => spec.modelId);

  test("offers Gemini 4 Hydrogen at each of its levels, under Google's own id for it", () => {
    for (const level of ['low', 'medium', 'high', 'xhigh']) {
      const spec = specs.find((one) => one.modelId === `gemini-4-hydrogen-${level}`)!;
      expect({ id: spec.modelId, sentAs: spec.upstreamModelId ?? spec.modelId, thinks: spec.isThinking, byLevel: spec.thinksByLevel, out: spec.maxOutputTokens }).toEqual({
        id: `gemini-4-hydrogen-${level}`,
        sentAs: `gemini-4-hydrogen-${level}`,
        thinks: true,
        byLevel: true,
        out: 262144,
      });
    }
    expect(specs.find((one) => one.modelId === 'gemini-4-hydrogen-xhigh')!.displayName).toBe('Gemini 4 Hydrogen (XHigh)');
  });

  test('offers a level once: the tier ids that share a level\'s name are the same model', () => {
    expect(ids.filter((id) => id.includes('tiered'))).toEqual([]);
    expect(ids.length).toBe(new Set(ids).size);
  });

  test("leaves out a model the reply marks as not in the account's plan", () => {
    // Listed to be shown greyed out: `gemini-4-carbon-disabled`, "Not included with your current plan".
    expect(ids.filter((id) => /carbon|argon|neon|disabled/.test(id))).toEqual([]);
    expect(listed.map((model) => model.name).filter((name) => /Carbon|Argon|Neon/.test(name))).toEqual([]);
  });

  test("a tiered family whose levels the reply lists itself adds its alias alone", () => {
    const flash = specs.filter((spec) => spec.modelId.startsWith('gemini-3.8-flash'));
    expect(flash.map((spec) => [spec.modelId, spec.upstreamModelId ?? spec.modelId, spec.displayName]).sort()).toEqual([
      ['gemini-3.8-flash', 'gemini-3.8-flash-medium', 'Gemini 3.8 Flash'],
      ['gemini-3.8-flash-high', 'gemini-3.8-flash-high', 'Gemini 3.8 Flash (High)'],
      ['gemini-3.8-flash-low', 'gemini-3.8-flash-low', 'Gemini 3.8 Flash (Low)'],
      ['gemini-3.8-flash-medium', 'gemini-3.8-flash-medium', 'Gemini 3.8 Flash (Medium)'],
    ]);
  });
});
