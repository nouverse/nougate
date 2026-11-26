/**
 * A stand-in for an upstream: `fetch` replaced for one test, answering by the routes the test gives, and keeping every
 * call so the test can read what was sent. A call no route answers gets a 599, which no real service sends, so a
 * missing route fails loudly instead of reaching the network.
 */

import { AccountProvider } from '@/core/account-provider/provider';

export interface SentCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

type Route = (call: SentCall) => Response | Promise<Response> | null | undefined;

export function standIn() {
  const realFetch = globalThis.fetch;
  const calls: SentCall[] = [];
  const routes: Route[] = [];
  globalThis.fetch = (async (input: unknown, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call: SentCall = { url: String(input), method: init.method ?? 'GET', headers, body: typeof init.body === 'string' ? init.body : '' };
    calls.push(call);
    for (const route of routes) {
      const answer = await route(call);
      if (answer) return answer;
    }
    return new Response(`no stand-in for ${call.method} ${call.url}`, { status: 599 });
  }) as typeof fetch;
  return {
    calls,
    on(route: Route) {
      routes.push(route);
    },
    /** The calls sent to an address that starts with this. */
    to(prefix: string) {
      return calls.filter((call) => call.url.startsWith(prefix));
    },
    restore() {
      globalThis.fetch = realFetch;
    },
  };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

/** A server-sent-event stream of these frames, each already written as `event:`/`data:` lines. */
export const sse = (...frames: string[]) => new Response(frames.join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });

/** An unsigned JWT carrying these claims: the providers read who a token is for, the upstream checks the signature. */
export function jwt(claims: Record<string, unknown>): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.sig`;
}

/** An OpenAI Chat Completions request through a provider, as the router hands it on. */
export function ask(provider: AccountProvider, modelId: string, options: { stream?: boolean; protocol?: 'openai' | 'anthropic'; body?: any } = {}) {
  const protocol = options.protocol ?? 'openai';
  const body = options.body ?? (protocol === 'anthropic'
    ? { model: `${provider.id}:${modelId}`, max_tokens: 100, stream: options.stream ?? false, messages: [{ role: 'user', content: 'hi' }] }
    : { model: `${provider.id}:${modelId}`, stream: options.stream ?? false, messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }] });
  return provider.execute({
    protocol,
    body,
    resolvedModel: { providerId: provider.id, modelId, raw: `${provider.id}:${modelId}` } as any,
    modelSpec: provider.getModelRegistry().getSpec(modelId)!,
    ctx: { clientId: 'client', sessionId: 'session-1' } as any,
  });
}

/** The text of an OpenAI-shaped stream's deltas, joined. */
export async function streamedText(response: Response): Promise<string> {
  const text = await response.text();
  return text
    .split('\n')
    .filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6))?.choices?.[0]?.delta?.content ?? '')
    .join('');
}
