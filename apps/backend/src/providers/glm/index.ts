/**
 * Z.ai's GLM Coding Plan, signed in as Z.ai's own coding CLI (ZCode) signs in.
 *
 * Adapted from 9router (`src/lib/oauth/providers/glm.js`, `open-sse/providers/registry/glm.js`,
 * `open-sse/services/usage/glm.js`; decolua/9router, MIT, see NOTICE). The sign-in is ZCode's polling flow: a poll
 * token of Nougate's own starts it and reads it back, the person signs in at the page it names, and the Z.ai token it
 * hands back is exchanged for a business token, which finds or makes the plan's API key ("zcode-api-key"). That key is
 * the account's credential: it has no refresh, and a new sign-in replaces it, as for ZCode itself. Calls are OpenAI
 * Chat Completions at the plan's own endpoint, and the plan's windows are read from Z.ai's monitor. Not tried here on a
 * real account.
 */

import { AccountProvider } from '@/core/account-provider/provider';
import { secondsUntil } from '@/core/account-provider/oauth';
import { epochMs, limitQuota } from '@/core/account-provider/quota';
import type { AccountProviderSpec, PollAnswer } from '@/core/account-provider/types';
import type { IProviderQuota } from '@/core/interfaces';

const INIT_URL = 'https://zcode.z.ai/api/v1/oauth/cli/init';
const POLL_URL = 'https://zcode.z.ai/api/v1/oauth/cli/poll';
const BUSINESS_LOGIN_URL = 'https://api.z.ai/api/auth/z/login';
const API_BASE = 'https://api.z.ai';
const PLAN_KEY_NAME = 'zcode-api-key';

/** Z.ai's business answers are `{ code, msg, data }`; code 0 or 200, or none, is success. */
const succeeded = (code: unknown) => code === undefined || code === null || ['0', '200'].includes(String(code));

async function business(url: string, init: RequestInit, what: string): Promise<any> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const text = await response.text();
  if (!response.ok) throw new Error(`Z.ai ${what}: HTTP ${response.status}`);
  let payload: any;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`Z.ai ${what}: not JSON`);
  }
  if (!succeeded(payload?.code) || payload?.success === false) throw new Error(`Z.ai ${what}: ${payload?.msg ?? `code ${payload?.code}`}`);
  return payload?.data ?? payload ?? null;
}

/** The personal organisation and project to keep the plan's key under: the ones named "default", else the first. */
export function pickOrgAndProject(customerInfo: any): { organizationId: string; projectId: string } | null {
  const isDefault = (name: unknown) => {
    const n = String(name ?? '').trim().toLowerCase();
    return n.includes('默认机构') || n.includes('默认项目') || n === 'default';
  };
  const personal = (Array.isArray(customerInfo?.organizations) ? customerInfo.organizations : [])
    .map((organization: any) => ({
      organization,
      // Project type "2" is a team's, not the person's.
      projects: (organization?.projects ?? []).filter((project: any) => String(project?.projectType ?? '').trim() !== '2'),
    }))
    .filter(({ organization, projects }: any) => organization?.organizationId && projects.length > 0);
  if (personal.length === 0) return null;
  const org = personal.find(({ organization }: any) => isDefault(organization.organizationName)) ?? personal[0];
  const project = org.projects.find((one: any) => isDefault(one?.projectName)) ?? org.projects[0];
  return project?.projectId ? { organizationId: org.organization.organizationId, projectId: project.projectId } : null;
}

/** The plan's API key, `<key>.<secret>`, found or made under the account's own project. */
async function planKey(zaiToken: string): Promise<string> {
  const login = await business(BUSINESS_LOGIN_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: zaiToken }) }, 'business login');
  const businessToken = String(login?.access_token ?? login?.accessToken ?? '').trim();
  if (!businessToken) throw new Error('Z.ai business login answered without a token.');
  const headers = { Authorization: `Bearer ${businessToken}`, 'Content-Type': 'application/json' };

  const where = pickOrgAndProject(await business(`${API_BASE}/api/biz/customer/getCustomerInfo`, { headers }, 'customer info'));
  if (!where) throw new Error('Z.ai has no personal project to keep the coding plan key under.');
  const keysUrl = `${API_BASE}/api/biz/v1/organization/${where.organizationId}/projects/${where.projectId}/api_keys`;
  const keys = (await business(keysUrl, { headers }, 'api keys')) ?? [];
  let entry = Array.isArray(keys) ? keys.find((key: any) => key?.name === PLAN_KEY_NAME) : null;
  if (!entry) entry = await business(keysUrl, { method: 'POST', headers, body: JSON.stringify({ name: PLAN_KEY_NAME }) }, 'api key create');
  const apiKey = String(entry?.apiKey ?? '').trim();
  if (!apiKey) throw new Error('Z.ai answered without the plan key.');
  const secret = await business(`${keysUrl}/copy/${encodeURIComponent(apiKey)}`, { headers }, 'api key copy');
  const secretKey = String(secret?.secretKey ?? '').trim();
  if (!secretKey) throw new Error('Z.ai answered without the plan key\'s secret.');
  return `${apiKey}.${secretKey}`;
}

/** The plan's windows from the monitor: a percentage used each, with when it resets. */
export function glmQuotas(accountId: string, payload: any): IProviderQuota[] {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : {};
  const quotas: (IProviderQuota | null)[] = [];
  for (const [index, limit] of (Array.isArray(data.limits) ? data.limits : []).entries()) {
    if (limit?.type !== 'TOKENS_LIMIT' && limit?.type !== 'CREDIT_LIMIT') continue;
    const label = limit.unit === 3 ? `Every ${limit.number} hours` : limit.unit === 6 ? 'This week' : limit.type === 'TOKENS_LIMIT' ? 'Tokens' : 'Limit';
    quotas.push(limitQuota({ accountId, key: `window-${index}`, label, used: Number(limit.percentage) || 0, limit: 100, unit: '%', resetAt: epochMs(limit.nextResetTime) }));
  }
  return quotas.filter((quota): quota is IProviderQuota => quota !== null);
}

export const glmSpec: AccountProviderSpec = {
  id: 'glm',
  displayName: 'GLM Coding Plan',
  accountCopy: {
    label: 'GLM Coding Plan',
    hint: 'A Z.ai GLM Coding Plan, signed in on Z.ai',
    order: 8,
    button: 'Sign In with Z.ai',
  },

  async startSignIn() {
    const pollToken = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const data = await business(
      INIT_URL,
      { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pollToken}` }, body: JSON.stringify({ provider: 'zai' }) },
      'sign-in start',
    );
    if (!data?.flow_id || !data?.authorize_url) throw new Error('Z.ai did not start a sign-in.');
    return {
      device: {
        device_code: String(data.flow_id),
        verification_uri: String(data.authorize_url),
        verification_uri_complete: String(data.authorize_url),
        expires_in: secondsUntil(data.expires_at) ?? 300,
        interval: Number(data.poll_interval_sec) || 3,
      },
      state: { pollToken },
    };
  },

  async pollSignIn(deviceCode, state): Promise<PollAnswer> {
    const response = await fetch(`${POLL_URL}/${encodeURIComponent(deviceCode)}`, {
      headers: { Authorization: `Bearer ${String(state.pollToken)}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) return { failed: `Z.ai's sign-in answered HTTP ${response.status}.` };
    const payload: any = await response.json().catch(() => null);
    if (!succeeded(payload?.code)) return { failed: String(payload?.msg ?? 'Z.ai refused the sign-in.') };
    const data = payload?.data ?? {};
    if (data.status === 'failed') return { failed: 'The sign-in on Z.ai was refused or cancelled.' };
    if (data.status !== 'ready') return { pending: true };
    const provider = data.zai ?? data[data.providerId] ?? {};
    const zaiToken = provider.access_token ?? provider.accessToken ?? data.accessToken ?? data.access_token;
    if (!zaiToken) return { failed: 'Z.ai answered without a token.' };
    return { tokens: { accessToken: await planKey(String(zaiToken)) }, extra: { user: data.user ?? {} } };
  },

  async identify(tokens, extra) {
    const user = (extra.user ?? {}) as Record<string, any>;
    const digest = new Bun.CryptoHasher('sha256').update(tokens.accessToken).digest('hex').slice(0, 16);
    return {
      id: String(user.user_id ?? user.email ?? `glm-${digest}`),
      email: typeof user.email === 'string' ? user.email : undefined,
      label: typeof user.name === 'string' ? user.name : undefined,
    };
  },

  dialect: 'openai',

  call(account, body) {
    return {
      url: `${API_BASE}/api/coding/paas/v4/chat/completions`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.accessToken}` },
      body,
    };
  },

  // Windows and output limits as 9router states them (`open-sse/providers/capabilities.js`).
  models: [
    { id: 'glm-5.3', displayName: 'GLM 5.3', contextWindow: 1_000_000, maxOutputTokens: 128_000 },
    { id: 'glm-5.3-flash', displayName: 'GLM 5.3 Flash', contextWindow: 1_000_000, maxOutputTokens: 131_072 },
    { id: 'glm-5.2', displayName: 'GLM 5.2', contextWindow: 1_000_000, maxOutputTokens: 131_072 },
    { id: 'glm-5.1', displayName: 'GLM 5.1', contextWindow: 200_000, maxOutputTokens: 128_000 },
    { id: 'glm-5-turbo', displayName: 'GLM 5 Turbo', contextWindow: 200_000, maxOutputTokens: 128_000 },
    { id: 'glm-5', displayName: 'GLM 5', contextWindow: 200_000, maxOutputTokens: 128_000 },
    { id: 'glm-4.7', displayName: 'GLM 4.7', contextWindow: 200_000, maxOutputTokens: 128_000 },
    { id: 'glm-4.6v', displayName: 'GLM 4.6V', contextWindow: 128_000, maxOutputTokens: 32_768 },
  ],

  async quotas(account) {
    const response = await fetch(`${API_BASE}/api/monitor/usage/quota/limit`, {
      headers: { Authorization: `Bearer ${account.accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`quota/limit: HTTP ${response.status}`);
    return glmQuotas(account.id, await response.json());
  },
};

export class GlmProvider extends AccountProvider {
  constructor(poolFile?: string) {
    super(glmSpec, poolFile);
  }
}
