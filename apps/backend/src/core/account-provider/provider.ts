/**
 * An `IProvider` made from an `AccountProviderSpec`: everything an account provider does that is not its own.
 *
 * Sign-in is a device code: `addAccount({})` starts it and the dashboard shows the code, `completeDeviceFlow` polls it
 * through the provider-agnostic device-status route. A token is renewed before its end, one renewal at a time per
 * account, and once more when the upstream answers 401. A request goes to the best account, and on a refusal the next
 * account is asked, the failure charged as §5 of docs/ARCHITECTURE.md says. The call's body is translated into the
 * provider's dialect and the answer back into the client's (`core/mappers/dialect.ts`).
 */

import { getProxyConfig } from '@/config/manager';
import type {
  AccountRequestOptions,
  DeviceFlowPollResult,
  IAccount,
  IModelRegistry,
  IModelSpec,
  IProvider,
  IProviderQuota,
  ProviderExecuteParams,
} from '@/core/interfaces';
import { normalizeJitterConfig, type JitterConfig } from '@/core/jitter';
import { answerForClient, bodyForUpstream } from '@/core/mappers/dialect';
import { peekSseTransientError, streamFailureAnswer } from '@/core/mappers/responses-stream';
import {
  classifyUpstreamError,
  ModelUnavailableError,
  NoAccountError,
  ProviderResponseError,
  ProviderUnavailableError,
} from '@/core/upstream-errors';
import { jwtClaims } from './oauth';
import { ACCOUNT_WIDE, AccountPool } from './pool';
import { resetIn } from './quota';
import { SignInGoneError, type AccountProviderSpec, type KitAccount, type KitModel, type TokenSet } from './types';

/** The request ceiling a model gets when its maker states none: the custom providers' default. */
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_TIMEOUT_MS = 120_000;
/** How long a renewal that failed for a moment waits before it is tried again: Codex's (`REFRESH_RETRY_COOLDOWN_MS`). */
const RENEWAL_RETRY_MS = 30_000;
/** A sign-in started and never finished is forgotten after this. */
const SIGN_IN_TTL_MS = 30 * 60 * 1000;

const STREAM_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache',
  Connection: 'keep-alive',
  'Access-Control-Allow-Origin': '*',
};

function toSpec(model: KitModel): IModelSpec {
  return {
    modelId: model.id,
    displayName: model.displayName ?? model.id,
    pool: 'cli',
    isThinking: model.isThinking ?? false,
    maxOutputTokens: model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
    upstreamModelId: model.upstreamModelId ?? model.id,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

/** The end a JWT states (`exp`), in epoch milliseconds; undefined when the token is not one or states none. */
function jwtEnd(token: string): number | undefined {
  const exp = Number(jwtClaims(token)?.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : undefined;
}

/** Seconds a `Retry-After` header names, as milliseconds; undefined when it names none. */
function retryAfterMs(response: Response): number | undefined {
  const raw = response.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

export class AccountProvider implements IProvider {
  readonly accountFlow = 'device-code' as const;
  readonly pool: AccountPool;
  private readonly specs = new Map<string, IModelSpec>();
  private readonly signIns = new Map<string, { state: Record<string, unknown>; until: number }>();
  private readonly renewals = new Map<string, Promise<KitAccount>>();
  /** Until when a renewal that failed for a moment is not tried again, by account. */
  private readonly renewalPaused = new Map<string, number>();

  constructor(private readonly spec: AccountProviderSpec, poolFile?: string) {
    if (!spec.call === !spec.transport) throw new Error(`Provider "${spec.id}": its spec says where a call goes (call) or carries it (transport), one of the two.`);
    this.pool = new AccountPool(spec.id, poolFile);
    for (const model of spec.models) this.specs.set(model.id, toSpec(model));
  }

  get id(): string {
    return this.spec.id;
  }

  get displayName(): string {
    return this.spec.displayName;
  }

  get accountCopy() {
    return this.spec.accountCopy;
  }

  async init(): Promise<void> {
    await this.pool.load();
  }

  getJitterConfig(): JitterConfig {
    return normalizeJitterConfig(null);
  }

  async getBestAccount(options: AccountRequestOptions): Promise<IAccount | null> {
    const account = this.pool.best({ excludeIds: options.excludeIds, modelId: options.modelId });
    return account ? this.toAccount(account) : null;
  }

  async updateAccountUsage(accountId: string, success: boolean, meta: { statusCode?: number }): Promise<void> {
    if (success) this.pool.succeeded(accountId);
    else if (meta.statusCode === 401) this.pool.rejected(accountId);
    else if (meta.statusCode === 429) this.pool.cool(accountId, ACCOUNT_WIDE);
    else if (!meta.statusCode || meta.statusCode >= 500) this.pool.faulted(accountId);
  }

  getAccounts(): IAccount[] {
    return this.pool.list().map((account) => this.toAccount(account));
  }

  getModelRegistry(): IModelRegistry {
    return {
      getSpec: (modelId) => this.specs.get(modelId) ?? this.unlisted(modelId),
      listModelIds: () => [...this.specs.keys()],
    };
  }

  /** A model the provider does not list, asked for by name: sent with a default spec where validation is bypassed, as a custom provider's is. */
  private unlisted(modelId: string): IModelSpec | null {
    try {
      return getProxyConfig().bypassModelValidation ? toSpec({ id: modelId }) : null;
    } catch {
      // Config not loaded (scripts, tests): only the listed models.
      return null;
    }
  }

  getSupportedModels(): string[] {
    return [...this.specs.keys()];
  }

  async execute(params: ProviderExecuteParams): Promise<Response> {
    const { protocol, body, modelSpec, ctx } = params;
    const upstreamModelId = modelSpec.upstreamModelId || modelSpec.modelId;
    const publicModelId = `${this.id}:${modelSpec.modelId}`;
    const isStreaming = body?.stream === true;
    const translated = bodyForUpstream(protocol, this.spec.dialect, body, upstreamModelId, modelSpec.maxOutputTokens, this.id);

    let maxAttempts = 3;
    try {
      maxAttempts = Math.max(getProxyConfig().retry?.maxAttempts ?? 3, 3);
    } catch {
      // Config not loaded (a test): three tries.
    }
    const tried: string[] = [];
    let refusal: ModelUnavailableError | undefined;
    let attempts = 0;

    while (attempts < maxAttempts) {
      attempts++;
      let account = this.pool.best({ excludeIds: tried, modelId: modelSpec.modelId });
      if (!account) break;
      tried.push(account.id);

      try {
        account = await this.fresh(account);
      } catch (error) {
        if (error instanceof SignInGoneError) this.pool.rejected(account.id);
        else this.pool.faulted(account.id);
        continue;
      }

      const used = account.accessToken;
      let response = await this.send(account, translated, { sessionId: ctx.sessionId, stream: isStreaming, modelId: upstreamModelId }, modelSpec);
      if (response === null) {
        this.pool.faulted(account.id);
        continue;
      }

      // A token the upstream no longer takes, though its clock said it was good: renewed once, and asked again. When
      // another request renewed it meanwhile, the token it got is used, and not renewed once more.
      if (response.status === 401 && this.spec.refresh && account.refreshToken) {
        try {
          if (account.accessToken === used) account = await this.renew(account);
          response = await this.send(account, translated, { sessionId: ctx.sessionId, stream: isStreaming, modelId: upstreamModelId }, modelSpec);
        } catch (error) {
          if (!(error instanceof SignInGoneError)) console.warn(`[${this.id}] renewal after a 401 failed:`, String(error).slice(0, 200));
        }
      }
      if (response === null) {
        this.pool.faulted(account.id);
        continue;
      }

      // The Responses API says a failure inside a stream that began 200 (Grok's `response.failed`): read before the
      // account is credited, as Codex reads it, and answered as its HTTP twin would be.
      if (response.ok && this.spec.dialect === 'openai-responses') response = await this.readStreamFailure(response);

      if (response.ok) {
        this.pool.succeeded(account.id);
        return answerForClient(protocol, this.spec.dialect, response, publicModelId, isStreaming, { ...STREAM_HEADERS, 'X-Nougate-Account-Attempts': String(attempts) }, this.displayName);
      }

      const text = await response.text().catch(() => '');
      const classified = classifyUpstreamError({ status: response.status, body: text });

      if (response.status === 401) {
        console.warn(`[${this.id}] account ${account.id} refused (401): signed out until it signs in again or a probe works`);
        this.pool.rejected(account.id);
        continue;
      }
      // A limit, or a plan's credit spent (402): this account rests, the next one is asked.
      // The plans behind these providers are the account's, not one model's: the whole account rests.
      if (response.status === 429 || response.status === 402 || this.spec.planSpent?.(response.status, text)) {
        this.pool.cool(account.id, ACCOUNT_WIDE, retryAfterMs(response));
        continue;
      }
      // A 403 that names no spent plan refuses this account (not entitled, blocked): it pays as a fatal error, and the
      // next account is asked, as the custom providers, Copilot, Kiro and 9router treat one.
      if (response.status === 403) {
        console.warn(`[${this.id}] account ${account.id} refused (403)`);
        this.pool.faulted(account.id, 'fatalError');
        continue;
      }
      if (classified.kind === 'model_unsupported') {
        refusal = new ModelUnavailableError(`${this.displayName} does not offer "${modelSpec.modelId}" on this account.`);
        continue;
      }
      if (response.status >= 500) {
        this.pool.faulted(account.id);
        continue;
      }
      // Any other 4xx is the request's: every account would refuse the same body, so none pays, and the client reads
      // the upstream's own answer.
      return new Response(text, {
        status: response.status,
        headers: { 'Content-Type': response.headers.get('content-type') ?? 'application/json' },
      });
    }

    if (refusal) throw refusal;
    if (this.pool.list().length === 0) {
      throw new NoAccountError(`No ${this.displayName} account is signed in. Add one on the provider's page.`);
    }
    const wait = this.pool.soonestBack(modelSpec.modelId);
    throw new ProviderUnavailableError(
      `Every ${this.displayName} account is resting or refused the request.`,
      429,
      wait ? Math.ceil(wait / 1000) : undefined,
    );
  }

  /** One call, with its own deadline; null when it never got an answer. */
  private async send(account: KitAccount, body: any, ctx: { sessionId?: string; stream: boolean; modelId: string }, modelSpec: IModelSpec): Promise<Response | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), modelSpec.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      if (this.spec.transport) {
        return await this.spec.transport(account, structuredClone(body), { ...ctx, signal: controller.signal, timeoutMs: modelSpec.timeoutMs ?? DEFAULT_TIMEOUT_MS });
      }
      const call = this.spec.call!(account, structuredClone(body), ctx);
      return await fetch(call.url, {
        method: 'POST',
        headers: call.headers,
        body: JSON.stringify(call.body),
        signal: controller.signal,
      });
    } catch (error) {
      if (error instanceof ProviderResponseError) throw error;
      console.warn(`[${this.id}] call on ${account.id} failed:`, String(error).slice(0, 200));
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The account, its token renewed first when it ends within the provider's lead. A renewal that fails for a moment
   * (a 5xx, a timeout) leaves the token in use while it is still good, and is not tried again for a while, as 9router
   * and Codex keep theirs; only a token past its end, or a sign-in gone, fails the account.
   */
  private async fresh(account: KitAccount): Promise<KitAccount> {
    if (!this.spec.refresh || !account.refreshToken || !account.expiresAt) return account;
    const lead = this.spec.refreshLeadMs ?? 5 * 60 * 1000;
    const now = Date.now();
    if (account.expiresAt - now > lead) return account;
    const stillGood = account.expiresAt > now;
    if (stillGood && (this.renewalPaused.get(account.id) ?? 0) > now) return account;
    try {
      const renewed = await this.renew(account);
      this.renewalPaused.delete(account.id);
      return renewed;
    } catch (error) {
      if (error instanceof SignInGoneError || account.expiresAt <= Date.now()) throw error;
      console.warn(`[${this.id}] renewal of ${account.id} failed for now; its token is used until it ends:`, String(error).slice(0, 200));
      this.renewalPaused.set(account.id, Date.now() + RENEWAL_RETRY_MS);
      return account;
    }
  }

  /** A Responses stream that failed before it said anything, as the non-2xx answer it stands for; else the stream. */
  private async readStreamFailure(response: Response): Promise<Response> {
    const peek = await peekSseTransientError(response);
    if (peek.failure || peek.matched) {
      const code = peek.failure?.code;
      const status = peek.failure ? streamFailureAnswer(code).status : 503;
      const message = peek.failure?.message ?? peek.message ?? 'the upstream is overloaded';
      return new Response(JSON.stringify({ error: { message, ...(code ? { code } : {}) } }), { status, headers: { 'Content-Type': 'application/json' } });
    }
    return peek.replacementBody ? new Response(peek.replacementBody, { status: response.status, headers: response.headers }) : response;
  }

  /**
   * A new token for the account, one renewal at a time: a refresh token some upstreams take once only (MiniMax's), and
   * two requests renewing at once spent it twice and lost the sign-in.
   */
  renew(account: KitAccount): Promise<KitAccount> {
    const running = this.renewals.get(account.id);
    if (running) return running;
    const renewal = (async () => {
      try {
        const tokens = await this.spec.refresh!(account);
        const stored = this.pool.get(account.id) ?? account;
        stored.accessToken = tokens.accessToken;
        stored.refreshToken = tokens.refreshToken ?? stored.refreshToken;
        stored.expiresAt = tokens.expiresIn ? Date.now() + tokens.expiresIn * 1000 : undefined;
        this.pool.save({ immediate: true });
        return stored;
      } catch (error) {
        if (error instanceof SignInGoneError) {
          console.warn(`[${this.id}] ${account.id}'s sign-in is gone: ${error.message}`);
          this.pool.rejected(account.id);
        }
        throw error;
      } finally {
        this.renewals.delete(account.id);
      }
    })();
    this.renewals.set(account.id, renewal);
    return renewal;
  }

  async getQuotas(): Promise<IProviderQuota[]> {
    const reported = await Promise.all(
      this.pool.list()
        .filter((account) => account.status !== 'invalid')
        .map(async (account) => {
          const ending = this.signInEnding(account);
          if (!this.spec.quotas) return ending;
          try {
            return [...ending, ...(await this.spec.quotas(await this.fresh(account)))];
          } catch (error) {
            console.warn(`[${this.id}] use of ${account.id} not read:`, String(error).slice(0, 200));
            return ending;
          }
        }),
    );
    return reported.flat();
  }

  /**
   * A token that ends and cannot be renewed (no refresh, as Cursor's CLI keeps its sign-in) is said on the account
   * before it ends: how much of it is left, and when it ends, so the person signs in again before requests fail.
   */
  private signInEnding(account: KitAccount): IProviderQuota[] {
    if (!account.expiresAt || (this.spec.refresh && account.refreshToken)) return [];
    const now = Date.now();
    const lifetime = account.expiresAt - (account.signedInAt ?? now);
    const left = Math.max(0, account.expiresAt - now);
    return [{
      id: `${account.id}:sign-in`,
      label: left > 0 ? `Sign-in ends in ${resetIn(account.expiresAt, now)}` : 'Sign-in ended: sign in again',
      remainingFraction: lifetime > 0 ? Math.min(1, left / lifetime) : 0,
    }];
  }

  getStrategy(): string {
    return this.pool.getStrategy();
  }

  async setStrategy(strategy: string): Promise<void> {
    this.pool.setStrategy(strategy);
  }

  async resetAllAccounts(): Promise<void> {
    this.pool.resetAll();
  }

  async removeAccount(accountId: string): Promise<void> {
    this.pool.remove(accountId);
  }

  async resetAccount(accountId: string): Promise<void> {
    this.pool.reset(accountId);
  }

  async markAccountCooldown(accountId: string, _pool: string, duration?: string): Promise<void> {
    const seconds = duration ? Number.parseInt(duration, 10) : NaN;
    this.pool.cool(accountId, ACCOUNT_WIDE, Number.isFinite(seconds) ? seconds * 1000 : undefined);
  }

  getCooldowns(): Record<string, number> {
    return this.pool.cooldowns();
  }

  async handleAccountAction(accountId: string, action: string, payload?: any): Promise<any> {
    if (action === 'reset') return this.resetAccount(accountId);
    if (action === 'cooldown') return this.markAccountCooldown(accountId, 'cli', payload?.duration ?? '3600s');
    throw new Error(`Action "${action}" is not one ${this.displayName} takes.`);
  }

  /**
   * `{}` starts a sign-in by device code; the dashboard shows the code and polls `completeDeviceFlow`. `{ token }` is the
   * credential pasted on the same screen, kept as the account's access token with no refresh: it lasts as long as the
   * service lets it, and a sign-in replaces it.
   */
  async addAccount(body: any): Promise<any> {
    if (typeof body?.token === 'string' && body.token.trim()) {
      return this.toAccount(await this.store({ accessToken: body.token.trim() }, {}, {}));
    }
    if (body && Object.keys(body).length > 0) {
      throw new Error(`${this.displayName} signs in by device code, or takes a pasted token as { token }.`);
    }
    this.forgetOldSignIns();
    const { device, state } = await this.spec.startSignIn();
    this.signIns.set(device.device_code, {
      state: state ?? {},
      until: Date.now() + Math.min(device.expires_in * 1000, SIGN_IN_TTL_MS),
    });
    return { step: 'device_flow', ...device };
  }

  async completeDeviceFlow(deviceCode: string): Promise<DeviceFlowPollResult> {
    const signIn = this.signIns.get(deviceCode);
    if (!signIn || signIn.until < Date.now()) {
      this.signIns.delete(deviceCode);
      return { status: 'expired', error: 'This sign-in has ended. Start it again.' };
    }
    const answer = await this.spec.pollSignIn(deviceCode, signIn.state);
    if ('pending' in answer) return { status: 'pending' };
    this.signIns.delete(deviceCode);
    if ('failed' in answer) return { status: 'expired', error: answer.failed };
    return { status: 'success', account: this.toAccount(await this.store(answer.tokens, signIn.state, answer.extra ?? {})) };
  }

  /**
   * A signed-in account kept: new, or the same one signed in again. What the sign-in carried (a poll token, a PKCE
   * verifier) is the provider's to read once, and is not kept; what the poll and the identity hand back is.
   */
  private async store(tokens: TokenSet, signInState: Record<string, unknown>, extra: Record<string, unknown>): Promise<KitAccount> {
    const who = await this.spec.identify(tokens, { ...signInState, ...extra });
    return this.pool.add({
      id: who.id,
      providerId: this.id,
      email: who.email,
      label: who.label,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      // A token with no stated lifetime may still say its end in its own claims (Cursor's does).
      expiresAt: tokens.expiresIn ? Date.now() + tokens.expiresIn * 1000 : jwtEnd(tokens.accessToken),
      signedInAt: Date.now(),
      extra: { ...extra, ...(who.extra ?? {}) },
    });
  }

  private forgetOldSignIns(): void {
    const now = Date.now();
    for (const [code, signIn] of this.signIns) if (signIn.until < now) this.signIns.delete(code);
  }

  private toAccount(account: KitAccount): IAccount {
    return {
      id: account.id,
      providerId: account.providerId,
      healthScore: account.healthScore,
      lastUsed: account.lastUsed,
      email: account.email || account.label || account.id,
      cooldowns: account.cooldowns,
      tokenUsage: account.tokenUsage,
      consecutiveFailures: account.consecutiveFailures,
    };
  }
}
