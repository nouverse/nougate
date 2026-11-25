/**
 * The models Google offers the Antigravity accounts, from each account's `fetchAvailableModels` on
 * each host the requests go to (`ANTIGRAVITY_HOSTS`).
 *
 * The hosts do not list the same models, and Google moves accounts to a new model generation one by
 * one, so every account is asked on every host and the list is the union: a model any account can
 * serve on any host is offered, with the hosts that listed it, and a request goes to one of them
 * (`upstream/executor.ts`). An account or host that cannot answer keeps what its last answer listed,
 * rather than taking models from everyone or dropping its own; when none answers, the last list stays
 * (`core/live-models.ts`).
 */

import { LiveModelList } from '@/core/live-models';
import { getAccounts } from '../auth/manager';
import type { AntigravityAccount } from '../auth/types';
import { antigravityModelRegistry, antigravitySpecs, parseListedModels, type AntigravityListedModel } from '../config/model-specs';
import { ANTIGRAVITY_HOSTS } from '../upstream/endpoints';
import { requestAvailableModels } from './quota';

/** What the last good answer listed, by Google's id: what an account or host that cannot answer still has. */
const lastListed = new Map<string, AntigravityListedModel>();

/** Add `model` as listed by `hosts`, to what `listed` already has of it. */
function addListed(listed: Map<string, AntigravityListedModel>, model: AntigravityListedModel, hosts: string[]): void {
  const held = listed.get(model.id);
  const known = new Set([...(held?.hosts ?? []), ...hosts]);
  listed.set(model.id, { ...(held ?? model), hosts: ANTIGRAVITY_HOSTS.filter((host) => known.has(host)) });
}

/** What the accounts are offered now, or `null` with no account to ask. */
export async function fetchAntigravityModels(): Promise<AntigravityListedModel[] | null> {
  const accounts = getAccounts().filter((account) => account.projectId && account.refreshToken);
  if (accounts.length === 0) return null;

  const asks = accounts.flatMap((account) => ANTIGRAVITY_HOSTS.map((host) => ({ account, host })));
  const replies = await Promise.allSettled(asks.map(({ account, host }) => requestAvailableModels(account, host)));
  const listed = new Map<string, AntigravityListedModel>();
  const heard = new Set<AntigravityAccount>();
  const answeredHosts = new Set<string>();
  let failure: unknown;
  replies.forEach((reply, index) => {
    const { account, host } = asks[index]!;
    if (reply.status === 'fulfilled') {
      heard.add(account);
      answeredHosts.add(host);
      for (const model of parseListedModels(reply.value)) addListed(listed, model, [host]);
    } else {
      failure ??= reply.reason;
    }
  });
  if (heard.size === 0) throw failure;

  // An account no host answered keeps the models its last list had; a host no account reached keeps
  // the models it listed last.
  for (const account of accounts.filter((each) => !heard.has(each))) {
    for (const id of account.availableModels ?? []) {
      const kept = lastListed.get(id);
      if (kept) addListed(listed, kept, kept.hosts ?? []);
    }
  }
  for (const kept of lastListed.values()) {
    const silentHosts = (kept.hosts ?? []).filter((host) => !answeredHosts.has(host));
    if (silentHosts.length > 0) addListed(listed, kept, silentHosts);
  }
  return [...listed.values()];
}

/** Asked at start, after an account is added, and every six hours (`core/live-models.ts`). */
export const antigravityModelList = new LiveModelList({
  provider: 'antigravity',
  fetch: fetchAntigravityModels,
  merge: (models) => {
    lastListed.clear();
    for (const model of models) lastListed.set(model.id, model);
    return antigravityModelRegistry.mergeLive(antigravitySpecs(models));
  },
});
