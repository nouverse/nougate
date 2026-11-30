/**
 * The request loop's own step for an account Google has closed, run in a process of its own.
 *
 * Resting an account saves the accounts file, and a test process shares its storage module with every other test
 * file: whichever loaded it first named the file, and that may be a developer's real one. This process names a
 * scratch file before anything is loaded, so the loop runs whole. `fetch` stands in for Google: the closed account's
 * token is answered with Google's 403, any other with a 200. It prints one line, `RESULT ` and what happened.
 */

import type { AntigravityAccount } from '@/providers/antigravity/auth/types';

if (!process.env.ACCOUNTS_FILE || !process.env.NOUGATE_HOME || !process.env.CLOSED_BODY || !process.env.CONFIRM_BODY) {
  throw new Error('run by antigravity-account-closed.test.ts, which names a scratch ACCOUNTS_FILE and NOUGATE_HOME');
}

const { loadProxyConfig } = await import('@/config/manager');
const manager = await import('@/providers/antigravity/auth/manager');
const { antigravityModelRegistry } = await import('@/providers/antigravity/config/model-specs');
const { AntigravityExecutor } = await import('@/providers/antigravity/upstream/executor');
const { generateFingerprint } = await import('@/providers/antigravity/upstream/headers');
const { seedAntigravity } = await import('./upstream-models');

const CLOSED = 'closed@test.invalid';
const OPEN = 'open@test.invalid';
const ASKED = 'asked@test.invalid';
const HOUR = 3_600_000;

function account(email: string, lastUsed: number): AntigravityAccount {
  return {
    email,
    refreshToken: 'fake-refresh-token',
    accessToken: `token-of-${email}`,
    expiresAt: Date.now() + HOUR,
    projectId: 'fake-project',
    fingerprint: generateFingerprint(email),
    healthScore: 100,
    lastUsed,
    tokenUsage: 0,
  };
}

function hold(...accounts: AntigravityAccount[]): void {
  const held = manager.getAccounts();
  held.splice(0, held.length, ...accounts);
}

/** The accounts Google was asked on, in order, since the last read. */
let asked: string[] = [];
globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
  const token = new Headers(init?.headers).get('authorization') ?? '';
  const email = token.replace(/^Bearer token-of-/, '');
  asked.push(email);
  if (email === ASKED) return new Response(process.env.CONFIRM_BODY!, { status: 403 });
  return email === CLOSED ? new Response(process.env.CLOSED_BODY!, { status: 403 }) : Response.json({ ok: true });
}) as unknown as typeof fetch;

async function request(): Promise<{ status: number; body: string; asked: string[] }> {
  asked = [];
  const result = await new AntigravityExecutor().execute({
    model: 'antigravity:gemini-3-flash',
    modelSpec: antigravityModelRegistry.getSpec('gemini-3-flash')!,
    sessionId: 'closed-account-session',
    clientId: 'closed-account-client',
    buildGoogleBody: () => ({ request: { contents: [] } }),
    handleSuccess: async ({ account: answered }) => ({ response: Response.json({ answeredBy: answered.email }) }),
  });
  return { status: result.response.status, body: await result.response.text(), asked: [...asked] };
}

await loadProxyConfig();
seedAntigravity();

// The closed account is the one rotation takes first: used longest ago.
hold(account(CLOSED, 0), account(OPEN, Date.now()));
const besideAnother = await request();
const closedNow = manager.getAccounts().find((one) => one.email === CLOSED)!;
const rests = { why: closedNow.closedWhy, until: (closedNow.cooldowns?.[`sandbox|${manager.ACCOUNT_WIDE}`] ?? 0) - Date.now() };
const whileItRests = await request();

// Alone, and rested: asked once, and Google's words are the answer.
hold(account(CLOSED, 0));
await manager.resetAccount(CLOSED);
const alone = await request();
// Alone, and resting: nobody can be asked, and the answer says why all the same.
const aloneWhileItRests = await request();

// An account Google wants confirmed by its owner, alone: asked once, flagged, and the answer says what Google asked.
hold(account(ASKED, 0));
const toConfirm = await request();
const toConfirmAgain = await request();

console.log(`RESULT ${JSON.stringify({ besideAnother, rests, whileItRests, alone, aloneWhileItRests, toConfirm, toConfirmAgain })}`);
process.exit(0);
