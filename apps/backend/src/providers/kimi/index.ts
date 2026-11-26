/**
 * Kimi Code, Moonshot's coding plan, signed in by device code as its own CLI signs in.
 *
 * Adapted from 9router (`src/lib/oauth/providers/kimi.js`, `open-sse/providers/registry/kimi.js`,
 * `open-sse/services/usage/kimi.js`, `buildKimiHeaders`; decolua/9router, MIT, see NOTICE): Kimi Code's public client
 * id, its device code and token at auth.kimi.com, the `X-Msh-*` headers with a device id kept for the account's life,
 * OpenAI Chat Completions at api.kimi.com/coding, and the plan's use from `/usages`. Not tried here on a real account.
 */

import { arch, hostname, platform } from 'node:os';
import { AccountProvider } from '@/core/account-provider/provider';
import { deviceTokenAnswer, jwtClaims, postForm, refreshGrant } from '@/core/account-provider/oauth';
import { epochMs, limitQuota } from '@/core/account-provider/quota';
import type { AccountProviderSpec, KitAccount } from '@/core/account-provider/types';
import type { IProviderQuota } from '@/core/interfaces';
import { NOUGATE_VERSION } from '@/core/version';

const CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098';
const DEVICE_URL = 'https://auth.kimi.com/api/oauth/device_authorization';
const TOKEN_URL = 'https://auth.kimi.com/api/oauth/token';
const AUTHORIZE_DEVICE_URL = 'https://www.kimi.com/code/authorize_device';
const API = 'https://api.kimi.com/coding/v1';

/** Who is asking, as Kimi's own clients say it; the device id stays the same for the account's whole sign-in. */
export function mshHeaders(deviceId: string): Record<string, string> {
  const os = platform();
  const model = os === 'darwin' ? `macOS ${arch()}` : os === 'win32' ? `Windows ${arch()}` : os === 'linux' ? `Linux ${arch()}` : `${os} ${arch()}`;
  let name = 'unknown';
  try {
    name = hostname() || 'unknown';
  } catch {
    // A machine with no name is named "unknown", as Kimi's own clients name it.
  }
  return {
    'X-Msh-Platform': 'nougate',
    'X-Msh-Version': NOUGATE_VERSION,
    'X-Msh-Device-Name': name,
    'X-Msh-Device-Model': model,
    'X-Msh-Device-Id': deviceId,
  };
}

const deviceIdOf = (account: KitAccount) => String(account.extra?.deviceId ?? account.id);

/** The plan's week and its rate window, where `/usages` states them. */
export function kimiQuotas(accountId: string, data: any): IProviderQuota[] {
  const quotas: (IProviderQuota | null)[] = [];
  const usage = data?.usage && typeof data.usage === 'object' ? data.usage : {};
  const limit = Number(usage.limit ?? usage.Limit);
  const remaining = Number(usage.remaining ?? usage.Remaining);
  const used = Number.isFinite(remaining) && Number.isFinite(limit) ? limit - remaining : Number(usage.used ?? usage.Used);
  quotas.push(limitQuota({ accountId, key: 'week', label: 'This week', used, limit, resetAt: epochMs(usage.resetTime ?? usage.ResetTime ?? usage.reset_at ?? usage.resetAt) }));

  for (const [index, item] of (Array.isArray(data?.limits) ? data.limits : []).entries()) {
    const detail = item?.detail && typeof item.detail === 'object' ? item.detail : {};
    const cap = Number(detail.limit ?? detail.Limit);
    const left = Number(detail.remaining ?? detail.Remaining);
    if (!Number.isFinite(left)) continue;
    quotas.push(limitQuota({ accountId, key: `rate-${index}`, label: 'Rate window', used: cap - left, limit: cap, resetAt: epochMs(detail.resetTime ?? detail.reset_at ?? detail.resetAt) }));
  }
  return quotas.filter((quota): quota is IProviderQuota => quota !== null);
}

export const kimiSpec: AccountProviderSpec = {
  id: 'kimi-code',
  displayName: 'Kimi Code',
  accountCopy: {
    label: 'Kimi Code',
    hint: 'A Kimi Code plan, by device code',
    order: 7,
    button: 'Sign In with Kimi',
  },

  async startSignIn() {
    const deviceId = crypto.randomUUID();
    const { status, body } = await postForm(DEVICE_URL, { client_id: CLIENT_ID }, mshHeaders(deviceId));
    if (status < 200 || status >= 300 || typeof body.device_code !== 'string') throw new Error(`Kimi did not start a sign-in (HTTP ${status}).`);
    return {
      device: {
        device_code: body.device_code,
        user_code: body.user_code,
        verification_uri: body.verification_uri ?? AUTHORIZE_DEVICE_URL,
        verification_uri_complete: body.verification_uri_complete ?? `${AUTHORIZE_DEVICE_URL}?user_code=${encodeURIComponent(body.user_code ?? '')}`,
        expires_in: Number(body.expires_in) || 600,
        interval: Number(body.interval) || 5,
      },
      state: { deviceId },
    };
  },

  async pollSignIn(deviceCode, state) {
    const deviceId = String(state.deviceId);
    const { body } = await postForm(
      TOKEN_URL,
      { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: CLIENT_ID, device_code: deviceCode },
      mshHeaders(deviceId),
    );
    const answer = deviceTokenAnswer(body);
    return 'tokens' in answer ? { ...answer, extra: { deviceId } } : answer;
  },

  async identify(tokens, extra) {
    const claims = jwtClaims(tokens.accessToken) ?? {};
    const id = claims.sub ?? claims.user_id ?? claims.uid ?? extra.deviceId;
    if (!id) throw new Error('Kimi did not say which account signed in.');
    return { id: String(id), email: typeof claims.email === 'string' ? claims.email : undefined, extra: { deviceId: extra.deviceId } };
  },

  async refresh(account) {
    return refreshGrant(TOKEN_URL, { client_id: CLIENT_ID, refresh_token: account.refreshToken ?? '' }, mshHeaders(deviceIdOf(account)));
  },
  refreshLeadMs: 5 * 60 * 1000,

  dialect: 'openai',

  call(account, body) {
    return {
      url: `${API}/chat/completions`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.accessToken}`, ...mshHeaders(deviceIdOf(account)) },
      body,
    };
  },

  // Windows and output limits as 9router states them (`open-sse/providers/capabilities.js`).
  models: [
    { id: 'kimi-for-coding', displayName: 'Kimi for Coding', contextWindow: 262_144, maxOutputTokens: 65_536 },
    { id: 'kimi-for-coding-highspeed', displayName: 'Kimi for Coding Highspeed', contextWindow: 262_144, maxOutputTokens: 65_536 },
    { id: 'k3', displayName: 'Kimi K3 (Code)', contextWindow: 1_048_576, maxOutputTokens: 131_072 },
    { id: 'k3.1-pro', displayName: 'Kimi K3.1 Pro (Code)', contextWindow: 1_048_576, maxOutputTokens: 131_072 },
    { id: 'k3.1-pro-highspeed', displayName: 'Kimi K3.1 Pro Highspeed (Code)', contextWindow: 1_048_576, maxOutputTokens: 131_072 },
  ],

  async quotas(account) {
    const response = await fetch(`${API}/usages`, {
      headers: { Authorization: `Bearer ${account.accessToken}`, Accept: 'application/json', ...mshHeaders(deviceIdOf(account)) },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`/usages: HTTP ${response.status}`);
    return kimiQuotas(account.id, await response.json());
  },
};

export class KimiProvider extends AccountProvider {
  constructor(poolFile?: string) {
    super(kimiSpec, poolFile);
  }
}
