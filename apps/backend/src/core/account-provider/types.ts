/**
 * What an account provider declares, and what the kit does with it (`core/account-provider`).
 *
 * Every account-backed provider did the same five things its own way: sign an account in, keep its token fresh, pick an
 * account and score it, call the upstream in its dialect, and read what of the plan is left. Antigravity, Claude Code,
 * Codex, Copilot and Kiro each carry their own copy, three hundred lines and more apiece. A provider written on the kit
 * says only what is its own: how its sign-in goes, how its token is renewed, where its call goes and with which headers,
 * its models, and how its use is read. The pool, the scoring, the cooldowns, the refresh, the retries and the dialect
 * translation are the kit's.
 */

import type { AccountCopy, IProviderQuota } from '@/core/interfaces';
import type { UpstreamDialect } from '@/core/mappers/dialect';

/** A credential as an upstream hands it out. */
export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Seconds the access token lives, as the upstream said; absent when it lives until the next sign-in. */
  expiresIn?: number;
  idToken?: string;
}

/** One signed-in account, as the kit keeps it in `data/providers/<id>/accounts.json`. */
export interface KitAccount {
  id: string;
  providerId: string;
  email?: string;
  label?: string;
  accessToken: string;
  refreshToken?: string;
  /** Epoch milliseconds the access token ends at; absent when it does not end on a clock. */
  expiresAt?: number;
  /** When this sign-in was kept, for how much of a token that cannot be renewed is left. */
  signedInAt?: number;
  /** What the provider keeps of its own: a device id, a user id, a plan's name. */
  extra?: Record<string, unknown>;
  healthScore: number;
  lastUsed: number;
  status: 'active' | 'cooldown' | 'invalid';
  invalidatedAt?: number;
  cooldowns?: Record<string, number>;
  consecutiveFailures?: number;
  tokenUsage?: number;
}

/** What the dashboard shows a person signing in: RFC 8628's fields, as the device-code dialog reads them. */
export interface DeviceCode {
  device_code: string;
  user_code?: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval: number;
}

/** One poll of a sign-in in progress. */
export type PollAnswer =
  | { pending: true }
  | { tokens: TokenSet; extra?: Record<string, unknown> }
  | { failed: string };

/** Who signed in: the account's stable id, and what the dashboard names it by. */
export interface Identity {
  id: string;
  email?: string;
  label?: string;
  extra?: Record<string, unknown>;
}

/** One call to the upstream, its body already in the provider's dialect. */
export interface UpstreamCall {
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** A model a provider offers, as its maker names it. */
export interface KitModel {
  id: string;
  displayName?: string;
  /** The id the upstream knows it by, where the public one differs. */
  upstreamModelId?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  isThinking?: boolean;
}

export interface CallContext {
  sessionId?: string;
  stream: boolean;
  modelId: string;
}

/** An account provider, in its own few lines. */
export interface AccountProviderSpec {
  id: string;
  displayName: string;
  accountCopy: AccountCopy;
  /** Begins a sign-in: what the person sees, and what the poll needs that the dashboard does not carry back. */
  startSignIn(): Promise<{ device: DeviceCode; state?: Record<string, unknown> }>;
  pollSignIn(deviceCode: string, state: Record<string, unknown>): Promise<PollAnswer>;
  identify(tokens: TokenSet, extra: Record<string, unknown>): Promise<Identity>;
  /** A new access token from the refresh token. Absent where the credential lives until the next sign-in. */
  refresh?(account: KitAccount): Promise<TokenSet>;
  /** How long before its end a token is renewed. */
  refreshLeadMs?: number;
  dialect: UpstreamDialect;
  /** Where the call goes and with what, the body already translated; a provider may adjust the body here. */
  call?(account: KitAccount, body: any, ctx: CallContext): UpstreamCall;
  /**
   * The call carried by the provider itself, where it is not one HTTP request (Cursor's two-way stream): answered as
   * the dialect's own HTTP answer would be, its status included, so the kit reads a refusal the same way. A spec has
   * this or `call`.
   */
  transport?(account: KitAccount, body: any, ctx: CallContext & { signal: AbortSignal; timeoutMs: number }): Promise<Response>;
  /**
   * A refusal the service words as its plan spent, under a status other than 429 or 402 (MiniMax sends some as 403):
   * the account rests and the next is asked, as at a 429.
   */
  planSpent?(status: number, body: string): boolean;
  models: KitModel[];
  /** What of the account's plan is left, where the upstream says. */
  quotas?(account: KitAccount): Promise<IProviderQuota[]>;
}

/** A refresh the upstream refused for good: the sign-in is gone, and only a new one brings the account back. */
export class SignInGoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignInGoneError';
  }
}
