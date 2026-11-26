/**
 * One provider's signed-in accounts: kept on disk, picked for a request, scored by how they answer.
 *
 * The same rules every account provider follows (docs/ARCHITECTURE.md §5): drop what was tried, what is cooling down
 * and what was rejected, then the highest health with the least recently used as the tie-break, inside the deployment's
 * rotation cap. A 401 takes the account out until it is signed in again or a probe five minutes on finds it working; a
 * 429 cools it, longer for each failure in a row; a 4xx that is not 401 or 429 is the request's fault and costs the
 * account nothing.
 */

import { getProxyConfig } from '@/config/manager';
import { adminEventBus } from '@/core/events';
import { dataPath } from '@/core/paths';
import { assertAccountSlotAvailable, capRotationPool } from '@/core/rotation-pool';
import { createStateFileWriter, type StateFileWriter } from '@/core/state-file';
import type { KitAccount } from './types';

/** A cooldown for the whole account, not one model. */
export const ACCOUNT_WIDE = '*';

/** How long a rejected account waits before one request probes it again. */
const INVALID_PROBE_WINDOW_MS = 5 * 60 * 1000;

interface StoredPool {
  accounts: KitAccount[];
  strategy?: string;
}

function scoring() {
  try {
    const config = getProxyConfig();
    return { scoring: config.scoring, cooldown: config.rotation.cooldown };
  } catch {
    return {
      scoring: {
        healthRange: { min: 0, max: 100, initial: 100 },
        penalties: { apiError: -10, refreshError: -20, fatalError: -50, systemicError: -5 },
        rewards: { success: 1 },
      },
      cooldown: { defaultDurationMs: 60_000, maxDurationMs: 3_600_000 },
    };
  }
}

/** How the next account is picked, as Kiro and Codex pick theirs: the healthiest, or each in turn. */
const STRATEGIES = ['healthiest', 'round-robin'];

export class AccountPool {
  private accounts: KitAccount[] = [];
  private strategy = 'healthiest';
  private cursor = -1;
  private readonly writer: StateFileWriter<StoredPool>;
  private readonly file: string;

  constructor(private readonly providerId: string, file?: string) {
    this.file = file ?? dataPath('providers', providerId, 'accounts.json');
    this.writer = createStateFileWriter<StoredPool>(this.file, { label: `${providerId} accounts` });
  }

  async load(): Promise<void> {
    try {
      const file = Bun.file(this.file);
      if (await file.exists()) {
        const stored = (await file.json()) as StoredPool;
        this.accounts = Array.isArray(stored.accounts) ? stored.accounts : [];
        this.strategy = STRATEGIES.includes(stored.strategy ?? '') ? stored.strategy! : 'healthiest';
      }
    } catch (error) {
      console.error(`[${this.providerId}] could not read its accounts:`, String(error).slice(0, 200));
    }
  }

  list(): KitAccount[] {
    return this.accounts;
  }

  get(id: string): KitAccount | undefined {
    return this.accounts.find((account) => account.id === id);
  }

  getStrategy(): string {
    return this.strategy;
  }

  setStrategy(strategy: string): void {
    if (!STRATEGIES.includes(strategy)) throw new Error(`Unknown strategy "${strategy}": use "healthiest" or "round-robin".`);
    this.strategy = strategy;
    this.save();
  }

  /** Writes the accounts, and tells the dashboard. */
  save(options: { immediate?: boolean } = {}): void {
    this.writer.schedule({ accounts: this.accounts, strategy: this.strategy });
    if (options.immediate) this.writer.flush();
    adminEventBus.emit('update', { provider: this.providerId });
  }

  /** A signed-in account: new, or the same account signed in again, which keeps its place and is trusted again. */
  add(account: Omit<KitAccount, 'healthScore' | 'lastUsed' | 'status'>): KitAccount {
    const existing = this.get(account.id);
    if (!existing) assertAccountSlotAvailable(`${this.providerId} account`, this.accounts.length);
    const initial = scoring().scoring.healthRange.initial;
    const stored: KitAccount = {
      ...existing,
      ...account,
      healthScore: initial,
      lastUsed: existing?.lastUsed ?? 0,
      status: 'active',
      invalidatedAt: undefined,
      cooldowns: {},
      consecutiveFailures: 0,
    };
    this.accounts = existing ? this.accounts.map((one) => (one.id === stored.id ? stored : one)) : [...this.accounts, stored];
    this.save({ immediate: true });
    return stored;
  }

  remove(id: string): void {
    this.accounts = this.accounts.filter((account) => account.id !== id);
    this.save({ immediate: true });
  }

  reset(id: string): void {
    const account = this.get(id);
    if (!account) return;
    account.cooldowns = {};
    account.consecutiveFailures = 0;
    account.status = 'active';
    account.invalidatedAt = undefined;
    account.healthScore = scoring().scoring.healthRange.initial;
    this.save();
  }

  resetAll(): void {
    for (const account of this.accounts) this.reset(account.id);
  }

  /** When the account may be asked for `modelId` again: the later of its own cooldown and the model's. */
  coolingUntil(account: KitAccount, modelId?: string): number {
    const cooldowns = account.cooldowns ?? {};
    const scoped = modelId ? cooldowns[modelId.trim().toLowerCase()] ?? 0 : 0;
    return Math.max(scoped, cooldowns[ACCOUNT_WIDE] ?? 0);
  }

  /** The account to ask, or null when none can be asked now. */
  best(options: { excludeIds?: string[]; modelId?: string } = {}): KitAccount | null {
    const now = Date.now();
    const excluded = new Set(options.excludeIds ?? []);
    const candidates = this.accounts.filter((account) => {
      if (excluded.has(account.id) || !account.accessToken) return false;
      if (account.status === 'invalid') {
        return account.invalidatedAt !== undefined && now - account.invalidatedAt >= INVALID_PROBE_WINDOW_MS;
      }
      return this.coolingUntil(account, options.modelId) <= now;
    });
    if (this.strategy === 'round-robin') {
      const pool = capRotationPool(candidates);
      if (pool.length === 0) return null;
      this.cursor = (this.cursor + 1) % pool.length;
      return pool[this.cursor];
    }
    candidates.sort((a, b) => (b.healthScore - a.healthScore) || (a.lastUsed - b.lastUsed));
    return capRotationPool(candidates)[0] ?? null;
  }

  /** The soonest any account comes back from its cooldown, in milliseconds; null when none is cooling. */
  soonestBack(modelId?: string): number | null {
    const now = Date.now();
    const waits = this.accounts
      .filter((account) => account.status !== 'invalid')
      .map((account) => this.coolingUntil(account, modelId) - now)
      .filter((wait) => wait > 0);
    return waits.length > 0 ? Math.min(...waits) : null;
  }

  succeeded(id: string): void {
    const account = this.get(id);
    if (!account) return;
    const { scoring: s } = scoring();
    account.healthScore = Math.min(s.healthRange.max, account.healthScore + s.rewards.success);
    account.lastUsed = Date.now();
    account.consecutiveFailures = 0;
    account.status = 'active';
    account.invalidatedAt = undefined;
    this.save();
  }

  /** The credential was refused: out of rotation until it is signed in again or a probe finds it working. */
  rejected(id: string): void {
    const account = this.get(id);
    if (!account) return;
    const { scoring: s } = scoring();
    account.status = 'invalid';
    account.invalidatedAt = Date.now();
    account.healthScore = Math.max(s.healthRange.min, account.healthScore + s.penalties.fatalError);
    this.save();
  }

  /** The upstream broke on this account: it pays a little, and is asked less. */
  /** A failure charged to the account; a refusal of the account itself (a 403) costs what a fatal error does. */
  faulted(id: string, penalty: 'apiError' | 'fatalError' = 'apiError'): void {
    const account = this.get(id);
    if (!account) return;
    const { scoring: s } = scoring();
    account.healthScore = Math.max(s.healthRange.min, account.healthScore + s.penalties[penalty]);
    account.lastUsed = Date.now();
    account.consecutiveFailures = (account.consecutiveFailures ?? 0) + 1;
    this.save();
  }

  /**
   * A limit reached: the account, or one model on it, rests. Doubled for each failure in a row, up to the configured
   * ceiling; `retryAfterMs` where the upstream said how long, which wins when it is longer.
   */
  cool(id: string, scope: string, retryAfterMs?: number): void {
    const account = this.get(id);
    if (!account) return;
    const { cooldown } = scoring();
    const consecutive = account.consecutiveFailures ?? 0;
    const backoff = Math.min(cooldown.defaultDurationMs * 2 ** Math.min(consecutive, 5), cooldown.maxDurationMs);
    const wait = Math.max(backoff, retryAfterMs ?? 0);
    account.cooldowns = { ...(account.cooldowns ?? {}), [scope === ACCOUNT_WIDE ? ACCOUNT_WIDE : scope.trim().toLowerCase()]: Date.now() + wait };
    account.consecutiveFailures = consecutive + 1;
    account.status = 'cooldown';
    this.save();
  }

  /** Every account's cooldowns, as `<account>|<scope>` → epoch milliseconds, for the dashboard. */
  cooldowns(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const account of this.accounts) {
      for (const [scope, until] of Object.entries(account.cooldowns ?? {})) out[`${account.id}|${scope}`] = until;
    }
    return out;
  }
}
