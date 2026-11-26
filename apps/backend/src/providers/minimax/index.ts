/**
 * MiniMax Code, MiniMax's coding plan, on its international site, signed in as its own CLI (`mcode /login`) signs in.
 *
 * Adapted from 9router (`src/lib/oauth/providers/minimax-code-shared.js`, `open-sse/providers/registry/
 * minimax-code-global.js`, `open-sse/services/tokenRefresh/providers.js`, `open-sse/services/minimaxCodeUsage.js`;
 * decolua/9router, MIT, see NOTICE): the public client `mcode-public` with PKCE, a device code that may be polled by
 * its user code, refresh tokens that are spent on use (renewed one at a time by the kit), Anthropic Messages at
 * MiniMax's agent gateway with the headers its CLI sends, and the account's id from its signed account API. The
 * plan's windows are not read: they take two more signed calls, left for when an account shows they are worth it.
 * Not tried here on a real account.
 */

import { createHash } from 'node:crypto';
import { AccountProvider } from '@/core/account-provider/provider';
import { jwtClaims, pkcePair, postForm, refreshGrant } from '@/core/account-provider/oauth';
import type { AccountProviderSpec, PollAnswer } from '@/core/account-provider/types';

const CLIENT_ID = 'mcode-public';
const SCOPE = 'agent.default';
const AUDIENCE = 'agent-backend';
const ACCOUNT = 'https://account.minimax.io';
const AGENT = 'https://agent.minimax.io';
/** The secret mcode signs its account calls with, as 9router read it from mcode. */
const SIGN_SECRET = 'I*7Cf%WZ#S&%1RlZJ&C2';
const SIGN_IN_SECONDS = 600;
/** The words MiniMax Code's refusals name a spent balance with, as 9router reads them (402 and 403 alike). */
const PLAN_SPENT = /insufficient|balance|credit|quota|exhaust|limit|余额|积分|额度|不足|用完|上限/i;

const str = (o: any, k: string) => (typeof o?.[k] === 'string' && o[k].trim() ? o[k].trim() : undefined);
const positive = (o: any, k: string) => (typeof o?.[k] === 'number' && Number.isFinite(o[k]) && o[k] > 0 ? o[k] : undefined);
const md5 = (text: string) => createHash('md5').update(text).digest('hex');

/** MiniMax states a code's end as `expires_in` seconds or `expired_in` (seconds, or a ms epoch). */
function deadline(body: any): number {
  const expiresIn = positive(body, 'expires_in');
  if (expiresIn) return expiresIn;
  const expiredIn = positive(body, 'expired_in');
  if (!expiredIn) return SIGN_IN_SECONDS;
  return expiredIn < 1e12 ? expiredIn : Math.max(1, Math.ceil((expiredIn - Date.now()) / 1000));
}

/** Seconds on the standard shape; milliseconds on the one polled by its user code. */
function interval(body: any, byUserCode: boolean): number {
  const raw = positive(body, 'interval');
  if (!raw) return 5;
  return byUserCode && raw >= 60 ? Math.round(raw / 1000) : raw;
}

/** One of MiniMax Code's account calls, signed as mcode signs it. */
export function signedAccountRequest(path: string, access: string, now = Date.now()): { url: string; headers: Record<string, string> } {
  const url = new URL(path, AGENT);
  url.search = new URLSearchParams({
    device_platform: 'mcode', biz_id: '3', app_id: '3001', version_code: '22201',
    unix: String(now), timezone_offset: String(new Date().getTimezoneOffset() * -60), sys_language: 'en', lang: 'en',
    device_id: '0', os_name: process.platform, browser_name: 'mcode', user_id: '0', client: 'mcode',
  }).toString();
  const at = url.pathname + url.search;
  const ts = Math.floor(now / 1000);
  return {
    url: url.toString(),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'MiniMaxCode',
      Authorization: `Bearer ${access}`,
      yy: md5(`${encodeURIComponent(at)}_{}${md5(String(now))}ooui`),
      'x-timestamp': String(ts),
      'x-signature': md5(`${ts}${SIGN_SECRET}`),
    },
  };
}

export const minimaxSpec: AccountProviderSpec = {
  id: 'minimax-code',
  displayName: 'MiniMax Code',
  accountCopy: {
    label: 'MiniMax Code',
    hint: 'A MiniMax Code plan, by device code',
    order: 9,
    button: 'Sign In with MiniMax',
  },

  async startSignIn() {
    const { verifier, challenge } = await pkcePair();
    const { status, body } = await postForm(`${ACCOUNT}/oauth2/device/code`, {
      client_id: CLIENT_ID,
      scope: SCOPE,
      audience: AUDIENCE,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const userCode = str(body, 'user_code');
    const deviceCode = str(body, 'device_code');
    const uri = str(body, 'verification_uri_complete') ?? str(body, 'verification_uri') ?? str(body, 'verification_url');
    if (!userCode || !uri) throw new Error(`MiniMax did not start a sign-in (HTTP ${status}).`);
    // No device code: MiniMax's variant, polled with the user code itself.
    const byUserCode = !deviceCode;
    return {
      device: {
        device_code: deviceCode ?? userCode,
        user_code: userCode,
        verification_uri: uri,
        expires_in: deadline(body),
        interval: interval(body, byUserCode),
      },
      state: { verifier, byUserCode },
    };
  },

  async pollSignIn(deviceCode, state): Promise<PollAnswer> {
    const { body } = await postForm(`${ACCOUNT}/oauth2/token`, {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      ...(state.byUserCode ? { user_code: deviceCode } : { device_code: deviceCode }),
      client_id: CLIENT_ID,
      code_verifier: String(state.verifier),
    });
    // MiniMax's own envelope comes as `{ status }` on a 200; a standard OAuth error body on the same call.
    const status = str(body, 'status');
    if (status === 'pending' || status === 'slow_down') return { pending: true };
    if (status) return { failed: status === 'expired' || status === 'expired_token' ? 'The code expired. Start the sign-in again.' : `MiniMax said ${status}.` };
    const error = str(body, 'error');
    if (error === 'authorization_pending' || error === 'slow_down') return { pending: true };
    if (error) return { failed: `${error}${str(body, 'error_description') ? `: ${str(body, 'error_description')}` : ''}` };
    const accessToken = str(body, 'access_token');
    if (!accessToken) return { failed: 'MiniMax answered without a token.' };
    return { tokens: { accessToken, refreshToken: str(body, 'refresh_token'), expiresIn: positive(body, 'expires_in') ?? 3600 } };
  },

  async identify(tokens) {
    let user: any;
    try {
      const { url, headers } = signedAccountRequest('/v1/api/user/info', tokens.accessToken);
      const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (response.ok) {
        const env = await response.json();
        user = env?.data?.userInfo ?? env?.data?.user_info ?? env?.userInfo ?? env?.user_info;
      }
    } catch {
      // The token's own claims name the account when the account API does not answer.
    }
    const claims = jwtClaims(tokens.accessToken) ?? {};
    const id = str(user, 'realUserID') ?? str(user, 'real_user_id') ?? str(claims, 'sub');
    if (!id) throw new Error('MiniMax did not say which account signed in.');
    return { id, email: str(user, 'userEmail') ?? str(user, 'email') ?? str(claims, 'email'), label: str(user, 'name') ?? str(user, 'userName') };
  },

  async refresh(account) {
    return refreshGrant(`${ACCOUNT}/oauth2/token`, { refresh_token: account.refreshToken ?? '', client_id: CLIENT_ID, scope: SCOPE, audience: AUDIENCE });
  },
  // Its tokens live about an hour: renewed early.
  refreshLeadMs: 10 * 60 * 1000,

  dialect: 'anthropic',

  call(account, body, ctx) {
    return {
      url: `${AGENT}/mavis/api/v1/llm/v1/messages`,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${account.accessToken}`,
        'anthropic-version': '2023-06-01',
        'User-Agent': 'MiniMaxAgent',
        'X-Mavis-Agent-Id': 'main',
        // mcode sends a placeholder key beside the bearer token on every call.
        'x-api-key': 'sk-xxx',
        'X-Mavis-Timezone-Offset': String(new Date().getTimezoneOffset() * -60),
        'X-Mavis-Session-Id': ctx.sessionId ?? crypto.randomUUID(),
      },
      body,
    };
  },

  // A 403 that names no balance is a refusal of the account, and is left as one.
  planSpent: (status, body) => (status === 402 || status === 403) && PLAN_SPENT.test(body),

  // Windows and output limits as 9router states them (`open-sse/providers/capabilities.js`).
  models: [
    { id: 'MiniMax-M3.1-Flash-Preview', displayName: 'MiniMax M3.1 Flash Preview', contextWindow: 512_000, maxOutputTokens: 128_000 },
    { id: 'MiniMax-M3', displayName: 'MiniMax M3', contextWindow: 512_000, maxOutputTokens: 128_000 },
    { id: 'MiniMax-M2.7', displayName: 'MiniMax M2.7', contextWindow: 200_000, maxOutputTokens: 128_000 },
    { id: 'MiniMax-M2.7-highspeed', displayName: 'MiniMax M2.7 Highspeed', contextWindow: 200_000, maxOutputTokens: 128_000 },
  ],
};

export class MiniMaxProvider extends AccountProvider {
  constructor(poolFile?: string) {
    super(minimaxSpec, poolFile);
  }
}
