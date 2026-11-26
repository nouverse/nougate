/**
 * Grok, through a SuperGrok or X Premium+ account, as Grok Build (xAI's terminal agent) signs in and calls.
 *
 * Adapted from 9router (`src/lib/oauth/providers/grok-cli.js`, `open-sse/providers/registry/grok-cli.js`,
 * `open-sse/services/usage/grok-cli.js`; decolua/9router, MIT, see NOTICE): Grok Build's public client id and scopes,
 * the device code at auth.x.ai, the refresh grant at the same token endpoint, the Responses API at
 * cli-chat-proxy.grok.com, and the account's billing read from the same proxy. Not tried here on a real account.
 */

import { AccountProvider } from '@/core/account-provider/provider';
import { deviceTokenAnswer, jwtClaims, postForm, refreshGrant } from '@/core/account-provider/oauth';
import { epochMs, limitQuota } from '@/core/account-provider/quota';
import type { AccountProviderSpec, KitAccount } from '@/core/account-provider/types';
import type { IProviderQuota } from '@/core/interfaces';
import {
  GROK_CLI_BASE_URL,
  GROK_PAGER_USER_AGENT,
  grokAccountHeaders,
  grokHeaders,
  shapeGrokRequest,
  turnIndex,
} from './request';

const CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
const SCOPE = 'openid profile email offline_access grok-cli:access api:access conversations:read conversations:write';
const DEVICE_URL = 'https://auth.x.ai/oauth2/device/code';
const TOKEN_URL = 'https://auth.x.ai/oauth2/token';

const str = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
/** A number, or the `{ val }` the billing answer sometimes wraps one in. */
const amount = (value: unknown): number => {
  const raw = value && typeof value === 'object' && 'val' in (value as any) ? (value as any).val : value;
  const n = Number(raw);
  return Number.isFinite(n) ? n : NaN;
};

async function getJson(url: string, headers: Record<string, string>): Promise<any> {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`${new URL(url).pathname}: HTTP ${response.status}`);
  return response.json();
}

/** The account's included monthly use, its SuperGrok week, and its on-demand credit, where the billing answer states them. */
export function grokQuotas(accountId: string, billing: any): IProviderQuota[] {
  const root = billing && typeof billing === 'object' ? billing : {};
  const config = root.config && typeof root.config === 'object' && !Array.isArray(root.config) ? root.config : root;
  const resetAt = epochMs(config.billingPeriodEnd ?? config.billing_period_end ?? config.currentPeriod?.end ?? config.resetAt ?? root.billingPeriodEnd);
  const quotas: (IProviderQuota | null)[] = [];

  const monthly = amount(config.monthlyLimit ?? config.monthly_limit ?? root.monthlyLimit);
  const included = amount(config.includedUsed ?? config.included_used ?? root.includedUsed);
  const total = amount(config.totalUsed ?? config.total_used ?? root.totalUsed);
  quotas.push(limitQuota({ accountId, key: 'monthly', label: 'Monthly included', used: Number.isFinite(included) ? included : Number.isFinite(total) ? total : 0, limit: monthly, resetAt }));

  const weekPercent = amount(config.creditUsagePercent ?? config.credit_usage_percent ?? root.creditUsagePercent);
  if (Number.isFinite(weekPercent) && weekPercent >= 0) {
    quotas.push(limitQuota({ accountId, key: 'week', label: 'SuperGrok, this week', used: Math.min(100, weekPercent), limit: 100, unit: '%', resetAt }));
  }

  const cap = amount(config.onDemandCap ?? root.onDemandCap);
  const onDemand = amount(config.onDemandUsed ?? root.onDemandUsed);
  quotas.push(limitQuota({ accountId, key: 'on-demand', label: 'On-demand credit', used: Number.isFinite(onDemand) ? Math.max(0, onDemand) : 0, limit: cap, resetAt }));

  return quotas.filter((quota): quota is IProviderQuota => quota !== null);
}

export const grokSpec: AccountProviderSpec = {
  id: 'grok',
  displayName: 'Grok',
  accountCopy: {
    label: 'Grok',
    hint: 'SuperGrok or X Premium+, by device code',
    order: 6,
    button: 'Sign In with xAI',
  },

  async startSignIn() {
    const { status, body } = await postForm(
      DEVICE_URL,
      { client_id: CLIENT_ID, scope: SCOPE, referrer: 'grok-build' },
      { 'User-Agent': GROK_PAGER_USER_AGENT },
    );
    if (status < 200 || status >= 300 || !str(body.device_code) || !str(body.verification_uri)) {
      throw new Error(`xAI did not start a sign-in (HTTP ${status}).`);
    }
    return {
      device: {
        device_code: body.device_code,
        user_code: str(body.user_code),
        verification_uri: body.verification_uri,
        verification_uri_complete: str(body.verification_uri_complete),
        expires_in: Number(body.expires_in) || 600,
        interval: Number(body.interval) || 5,
      },
    };
  },

  async pollSignIn(deviceCode) {
    const { body } = await postForm(
      TOKEN_URL,
      { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode, client_id: CLIENT_ID },
      { 'User-Agent': GROK_PAGER_USER_AGENT },
    );
    return deviceTokenAnswer(body);
  },

  async identify(tokens) {
    const claims = jwtClaims(tokens.idToken) ?? jwtClaims(tokens.accessToken) ?? {};
    let user: any = null;
    try {
      user = await getJson(`${GROK_CLI_BASE_URL}/user`, grokAccountHeaders(tokens.accessToken));
    } catch {
      // The profile is a nicety: the token's own claims name the account.
    }
    const email = str(claims.email) ?? str(user?.email);
    const userId = str(user?.userId) ?? str(user?.principalId) ?? str(claims.sub);
    const id = userId ?? email;
    if (!id) throw new Error('xAI did not say which account signed in.');
    return {
      id,
      email,
      label: [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() || undefined,
      // A stable agent id per account, as Grok Build keeps one per machine.
      extra: { email, userId, agentId: crypto.randomUUID(), subscriptionTier: str(user?.subscriptionTier) },
    };
  },

  async refresh(account: KitAccount) {
    return refreshGrant(TOKEN_URL, { client_id: CLIENT_ID, refresh_token: account.refreshToken ?? '' });
  },
  refreshLeadMs: 5 * 60 * 1000,

  dialect: 'openai-responses',

  call(account, body, ctx) {
    const extra = account.extra ?? {};
    const shaped = shapeGrokRequest(body, ctx.modelId, body?.reasoning_effort);
    return {
      url: `${GROK_CLI_BASE_URL}/responses`,
      headers: grokHeaders({
        accessToken: account.accessToken,
        sessionId: ctx.sessionId ?? account.id,
        turn: turnIndex(shaped.input),
        model: ctx.modelId,
        agentId: String(extra.agentId ?? account.id),
        email: str(extra.email) ?? account.email,
        userId: str(extra.userId),
      }),
      body: shaped,
    };
  },

  // Windows and output limits as 9router states them (`open-sse/providers/capabilities.js`, from docs.x.ai).
  models: [
    { id: 'grok-build', displayName: 'Grok Build', contextWindow: 500_000, maxOutputTokens: 64_000 },
    { id: 'grok-4.7', displayName: 'Grok 4.7', contextWindow: 500_000, maxOutputTokens: 500_000 },
    { id: 'grok-4.5', displayName: 'Grok 4.5', contextWindow: 500_000, maxOutputTokens: 64_000 },
  ],

  async quotas(account) {
    const extra = account.extra ?? {};
    const billing = await getJson(`${GROK_CLI_BASE_URL}/billing?format=credits`, grokAccountHeaders(account.accessToken, { email: str(extra.email), userId: str(extra.userId) }));
    return grokQuotas(account.id, billing);
  },
};

export class GrokProvider extends AccountProvider {
  constructor(poolFile?: string) {
    super(grokSpec, poolFile);
  }
}
