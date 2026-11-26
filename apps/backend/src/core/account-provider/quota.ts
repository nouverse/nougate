/**
 * A plan's limit in the dashboard's one shape (`IProviderQuota`), from what an account provider read of it.
 */

import type { IProviderQuota } from '@/core/interfaces';

/** When a window rolls over, as the dashboard writes it: "4d 3h", "2h 15m", "40m". */
export function resetIn(at: number | undefined, now = Date.now()): string | undefined {
  if (at === undefined || !Number.isFinite(at)) return undefined;
  const remaining = Math.max(0, at - now);
  const days = Math.floor(remaining / 86_400_000);
  const hours = Math.floor((remaining % 86_400_000) / 3_600_000);
  const minutes = Math.floor((remaining % 3_600_000) / 60_000);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

/** An epoch in seconds or milliseconds, or a date string, as epoch milliseconds; undefined when it is none. */
export function epochMs(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const raw = Number(value);
    if (!Number.isFinite(raw) || raw <= 0) return undefined;
    return raw > 1e12 ? raw : raw * 1000;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * One limit: `used` of `limit` in `unit`, for one account. A limit stated as a percentage is `used` of 100 in "%".
 * Null when the upstream stated no limit: an unknown is not drawn as a full or an empty bar.
 */
export function limitQuota(options: {
  accountId: string;
  key: string;
  label: string;
  used: number;
  limit: number;
  unit?: string;
  resetAt?: number;
}): IProviderQuota | null {
  const { used, limit } = options;
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(used)) return null;
  return {
    id: `${options.accountId}:${options.key}`,
    label: options.label,
    remainingFraction: Math.max(0, Math.min(1, (limit - used) / limit)),
    used: String(Math.round(used * 100) / 100),
    limit: String(limit),
    ...(options.unit ? { unit: options.unit } : {}),
    ...(resetIn(options.resetAt) ? { resetIn: resetIn(options.resetAt) } : {}),
  };
}
