/**
 * Antigravity asks every account's `fetchAvailableModels` on every host and offers the union.
 *
 * Google moves accounts to a new model generation one by one: on 2026-11-09 one live account had
 * Claude 5.5 and the other Claude 4.6. And the hosts list different models: on 2026-11-25 Gemini 4
 * Hydrogen was on the daily hosts only, Gemini 2.5 Pro on the production host only. Every account is
 * asked on every host; a model any of them lists is offered with the hosts that listed it, and a
 * request for it goes to one of those. An account or host that cannot answer keeps the models its last
 * answer had; when none answers, the last list stays.
 *
 * The accounts are fakes held in the manager's memory with tokens that need no renewal, so nothing is
 * saved; `fetch` is stubbed and answers each account by its token, and by host where a test says so.
 * The kept list goes to a scratch data directory.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AntigravityAccount } from '@/providers/antigravity/auth/types';
import type { AntigravityModelSpec } from '@/providers/antigravity/config/shape';

const home = mkdtempSync(join(tmpdir(), 'nougate-antigravity-models-'));
const previousHome = process.env.NOUGATE_HOME;
process.env.NOUGATE_HOME = home;

const manager = await import('@/providers/antigravity/auth/manager');
const { antigravityModelList } = await import('@/providers/antigravity/api/models');
const { antigravityModelRegistry } = await import('@/providers/antigravity/config/model-specs');
const { generateFingerprint } = await import('@/providers/antigravity/upstream/headers');
const { ANTIGRAVITY_ENDPOINTS, ANTIGRAVITY_HOSTS } = await import('@/providers/antigravity/upstream/endpoints');
const { selectGoogleUrl } = await import('@/providers/antigravity/upstream/executor');
const { ANTIGRAVITY_DAILY_REPLY, ANTIGRAVITY_MOVED_REPLY, ANTIGRAVITY_NOT_MOVED_REPLY, ANTIGRAVITY_PRODUCTION_REPLY } = await import(
  './fixtures/upstream-models'
);

const DAILY = 'https://daily-cloudcode-pa.googleapis.com';
const PRODUCTION = 'https://cloudcode-pa.googleapis.com';
const DAILY_SANDBOX = 'https://daily-cloudcode-pa.sandbox.googleapis.com';

const HOUR = 3_600_000;
const realFetch = globalThis.fetch;
const realLog = console.log;
const realWarn = console.warn;
let accountsBefore: AntigravityAccount[] = [];
let asked: Array<{ url: string; token: string | null; body: string }> = [];

function account(email: string, token: string, availableModels?: string[]): AntigravityAccount {
  return {
    email,
    refreshToken: `refresh-${token}`,
    accessToken: token,
    expiresAt: Date.now() + HOUR,
    projectId: `project-${token}`,
    fingerprint: generateFingerprint(email),
    healthScore: 100,
    lastUsed: 0,
    tokenUsage: 0,
    ...(availableModels ? { availableModels } : {}),
  };
}

function hold(...accounts: AntigravityAccount[]): void {
  const held = manager.getAccounts();
  held.splice(0, held.length, ...accounts);
}

/** Google answers each account by its token, and each host by its origin: a reply, or a status. */
function google(answers: Record<string, (host: string) => Response>) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const token = new Headers(init?.headers).get('authorization')?.replace('Bearer ', '') ?? null;
    asked.push({ url: String(input), token, body: String(init?.body) });
    return answers[token ?? '']!(new URL(String(input)).origin);
  }) as typeof fetch;
}

/** The 2026-11-25 hosts: Hydrogen on the daily ones, Gemini 2.5 Pro on production. */
const byHost = (host: string) => Response.json(host === PRODUCTION ? ANTIGRAVITY_PRODUCTION_REPLY : ANTIGRAVITY_DAILY_REPLY);
const unavailable = () => new Response('{"error":"unavailable"}', { status: 503 });

const ids = () => antigravityModelRegistry.listModelIds();

beforeAll(() => {
  accountsBefore = [...manager.getAccounts()];
  console.log = () => {};
  console.warn = () => {};
});

afterEach(() => {
  globalThis.fetch = realFetch;
  asked = [];
  hold();
  antigravityModelRegistry.mergeLive([]);
});

afterAll(() => {
  hold(...accountsBefore);
  console.log = realLog;
  console.warn = realWarn;
  if (previousHome === undefined) delete process.env.NOUGATE_HOME;
  else process.env.NOUGATE_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
});

describe("Antigravity's list", () => {
  test("is every account's fetchAvailableModels on every host, united", async () => {
    hold(account('moved@test.invalid', 'token-moved'), account('not-moved@test.invalid', 'token-not-moved'));
    google({ 'token-moved': () => Response.json(ANTIGRAVITY_MOVED_REPLY), 'token-not-moved': () => Response.json(ANTIGRAVITY_NOT_MOVED_REPLY) });
    await antigravityModelList.refresh();

    expect(ANTIGRAVITY_HOSTS).toEqual([DAILY, PRODUCTION, DAILY_SANDBOX]);
    const each = ANTIGRAVITY_HOSTS.map((host) => `${host}/v1internal:fetchAvailableModels`);
    expect(asked.map((call) => call.url)).toEqual([...each, ...each]);
    expect(asked.map((call) => `${call.token} ${JSON.parse(call.body).project}`)).toEqual([
      ...each.map(() => 'token-moved project-token-moved'),
      ...each.map(() => 'token-not-moved project-token-not-moved'),
    ]);
    expect(ids()).toContain('claude-sonnet-5-5-high');
    expect(ids()).toContain('claude-sonnet-4-6');
    expect(ids()).toContain('gemini-3.8-flash-medium');
  });

  test('an account that cannot answer keeps the models its last answer had', async () => {
    hold(
      account('moved@test.invalid', 'token-moved', Object.keys(ANTIGRAVITY_MOVED_REPLY.models)),
      account('not-moved@test.invalid', 'token-not-moved', Object.keys(ANTIGRAVITY_NOT_MOVED_REPLY.models)),
    );
    google({ 'token-moved': () => Response.json(ANTIGRAVITY_MOVED_REPLY), 'token-not-moved': () => Response.json(ANTIGRAVITY_NOT_MOVED_REPLY) });
    await antigravityModelList.refresh();

    google({ 'token-moved': () => Response.json(ANTIGRAVITY_MOVED_REPLY), 'token-not-moved': unavailable });
    await antigravityModelList.refresh();

    // Claude 4.6 only the silent account lists: it stays.
    expect(ids()).toContain('claude-sonnet-4-6');
    expect(ids()).toContain('claude-opus-4-6-thinking');
  });

  test('when no account answers, the last list stays', async () => {
    hold(account('moved@test.invalid', 'token-moved'));
    google({ 'token-moved': () => Response.json(ANTIGRAVITY_MOVED_REPLY) });
    await antigravityModelList.refresh();
    const before = ids();

    google({ 'token-moved': unavailable });
    await antigravityModelList.refresh();

    expect(before.length).toBeGreaterThan(0);
    expect(ids()).toEqual(before);
  });

  test('a model an account stops listing, with every account answering, stops being offered', async () => {
    hold(account('moved@test.invalid', 'token-moved'));
    google({ 'token-moved': () => Response.json(ANTIGRAVITY_NOT_MOVED_REPLY) });
    await antigravityModelList.refresh();
    google({ 'token-moved': () => Response.json(ANTIGRAVITY_MOVED_REPLY) });
    await antigravityModelList.refresh();

    expect(ids()).not.toContain('claude-sonnet-4-6');
    expect(ids()).toContain('claude-opus-5-5-high');
  });

  test('nothing before Google has answered, and no account, no question', async () => {
    google({});
    await antigravityModelList.refresh();
    expect(asked).toHaveLength(0);
    expect(ids()).toEqual([]);
  });
});

describe('the hosts a model is listed on', () => {
  const spec = (id: string) => antigravityModelRegistry.getSpec(id) as AntigravityModelSpec | null;

  test('are kept with it, and a model only some hosts list is offered all the same', async () => {
    hold(account('one@test.invalid', 'token-one'));
    google({ 'token-one': byHost });
    await antigravityModelList.refresh();

    expect(spec('gemini-4-hydrogen-sonar')?.hosts).toEqual([DAILY, DAILY_SANDBOX]);
    expect(spec('gemini-2.5-pro')?.hosts).toEqual([PRODUCTION]);
    expect(spec('gemini-3-flash')?.hosts).toEqual([DAILY, PRODUCTION, DAILY_SANDBOX]);
    // A level of a tiered model goes where its family is listed.
    expect(spec('gemini-3.8-flash-high')?.hosts).toEqual([DAILY, PRODUCTION, DAILY_SANDBOX]);
  });

  test('are where a request for it goes, on every attempt', async () => {
    hold(account('one@test.invalid', 'token-one'));
    google({ 'token-one': byHost });
    await antigravityModelList.refresh();

    const hostsOnAttempts = (id: string) =>
      [1, 2, 3, 4].map((attempt) => new URL(selectGoogleUrl(ANTIGRAVITY_ENDPOINTS, false, attempt, false, spec(id)?.hosts)).origin);
    // Hydrogen never reaches production, which answered it with a 429 that reads as spent quota.
    expect(hostsOnAttempts('gemini-4-hydrogen-sonar')).toEqual([DAILY, DAILY_SANDBOX, DAILY_SANDBOX, DAILY_SANDBOX]);
    // Gemini 2.5 Pro never reaches a daily host, which answered it with a 404.
    expect(hostsOnAttempts('gemini-2.5-pro')).toEqual([PRODUCTION, PRODUCTION, PRODUCTION, PRODUCTION]);
    // A model no list has walks the whole pool, as before hosts were asked.
    expect([1, 2, 3].map((attempt) => new URL(selectGoogleUrl(ANTIGRAVITY_ENDPOINTS, false, attempt, false, undefined)).origin)).toEqual([
      DAILY,
      PRODUCTION,
      DAILY_SANDBOX,
    ]);
  });

  test('a host that cannot answer keeps the models it listed last', async () => {
    hold(account('one@test.invalid', 'token-one'));
    google({ 'token-one': byHost });
    await antigravityModelList.refresh();

    google({ 'token-one': (host) => (host === PRODUCTION ? unavailable() : byHost(host)) });
    await antigravityModelList.refresh();

    expect(spec('gemini-2.5-pro')?.hosts).toEqual([PRODUCTION]);
    expect(spec('gemini-4-hydrogen-sonar')?.hosts).toEqual([DAILY, DAILY_SANDBOX]);
  });
});

describe('a model only another account has', () => {
  // Gemini 4 Neon, Argon and Carbon are named in agy's own model table, and no account here listed
  // them on 2026-11-25. Their real ids are not known; this one stands for whichever an account with
  // access is listed, nameless, as Hydrogen was.
  const NEON = 'gemini-4-neon-sonar';
  const withNeon = {
    ...ANTIGRAVITY_DAILY_REPLY,
    models: { ...ANTIGRAVITY_DAILY_REPLY.models, [NEON]: ANTIGRAVITY_DAILY_REPLY.models['gemini-4-hydrogen-sonar'] },
  };

  test('is offered, and a request for it goes to that account, not to one without it', async () => {
    const mine = account('mine@test.invalid', 'token-mine', Object.keys(ANTIGRAVITY_DAILY_REPLY.models));
    const theirs = account('theirs@test.invalid', 'token-theirs', Object.keys(withNeon.models));
    hold(mine, theirs);
    google({ 'token-mine': () => Response.json(ANTIGRAVITY_DAILY_REPLY), 'token-theirs': () => Response.json(withNeon) });
    await antigravityModelList.refresh();

    expect(ids()).toContain(NEON);
    expect(antigravityModelRegistry.getSpec(NEON)?.displayName).toBe('Gemini 4 Neon Sonar');
    expect((await manager.getBestAccount('sandbox', NEON))?.email).toBe('theirs@test.invalid');
    expect(await manager.getBestAccount('sandbox', NEON, undefined, ['theirs@test.invalid'])).toBeNull();
  });
});

describe('an account added', () => {
  // Adding one exchanges a code with Google and saves the pool, which a test must not do, so the two
  // paths — the provider's and the dashboard's OAuth callback — are read rather than run.
  test.each([
    ['src/providers/antigravity/index.ts'],
    ['src/router/admin.ts'],
  ])('through %s, has the list asked for once it is stored', (file) => {
    const source = readFileSync(join(import.meta.dir, '..', '..', file), 'utf8');
    const stored = source.split('await addAccount(newAccount);').slice(1);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.trimStart()).toStartWith('void antigravityModelList.refresh();');
  });
});
