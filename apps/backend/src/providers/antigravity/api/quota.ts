import { getClientHeaders, generateFingerprint } from "@/providers/antigravity/upstream/headers.ts";
import { getAccounts, saveAccounts } from "@/providers/antigravity/auth/manager";
import { refreshAccessToken } from "@/providers/antigravity/auth/oauth";
import { type AntigravityAccount } from "@/providers/antigravity/auth/types";
import { ANTIGRAVITY_HOSTS } from "@/providers/antigravity/upstream/endpoints";

/**
 * One account's `fetchAvailableModels` reply from one host (`ANTIGRAVITY_HOSTS`). A 401 renews the
 * token once and asks again. Throws on a reply that is not 2xx, with its status, and on a renewal
 * that fails.
 */
export async function requestAvailableModels(account: AntigravityAccount, host: string, retry = true): Promise<any> {
  if (!account.projectId || !account.accessToken) {
    throw new Error("the account has no project yet");
  }

  if (!account.fingerprint || !account.fingerprint.clientMetadata?.sqmId) {
    account.fingerprint = generateFingerprint(account.email);
  }

  const res = await fetch(`${host}/v1internal:fetchAvailableModels`, {
    method: "POST",
    // As every request goes, the client named: under a bare "antigravity" Google lists what the IDE is
    // given, without the newest models (`upstream/headers.ts`).
    headers: getClientHeaders(account.accessToken, account.fingerprint),
    body: JSON.stringify({
      project: account.projectId,
    }),
  });

  if (res.status === 401 && retry) {
    console.log(`Quota fetch 401 for ${account.email}, refreshing token...`);
    const tokens = await refreshAccessToken(account.refreshToken);
    account.accessToken = tokens.access_token;
    account.expiresAt = Date.now() + (tokens.expires_in * 1000);
    await saveAccounts(getAccounts());
    return requestAvailableModels(account, host, false);
  }

  if (!res.ok) {
    throw Object.assign(new Error(`fetchAvailableModels answered ${res.status}`), { status: res.status });
  }

  return res.json();
}

export async function fetchQuota(account: AntigravityAccount, retry = true): Promise<AntigravityAccount["quota"] | null> {
  if (!account.projectId || !account.accessToken) return null;

  try {
    // The account's own list and quota are the first host's: the one Antigravity's own clients ask,
    // whose list is what they offer, and the first a request goes to.
    const data = await requestAvailableModels(account, ANTIGRAVITY_HOSTS[0]!, retry);
    const availableModels = parseAvailableModelIds(data);
    if (availableModels) {
      account.availableModels = availableModels;
    }
    return parseQuotaResponse(data);
  } catch (e) {
    const status = (e as { status?: unknown })?.status;
    if (typeof status === "number") {
      console.error(`Quota fetch failed for ${account.email}: ${status}`);
    } else {
      console.error(`Error fetching quota for ${account.email}`, e);
    }
  }

  return null;
}

function getNextMidnightPT(): string {
  const now = new Date();
  const ptDateStr = now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" });
  const ptDate = new Date(ptDateStr);

  const midnightPT = new Date(ptDate);
  midnightPT.setHours(24, 0, 0, 0);

  const diffMs = midnightPT.getTime() - ptDate.getTime();
  return new Date(now.getTime() + diffMs).toISOString();
}

export const supportedModelsCache: Set<string> = new Set();

/**
 * Every model id a fetchAvailableModels reply lists, with quota figures or without.
 *
 * Selection keeps an account away from a model its list leaves out, so the list is the whole reply:
 * `parseQuotaResponse` keeps only the models that carry quota figures and a label it knows, and a
 * model it drops would read as one the account does not have. A reply this cannot read gives `null`
 * and the account keeps the list it had: none, for an account never fetched, so it stays eligible.
 */
export function parseAvailableModelIds(data: any): string[] | null {
  const rawModels = data?.availableModels || data?.models;
  if (!rawModels || typeof rawModels !== "object" || Array.isArray(rawModels)) {
    return null;
  }

  const ids = Object.keys(rawModels).map((key) => key.replace("models/", ""));
  return ids.length > 0 ? ids : null;
}

export function parseQuotaResponse(data: any): AntigravityAccount["quota"] | null {
  let rawModels = data.availableModels || data.models || [];
  let entries: [string, any][] = [];

  if (!Array.isArray(rawModels) && typeof rawModels === "object") {
    entries = Object.entries(rawModels);
  } else {
    entries = rawModels.map((model: any) => [model.model?.name || model.displayName || model.displayMetadata?.label || "Unknown", model]);
  }

  const groups = new Map<string, any>();

  for (const [key, model] of entries) {
    if (!model.quotaInfo) continue;

    const label = model.displayMetadata?.label || model.displayName || model.model?.name || "Unknown";
    const lowerLabel = label.toLowerCase();

    if (label === "Unknown" || lowerLabel === "unknown") continue;

    const modelId = key.replace("models/", "");
    if (modelId && modelId !== "Unknown" && !modelId.includes(" ")) {
      supportedModelsCache.add(modelId);
    } else if (label !== "Unknown") {
      supportedModelsCache.add(label);
    }

    const allowedPatterns = [
      "Claude",
      "Anthropic",
      "GPT",
      "Gemini",
      "chat",
      "tab_flash",
      "MODEL_PLACEHOLDER",
    ];

    const isAllowed = allowedPatterns.some((pattern) => label.includes(pattern));
    if (!isAllowed) continue;

    const remainingFraction = model.quotaInfo.remainingFraction ?? 0;
    const limitName = model.quotaInfo.limitName || label;

    if (groups.has(limitName)) {
      const group = groups.get(limitName);
      if (!group.labels.includes(label)) {
        group.labels.push(label);
        group.labels.sort();
        group.groupName = group.labels.join(" / ");
      }
      if (!group.modelIds.includes(modelId)) {
        group.modelIds.push(modelId);
      }
      // Models sharing a limitName share a bucket, so these figures should
      // already agree. Keeping the lower one means a disagreement is reported
      // conservatively rather than as whichever model happened to be parsed
      // first — the number feeds account ranking and the exhaustion check.
      if (remainingFraction < group.remainingFraction) {
        group.remainingFraction = remainingFraction;
        group.quotaLeft = `${Math.round(remainingFraction * 100)}%`;
      }
    } else {
      let resetTime = model.quotaInfo.quotaResetTime ||
        model.quotaResetTime ||
        model.quotaInfo.resetTime ||
        model.resetTime ||
        model.quotaInfo.nextResetTime ||
        model.nextResetTime ||
        model.quotaInfo.quota_reset_time ||
        model.quota_reset_time;

      if (typeof resetTime === "number") {
        if (resetTime < 10000000000) resetTime *= 1000;
        resetTime = new Date(resetTime).toISOString();
      }

      if (typeof resetTime === "string" && resetTime.endsWith("s") && /^\d+/.test(resetTime)) {
        const seconds = parseInt(resetTime, 10);
        if (!Number.isNaN(seconds)) {
          resetTime = new Date(Date.now() + seconds * 1000).toISOString();
        }
      }

      if (!resetTime || Number.isNaN(new Date(resetTime).getTime())) {
        resetTime = getNextMidnightPT();
      }

      const diffMs = Math.max(0, new Date(resetTime).getTime() - Date.now());
      const hours = Math.floor(diffMs / (1000 * 60 * 60));
      const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
      const resetIn = `${hours}h ${minutes}m`;
      const pct = Math.round(remainingFraction * 100);
      const quotaLeft = `${pct}%`;

      groups.set(limitName, {
        groupName: label,
        labels: [label],
        modelIds: [modelId],
        limit: model.quotaInfo.quotaLimit || "Unknown",
        usage: model.quotaInfo.quotaUsage || "Unknown",
        limitName,
        remainingFraction,
        resetTime,
        quotaLeft,
        resetIn,
      });
    }
  }

  const results = Array.from(groups.values()).map((group) => {
    const { labels, ...rest } = group;
    return rest;
  });

  results.sort((a, b) => a.groupName.localeCompare(b.groupName));

  return results.length > 0 ? results : null;
}

export async function refreshAllQuotas() {
  const accounts = getAccounts();

  await Promise.all(accounts.map(async (account) => {
    if (account.projectId) {
      const quota = await fetchQuota(account);
      if (quota) {
        account.quota = quota;
        await saveAccounts(getAccounts());
      }
    }
  }));
}
