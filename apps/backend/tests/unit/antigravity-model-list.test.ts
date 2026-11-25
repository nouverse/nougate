/**
 * While some Antigravity account's own list from Google has a model, only those accounts are offered it.
 *
 * Google moves accounts to a new model generation one by one, and an account asked for a model it
 * does not list answers "no longer available" as a 200 reply: one not yet on Claude 5.5 answers 5.5
 * so, one already moved answers 4.6 so, and the client takes it as the model's answer. The list is
 * what fetchAvailableModels returned for the account. An account with no list yet stays eligible,
 * and a model no account lists is asked of Google all the same: Nougate refuses no model by its lists.
 *
 * The accounts are fakes held in the manager's memory, with tokens that need no refresh, and `fetch`
 * is stubbed: nothing reaches Google and nothing is written.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { AntigravityAccount } from '@/providers/antigravity/auth/types';

// Nothing here saves accounts. Should a regression make selection save, the file lands in a scratch
// directory rather than in data/, as long as this test file is the first to load the storage module:
// test files share their modules.
const tempDir = mkdtempSync(join(tmpdir(), 'nougate-model-list-'));
const previousAccountsFile = process.env.ACCOUNTS_FILE;
process.env.ACCOUNTS_FILE = join(tempDir, 'accounts.json');

const { loadProxyConfig } = await import('@/config/manager');
const manager = await import('@/providers/antigravity/auth/manager');
const { fetchQuota, parseAvailableModelIds, parseQuotaResponse } = await import('@/providers/antigravity/api/quota');
const { antigravityModelRegistry } = await import('@/providers/antigravity/config/model-specs');
const { AntigravityExecutor, summarizeExhaustion } = await import('@/providers/antigravity/upstream/executor');
const { generateFingerprint } = await import('@/providers/antigravity/upstream/headers');
const { clearSeeds, seedAntigravity } = await import('./fixtures/upstream-models');

const HOUR = 60 * 60 * 1000;
const realFetch = globalThis.fetch;
let accountsBefore: AntigravityAccount[] = [];

/**
 * The ids live accounts listed on 2026-11-08: four not yet moved to Claude 5.5, one moved. Gemini 3.8 Flash is listed
 * once, as `gemini-3.8-flash-tiered`, though it is sent at its levels (`gemini-3.8-flash-medium`).
 */
const SHARED = [
  'chat_20706',
  'chat_23310',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash-thinking',
  'gemini-2.5-pro',
  'gemini-3-flash',
  'gemini-3.1-flash-image',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash-tiered',
  'gpt-oss-120b-medium',
  'tab_flash_lite_preview',
  'tab_jump_flash_lite_preview',
];
const NOT_MOVED = [...SHARED, 'claude-opus-4-6-thinking', 'claude-sonnet-4-6'];
const MOVED = [
  ...SHARED,
  'claude-opus-5-5-high',
  'claude-opus-5-5-low',
  'claude-opus-5-5-medium',
  'claude-sonnet-5-5-high',
  'claude-sonnet-5-5-low',
  'claude-sonnet-5-5-medium',
];

/**
 * An account as selection sees it: a token that needs no refresh, a fingerprint already made (so
 * none is generated and saved), and the list Google gave it, if any.
 */
function account(email: string, availableModels?: string[]): AntigravityAccount {
  return {
    email,
    refreshToken: 'fake-refresh-token',
    accessToken: 'fake-access-token',
    expiresAt: Date.now() + HOUR,
    projectId: 'fake-project',
    fingerprint: generateFingerprint(email),
    healthScore: 100,
    lastUsed: 0,
    tokenUsage: 0,
    availableModels,
  };
}

/** Put these accounts, and only these, in the manager's memory. Nothing is written. */
function hold(...accounts: AntigravityAccount[]): void {
  const held = manager.getAccounts();
  held.splice(0, held.length, ...accounts);
}

/**
 * Every account selection offers for `model`, walked the way the executor walks it: each pick is
 * excluded from the next, until none is left. Who is in it is the point, not the order.
 */
async function offeredFor(model: string): Promise<string[]> {
  const offered: string[] = [];
  for (let step = 0; step <= manager.getAccounts().length; step += 1) {
    const picked = await manager.getBestAccount('sandbox', model, undefined, offered);
    if (!picked) {
      break;
    }
    offered.push(picked.email);
  }
  return offered.sort();
}

beforeAll(async () => {
  accountsBefore = [...manager.getAccounts()];
  // The executor's retry budget reads it.
  await loadProxyConfig();
  // The models as the two accounts' replies listed them: a provider's models are its upstream's.
  seedAntigravity();
});

afterEach(() => {
  hold();
  globalThis.fetch = realFetch;
});

afterAll(() => {
  clearSeeds();
  hold(...accountsBefore);
  if (previousAccountsFile === undefined) {
    delete process.env.ACCOUNTS_FILE;
  } else {
    process.env.ACCOUNTS_FILE = previousAccountsFile;
  }
  rmSync(tempDir, { recursive: true, force: true });
});

describe('selection offers an account only the models its list has', () => {
  test('an account without the model is skipped, and one with it is picked', async () => {
    hold(account('not-moved@test.invalid', NOT_MOVED), account('moved@test.invalid', MOVED));

    expect(await offeredFor('claude-sonnet-5-5-high')).toEqual(['moved@test.invalid']);
    expect(await offeredFor('claude-sonnet-4-6')).toEqual(['not-moved@test.invalid']);
    // A model both list is offered on both, as before.
    expect(await offeredFor('gemini-3-flash')).toEqual(['moved@test.invalid', 'not-moved@test.invalid']);
  });

  test('an account whose list is not known yet stays eligible', async () => {
    // Never fetched, or no fetch succeeded: no list on file. An empty list, which no reply gives,
    // is no list either.
    hold(
      account('never-fetched@test.invalid'),
      account('empty-list@test.invalid', []),
      account('not-moved@test.invalid', NOT_MOVED),
    );

    expect(await offeredFor('claude-sonnet-5-5-high')).toEqual([
      'empty-list@test.invalid',
      'never-fetched@test.invalid',
    ]);
  });

  test('a model the registry maps to another id is matched on the id Google lists', async () => {
    const listedAs = antigravityModelRegistry.getSpec('gemini-3.8-flash')?.upstreamModelId;
    expect(listedAs).toBeDefined();
    expect(listedAs).not.toBe('gemini-3.8-flash');

    hold(
      account('lists-it@test.invalid', [listedAs!]),
      account('lists-another-model@test.invalid', ['gemini-3-flash']),
    );

    expect(await offeredFor('gemini-3.8-flash')).toEqual(['lists-it@test.invalid']);
  });

  test('a model sent at a level is listed by its family, as Google lists Gemini 3.8 Flash', async () => {
    hold(account('not-moved@test.invalid', NOT_MOVED), account('moved@test.invalid', MOVED));

    // Every live account lists `gemini-3.8-flash-tiered`, never a level: each level, and the alias, stays served.
    for (const model of ['gemini-3.8-flash', 'gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high']) {
      expect(await offeredFor(model)).toEqual(['moved@test.invalid', 'not-moved@test.invalid']);
    }
    // A family is not a generation: an account on 4.6 lists nothing of claude-sonnet-5-5, at any level.
    expect(await offeredFor('claude-sonnet-5-5-medium')).toEqual(['moved@test.invalid']);
    expect(await offeredFor('claude-opus-5-5-low')).toEqual(['moved@test.invalid']);
  });
});

describe('a model no account lists', () => {
  test('is offered on every account', async () => {
    // Gemini 2.5 Pro on 2026-11-25: listed by the production host only, so on no account's own list
    // (that is the first host's), and served.
    hold(account('not-moved-a@test.invalid', NOT_MOVED), account('not-moved-b@test.invalid', NOT_MOVED));

    expect(await offeredFor('claude-sonnet-5-5-high')).toEqual(['not-moved-a@test.invalid', 'not-moved-b@test.invalid']);
  });

  test('is asked of Google: Nougate answers no 404 of its own for it', async () => {
    hold(account('not-moved-a@test.invalid', NOT_MOVED), account('not-moved-b@test.invalid', NOT_MOVED));
    globalThis.fetch = (async () => {
      throw new Error('no request may reach the upstream');
    }) as unknown as typeof fetch;

    // Built only once an account has been picked. Throwing stops that attempt before any request or
    // save, so the test reaches neither Google nor the accounts file.
    const picked = new AntigravityExecutor().execute({
      model: 'antigravity:claude-sonnet-5-5-high',
      modelSpec: antigravityModelRegistry.getSpec('claude-sonnet-5-5-high')!,
      sessionId: 'model-list-session',
      clientId: 'model-list-client',
      buildGoogleBody: () => {
        throw new Error('an account was picked for a model no account lists');
      },
      handleSuccess: async () => {
        throw new Error('no answer may come back');
      },
    });

    await expect(picked).rejects.toThrow('an account was picked for a model no account lists');
  });

  test("the 404 that names the model is Google's: every account asked said it has no such model", () => {
    const input = {
      model: 'antigravity:claude-sonnet-4-6',
      attemptLogs: [],
      systemicErrorCount: 0,
      lastStatus: 404,
      resetTime: '3h 10m',
    };

    const noneHasIt = summarizeExhaustion({ ...input, attemptCount: 2, unsupportedCount: 2 });
    expect(noneHasIt.status).toBe(404);
    expect(JSON.stringify(noneHasIt.body)).toContain('model_not_found');
    expect(JSON.stringify(noneHasIt.body)).toContain('antigravity:claude-sonnet-4-6');

    // No account answered at all: the quota answer, as an empty pool gets.
    expect(summarizeExhaustion({ ...input, attemptCount: 0, unsupportedCount: 0, lastStatus: 0 }).status).toBe(429);
  });

  test('is one every account has a list for, and none of the lists has', () => {
    hold(account('not-moved-a@test.invalid', NOT_MOVED), account('not-moved-b@test.invalid', NOT_MOVED));
    expect(manager.isModelListedNowhere('claude-sonnet-5-5-high')).toBe(true);

    hold(account('not-moved@test.invalid', NOT_MOVED), account('moved@test.invalid', MOVED));
    expect(manager.isModelListedNowhere('claude-sonnet-5-5-high')).toBe(false);

    // An account whose list is not known yet may have it.
    hold(account('not-moved@test.invalid', NOT_MOVED), account('never-fetched@test.invalid'));
    expect(manager.isModelListedNowhere('claude-sonnet-5-5-high')).toBe(false);

    // With no accounts there is nothing to say about the model.
    hold();
    expect(manager.isModelListedNowhere('claude-sonnet-5-5-high')).toBe(false);
  });
});

describe('the list kept for each account', () => {
  // In the shape parseQuotaResponse reads, with ids a real account listed.
  const reply = {
    availableModels: {
      'models/claude-sonnet-4-6': {
        displayMetadata: { label: 'Claude Sonnet 4.6 (Thinking)' },
        quotaInfo: { remainingFraction: 1 },
      },
      'models/gemini-3-flash': {
        displayMetadata: { label: 'Gemini 3 Flash' },
        quotaInfo: { remainingFraction: 1 },
      },
      // Listed without quota figures: the quota groups leave it out, the model list may not.
      'models/gemini-3.1-flash-lite': {
        displayMetadata: { label: 'Gemini 3.1 Flash Lite' },
      },
    },
  };
  const listed = ['claude-sonnet-4-6', 'gemini-3-flash', 'gemini-3.1-flash-lite'];

  test('is every model the reply lists, with quota figures or without', () => {
    expect(parseAvailableModelIds(reply)).toEqual(listed);

    // Read from the quota groups, the account would lack a model Google lists for it.
    const grouped = (parseQuotaResponse(reply) ?? []).flatMap((group) => group.modelIds ?? []);
    expect(grouped).not.toContain('gemini-3.1-flash-lite');
  });

  test('a reply with no model map gives no list, never an empty one', () => {
    expect(parseAvailableModelIds({})).toBeNull();
    expect(parseAvailableModelIds({ availableModels: {} })).toBeNull();
    // An array names its models by label as often as by id, so it is not read as a list.
    expect(parseAvailableModelIds({ models: [{ displayName: 'Gemini 3 Flash' }] })).toBeNull();
  });

  test('a fetch records it on the account', async () => {
    const fetched = account('fetched@test.invalid');
    const asked: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      asked.push(String(input));
      return Response.json(reply);
    }) as unknown as typeof fetch;

    await fetchQuota(fetched);

    expect(fetched.availableModels).toEqual(listed);
    // The host Antigravity's own clients ask, and the first a request goes to: on 2026-11-25 the only
    // kind that listed Gemini 4 Hydrogen, which the production host did not.
    expect(asked).toEqual(['https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels']);
  });

  test('a fetch that fails, or a reply that cannot be read, changes no list', async () => {
    const neverFetched = account('never-fetched@test.invalid');
    const known = account('known@test.invalid', NOT_MOVED);

    globalThis.fetch = (async () => new Response('unavailable', { status: 503 })) as unknown as typeof fetch;
    expect(await fetchQuota(neverFetched)).toBeNull();
    expect(neverFetched.availableModels).toBeUndefined();
    expect(manager.isModelUnlistedFor(neverFetched, 'claude-sonnet-5-5-high')).toBe(false);

    globalThis.fetch = (async () => Response.json({})) as unknown as typeof fetch;
    await fetchQuota(known);
    expect(known.availableModels).toEqual(NOT_MOVED);
  });
});
