export interface Provider {
  id: string;
  displayName: string;
  accountCount: number;
  /**
   * How many accounts this deployment allows per provider, from
   * MAX_ACCOUNT_MULTIPLEXING. Null when unset, which means no limit — render a
   * plain count rather than an "n / m" meter.
   */
  accountLimit: number | null;
  modelCount: number;
  /** True for user-defined providers managed from the Custom Providers page. */
  isCustom?: boolean;
  /** How an account is added — the provider's declaration. */
  accountFlow?: AccountFlow | null;
  /** What sign-in screens call it and say about it, in the provider's own words. */
  accountCopy?: AccountCopy | null;
}

// ─── Token usage & cost metrics ──────────────────────────────────────────────

export type Lookback = '24h' | '7d' | '14d' | '30d' | '60d' | '90d';

export interface UsagePoint {
  period: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokensSaved: number;
  totalCost: number;
  costSaved: number;
  /** Part of `inputTokens`, not additional to it — see the note on the chart series. */
  cachedInputTokens: number;
  cacheCostSaved: number;
}

export interface ModelStat {
  fullModelName: string;
  provider: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  totalCost: number;
}

export interface UsageSummary {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  tokensSaved: number;
  /** Input tokens read from the provider's prompt cache. Part of `inputTokens`, not extra to it. */
  cachedInputTokens: number;
  totalCost: number;
  /** What compression saved. */
  costSaved: number;
  /** What the prompt cache saved. A second engine, so a second number. */
  cacheCostSaved: number;
  /** What the window would have cost with neither engine. */
  originalCost: number;
  savingsPercent: number;
  avgDurationMs: number;
  pendingWrites: number;
}

export interface ApiKeyStat {
  /** Key ID, or 'none' for historical traffic from before keys were required. */
  apiKeyId: string;
  name: string;
  revoked: boolean;
  requests: number;
  totalTokens: number;
  totalCost: number;
}

/** What one compression engine saved over the selected window. */
export interface CompressionEngineStat {
  engine: string;
  requests: number;
  tokensSaved: number;
  sharePercent: number;
}

export interface CompressionBreakdown {
  engines: CompressionEngineStat[];
  tokensSaved: number;
  /** False for windows served from the rollups, which keep only a combined total. */
  available: boolean;
}

export interface TokenUsageResponse {
  lookback: Lookback;
  summary: UsageSummary;
  usageData: UsagePoint[];
  modelStats: ModelStat[];
  providerStats: Array<{ provider: string; requests: number; totalTokens: number; totalCost: number }>;
  clientStats: Array<{ clientId: string; requests: number; totalTokens: number; totalCost: number }>;
  /** Always covers every key, even while one is selected. */
  apiKeyStats: ApiKeyStat[];
  compression: CompressionBreakdown;
  clients: string[];
}

export interface RecentUsageLog {
  id: number;
  timestamp: number;
  clientId: string;
  fullModelName: string;
  provider: string;
  protocol: string;
  streamed: number;
  statusCode: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  tokensSaved: number;
  estimated: number;
  totalCost: number;
  apiKeyId: string | null;
  apiKeyName: string | null;
}

// ─── Gateway API keys ────────────────────────────────────────────────────────

export interface ApiKey {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number | null;
  revoked: boolean;
  requestCount: number;
  allowedProviders: string[];
}

export interface ApiKeysResponse {
  keys: ApiKey[];
}

export interface CreatedApiKey extends ApiKey {
  /** Shown once, immediately after creation. */
  key: string;
}

// ─── Custom providers ────────────────────────────────────────────────────────

export type CustomApiStyle = 'openai' | 'anthropic';

export interface CustomProviderKey {
  id: string;
  providerId: string;
  label: string;
  apiKey: string;
  healthScore: number;
  lastUsed: number;
  cooldownUntil: number;
  consecutiveFailures: number;
  tokenUsage: number;
  createdAt: number;
}

export interface CustomProviderModel {
  providerId: string;
  modelId: string;
  displayName: string | null;
  upstreamModelId: string | null;
  pool: 'cli' | 'sandbox';
  isThinking: boolean;
  thinkingMode: 'budget' | 'level' | null;
  thinkingBudget: number | null;
  maxOutputTokens: number;
  /** Tokens a request may hold, when the upstream stated it or someone wrote it down; null is unknown. */
  contextWindow: number | null;
  timeoutMs: number;
  inputPricePer1M: number | null;
  outputPricePer1M: number | null;
  enabled: boolean;
  /** Server-computed: false when no rate is known, so cost counts as $0. */
  isPriced?: boolean;
  effectiveInputPricePer1M?: number;
  effectiveOutputPricePer1M?: number;
}

/**
 * The delay window applied before requests leave the gateway. Every provider
 * has one; `BOTTOM_JITTER` on the server can raise it but never lower it.
 */
export interface JitterConfig {
  jitterEnabled: boolean;
  jitterMinMs: number;
  jitterMaxMs: number;
}

export interface CustomProviderSummary {
  id: string;
  displayName: string;
  baseUrl: string;
  apiStyle: CustomApiStyle;
  enabled: boolean;
  /** By name. A saved value is `null`, never sent to the page, but for `{session}`: the one that is no secret. */
  extraHeaders: Record<string, string | null>;
  jitter: JitterConfig;
  createdAt: number;
  updatedAt: number;
  keyCount?: number;
  modelCount?: number;
}

export interface CustomProviderDetail extends CustomProviderSummary {
  keys: CustomProviderKey[];
  /** Models are fetched separately — see useCustomProviderModels. */
  modelCount: number;
  /** API-key ceiling from MAX_ACCOUNT_MULTIPLEXING; null when unset. */
  accountLimit: number | null;
}

/** One callable model, keyed by the exact `provider:model` string a client sends. */
export interface CatalogModel {
  id: string;
  providerId: string;
  providerName: string;
  modelId: string;
  displayName: string;
  isThinking: boolean;
  maxOutputTokens: number;
  /** What `/models` tells clients the model's window is; null when this route does not know. */
  contextWindow: number | null;
  /** Resolved price: the model's own, else the built-in price book. */
  inputPricePer1M: number;
  outputPricePer1M: number;
  /** False when no rate is known, so cost is reported as $0. */
  isPriced: boolean;
  isCustom: boolean;
  /**
   * Providers that would answer this model called with no prefix, in the order routing tries them.
   * Empty unless more than one provider serves it — see `core/smart-routing` on the backend.
   */
  smartRoutedBy: string[];
}

export interface ModelSpec {
  modelId: string;
  displayName?: string;
  pool: 'cli' | 'sandbox';
  isThinking: boolean;
  thinkingBudget?: number;
  thinkingMode?: 'budget' | 'level';
  thinkingLevel?: 'low' | 'medium' | 'high';
  maxOutputTokens: number;
  /** Absent: this route does not know the model's window, and clients use their own table. */
  contextWindow?: number;
  upstreamModelId?: string;
  timeoutMs?: number;
}

export interface Account {
  id: string;
  email: string;
  projectId?: string;
  healthScore: number;
  lastUsed: number;
  consecutiveFailures?: number;
  tokenUsage?: number;
  capabilities?: Record<string, boolean>;
  cooldowns?: Record<string, number | string>;
  modelScores?: Record<string, number>;
  /** Set while its maker wants the account confirmed by its owner: what it said, and the page it gave. */
  challenge?: { url?: string; reason?: string; message?: string };
  /** Why its maker closed the account, in the maker's words, while it rests for it. */
  closedWhy?: string;
  quota?: any[];
}

/** Which credential flow a provider offers, so the dashboard renders the right form. */
export type AccountFlow = 'oauth-redirect' | 'device-code' | 'api-key' | 'oauth-token';

/**
 * What a sign-in screen says about a provider — `AccountCopy` in the backend's `core/interfaces.ts`,
 * which has why. Every field but the first three is optional; a form falls back to neutral words.
 */
export interface AccountCopy {
  label: string;
  hint: string;
  order: number;
  title?: string;
  intro?: string;
  button?: string;
  consent?: string;
  pasteLabel?: string;
  pastePlaceholder?: string;
  /** What to know before signing this account in here; absent for most providers. */
  caution?: string;
}

/**
 * One upstream usage limit, already normalised by the provider that owns it —
 * the dashboard never knows how it was computed.
 */
export interface ProviderQuota {
  id: string;
  label: string;
  remainingFraction: number;
  /** No cap on this plan — `used` is consumption, and the fraction means nothing. */
  unlimited?: boolean;
  used?: string;
  limit?: string;
  /** What `used`/`limit` count, e.g. "requests". Supplied by the provider. */
  unit?: string;
  resetIn?: string;
  modelIds?: string[];
}

export interface ProviderDetail extends Provider {
  config: Record<string, any>;
  models: ModelSpec[];
  accounts: Account[];
  /** What this provider can do, declared by the backend, not inferred by id. */
  capabilities: { quota: boolean; accountFlow: AccountFlow | null };
  /** Empty when the provider supports quotas but has not loaded any yet. */
  quotas: ProviderQuota[];
}

export interface ProxyConfig {
  bypassModelValidation?: boolean;
  rotation: {
    strategy: string;
    [key: string]: any;
  };
  scoring?: Record<string, any>;
  retry?: Record<string, any>;
  tokens?: Record<string, any>;
  logging?: Record<string, any>;
  metrics?: Record<string, any>;
  headroom?: {
    enabled?: boolean;
    url?: string;
    timeoutMs?: number;
  };
  rtk?: {
    enabled?: boolean;
  };
  caveman?: {
    enabled?: boolean;
    level?: number;
  };
  [key: string]: any;
}

export interface SSEEvent {
  type: 'init' | 'update' | 'flash' | 'log' | 'cooldown';
  data?: any;
  // Specific properties based on type
  version?: string;
  accounts?: Account[];
  strategy?: string;
  supportedModels?: string[];
  cooldowns?: Record<string, any>;
  message?: string; // for logs
  email?: string; // for flash
  status?: 'success' | 'error'; // for flash
}
