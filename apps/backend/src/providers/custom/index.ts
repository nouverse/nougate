import type {
  AccountRequestOptions,
  IAccount,
  IModelRegistry,
  IModelSpec,
  IProvider,
  ProviderExecuteParams,
} from '@/core/interfaces';
import type { JitterConfig } from '@/core/jitter';
import { getProxyConfig } from '@/config/manager';
import { answerForClient, bodyForUpstream } from '@/core/mappers/dialect';
import { executeCustomRequest } from './executor';
import {
  type CustomProviderKeyRecord,
  type CustomProviderModelRecord,
  type CustomProviderRecord,
  getCustomProvider,
  listProviderKeys,
  listProviderModels,
  addProviderKey,
  maskKey,
  removeProviderKey,
  resetProviderKeys,
  persistKeyState,
} from './store';

/**
 * Turn a stored model row into the runtime spec the rest of the gateway uses.
 */
function toModelSpec(model: CustomProviderModelRecord): IModelSpec {
  return {
    modelId: model.modelId,
    displayName: model.displayName ?? model.modelId,
    pool: model.pool,
    isThinking: model.isThinking,
    thinkingMode: model.thinkingMode ?? undefined,
    thinkingBudget: model.thinkingBudget ?? undefined,
    maxOutputTokens: model.maxOutputTokens,
    ...(model.contextWindow !== null ? { contextWindow: model.contextWindow } : {}),
    upstreamModelId: model.upstreamModelId ?? model.modelId,
    timeoutMs: model.timeoutMs,
    inputPricePer1M: model.inputPricePer1M ?? undefined,
    outputPricePer1M: model.outputPricePer1M ?? undefined,
  };
}

/**
 * A user-defined upstream, configured entirely from the dashboard and backed by
 * SQLite. Registered under its own `id`, so clients reach it with
 * `{provider_id}:{model}` exactly like a built-in provider.
 */
export class CustomProvider implements IProvider {
  readonly id: string;

  /**
   * Read through to the current record rather than being copied in the
   * constructor: the instance outlives any number of dashboard edits, and a
   * snapshot taken at registration time would leave the sidebar and the model
   * catalogue showing the old name until a restart.
   */
  get displayName(): string {
    return this.record.displayName;
  }

  /** A custom provider's accounts are its upstream API keys. */
  readonly accountFlow = 'api-key' as const;

  /**
   * Keys and model specs are held in memory rather than read per call.
   *
   * `IProvider` and `IModelRegistry` are synchronous contracts — `getAccounts`,
   * `getSpec` and friends are called on the request path — but a database read
   * is async once Postgres is a supported backend. The snapshot is refreshed
   * whenever anything changes it, which also keeps the hot path off the
   * database entirely.
   */
  private keys: CustomProviderKeyRecord[] = [];
  private specs = new Map<string, IModelSpec>();

  constructor(private record: CustomProviderRecord) {
    this.id = record.id;
  }

  async init(): Promise<void> {
    await this.refresh();
  }

  /**
   * Read through to the record, so a jitter change made in the dashboard takes
   * effect on the next request rather than the next restart.
   */
  getJitterConfig(): JitterConfig {
    return this.record.jitter;
  }

  /**
   * Re-read this provider's row, keys and models. Called after any dashboard
   * edit so changes take effect without a restart.
   */
  async refresh(): Promise<void> {
    const fresh = await getCustomProvider(this.id);
    if (fresh) {
      this.record = fresh;
    }

    this.keys = await listProviderKeys(this.id);

    const specs = new Map<string, IModelSpec>();
    for (const model of await listProviderModels(this.id)) {
      if (model.enabled) {
        specs.set(model.modelId.toLowerCase(), toModelSpec(model));
      }
    }
    this.specs = specs;
  }

  getRecord(): CustomProviderRecord {
    return this.record;
  }

  private getSpecs(): Map<string, IModelSpec> {
    return this.specs;
  }

  getModelRegistry(): IModelRegistry {
    return {
      getSpec: (modelId: string): IModelSpec | null => {
        const spec = this.getSpecs().get(modelId.trim().toLowerCase());
        if (spec) {
          return { ...spec };
        }

        // With validation bypassed, let unknown models straight through — the
        // upstream is the authority on what it accepts.
        try {
          if (getProxyConfig().bypassModelValidation) {
            return {
              modelId,
              displayName: modelId,
              pool: 'cli',
              isThinking: false,
              maxOutputTokens: 8192,
              upstreamModelId: modelId,
              timeoutMs: 60_000,
            };
          }
        } catch {
          // Config not loaded (scripts/tests) — fall through to null.
        }

        return null;
      },
      listModelIds: (): string[] => Array.from(this.getSpecs().values()).map((spec) => spec.modelId).sort(),
    };
  }

  getSupportedModels(): string[] {
    return this.getModelRegistry().listModelIds();
  }

  /**
   * API keys are this provider's "accounts": they rotate, they carry a health
   * score, and they show up in the dashboard's account views.
   */
  getAccounts(): IAccount[] {
    return this.keys.map((key) => ({
      id: key.id,
      providerId: this.id,
      healthScore: key.healthScore,
      lastUsed: key.lastUsed,
      email: key.label,
      tokenUsage: key.tokenUsage,
      consecutiveFailures: key.consecutiveFailures,
      cooldowns: key.cooldownUntil > Date.now() ? { default: key.cooldownUntil } : undefined,
    }));
  }

  async getBestAccount(options: AccountRequestOptions): Promise<IAccount | null> {
    const now = Date.now();
    const accounts = this.getAccounts()
      .filter((account) => !options.excludeIds?.includes(account.id))
      .filter((account) => {
        const cooldown = account.cooldowns?.default;
        return typeof cooldown === 'number' ? cooldown <= now : true;
      });

    if (accounts.length === 0) {
      return null;
    }

    return accounts.reduce((best, account) => {
      if (account.healthScore !== best.healthScore) {
        return account.healthScore > best.healthScore ? account : best;
      }
      return account.lastUsed < best.lastUsed ? account : best;
    });
  }

  async updateAccountUsage(accountId: string, success: boolean): Promise<void> {
    const key = this.keys.find((candidate) => candidate.id === accountId);
    if (!key) {
      return;
    }

    key.lastUsed = Date.now();
    if (success) {
      key.consecutiveFailures = 0;
    } else {
      key.consecutiveFailures += 1;
    }
    await persistKeyState(key);
  }

  async execute(params: ProviderExecuteParams): Promise<Response> {
    const { protocol, body, modelSpec } = params;
    const upstreamModelId = modelSpec.upstreamModelId || modelSpec.modelId;
    const publicModelId = `${this.id}:${modelSpec.modelId}`;
    const isStreaming = body.stream === true;
    const upstreamStyle = this.record.apiStyle;

    // Translate the client's protocol into whatever dialect this upstream speaks.
    const upstreamBody = bodyForUpstream(protocol, upstreamStyle, body, upstreamModelId, modelSpec.maxOutputTokens, this.id);

    const result = await executeCustomRequest({
      provider: this.record,
      body: upstreamBody,
      modelSpec,
      clientId: params.ctx.clientId,
      sessionId: params.ctx.sessionId,
    });

    // Upstream rejected the request itself — hand the error back untouched.
    if (!result.response.ok) {
      return result.response;
    }

    const streamHeaders = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
      // Keys tried within this provider, named for it as every provider names its own. `X-Nougate-Attempts` is the
      // gateway's: the providers tried for the request (`core/provider-execute.ts`).
      'X-Custom-Attempts': result.attempts.toString(),
    };

    return answerForClient(protocol, upstreamStyle, result.response, publicModelId, isStreaming, streamHeaders, `custom provider "${this.id}"`);
  }

  getConfig(): any {
    return {
      ...this.record,
      keyCount: this.keys.length,
      modelCount: this.getSupportedModels().length,
    };
  }

  /**
   * Add an upstream API key. Reached through the generic
   * POST /api/providers/:id/accounts/add, so the dashboard needs no
   * custom-provider-specific endpoint to add one.
   */
  async addAccount(body: any): Promise<any> {
    const apiKey = String(body?.apiKey ?? '').trim();
    if (!apiKey) {
      throw new Error('An API key is required.');
    }

    const key = await addProviderKey(this.id, apiKey, body?.label);
    await this.refresh();
    return maskKey(key);
  }

  async resetAllAccounts(): Promise<void> {
    await resetProviderKeys(this.id);
    await this.refresh();
  }

  async resetAccount(accountId: string): Promise<void> {
    const key = this.keys.find((candidate) => candidate.id === accountId);
    if (!key) {
      return;
    }
    key.healthScore = 100;
    key.cooldownUntil = 0;
    key.consecutiveFailures = 0;
    await persistKeyState(key);
  }

  async removeAccount(accountId: string): Promise<void> {
    await removeProviderKey(this.id, accountId);
    await this.refresh();
  }

  async markAccountCooldown(accountId: string, _pool: string, duration?: string): Promise<void> {
    const key = this.keys.find((candidate) => candidate.id === accountId);
    if (!key) {
      return;
    }
    const seconds = duration ? parseInt(duration.replace(/[^0-9]/g, ''), 10) || 60 : 60;
    key.cooldownUntil = Date.now() + seconds * 1000;
    await persistKeyState(key);
  }

  getCooldowns(): Record<string, number> {
    const cooldowns: Record<string, number> = {};
    for (const key of this.keys) {
      if (key.cooldownUntil > Date.now()) {
        cooldowns[key.id] = key.cooldownUntil;
      }
    }
    return cooldowns;
  }

  async handleAccountAction(accountId: string, action: string, payload?: any): Promise<any> {
    switch (action) {
      case 'reset':
        return this.resetAccount(accountId);
      case 'cooldown':
        return this.markAccountCooldown(accountId, 'cli', payload?.duration || '60s');
      default:
        throw new Error(`Action "${action}" not supported for custom providers`);
    }
  }
}
