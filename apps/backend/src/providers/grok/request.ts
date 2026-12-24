/**
 * A Responses request shaped as Grok Build sends one to cli-chat-proxy.grok.com, and the headers it sends with it.
 *
 * Adapted from 9router (`open-sse/executors/grok-cli.js`, `open-sse/config/grokCli.js`; decolua/9router, MIT, see
 * NOTICE), whose shapes come from a capture of the official `@xai-official/grok` 1.0.44: nothing is stored upstream
 * (`store: false`), so no item the upstream stored may be named; a system message stays `system`, where Codex's mapper
 * makes it `developer`; tools are flat; reasoning asks for a concise summary and its encrypted content, with an effort
 * only for the models that take one; and only the fields the proxy accepts are sent.
 */

/** Grok Build's current release. Its build names every header sent here, as 1.0.44's does. */
export const GROK_CLI_VERSION = '1.0.116';
export const GROK_CLI_BASE_URL = 'https://cli-chat-proxy.grok.com/v1';
const CLIENT_IDENTIFIER = 'grok-shell';
export const GROK_CLI_USER_AGENT = `grok-shell/${GROK_CLI_VERSION} (linux; x86_64)`;
/** What its sign-in and account calls say they are. */
export const GROK_PAGER_USER_AGENT = `grok-pager/${GROK_CLI_VERSION} grok-shell/${GROK_CLI_VERSION} (linux; x86_64)`;

/** What the proxy accepts in a request; anything else is dropped. */
const ACCEPTED = new Set([
  'model',
  'input',
  'instructions',
  'tools',
  'tool_choice',
  'stream',
  'store',
  'reasoning',
  'include',
  'temperature',
  'top_p',
  'max_output_tokens',
  'parallel_tool_calls',
  'text',
  'metadata',
  'prompt_cache_key',
]);

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh']);

/** Only Grok 4.5's models take a reasoning effort; Grok Build and the others refuse one. */
export function takesEffort(model: string): boolean {
  return /^grok-4\.5(?:$|-)/.test(model);
}

/** How many of the conversation's messages are the person's: Grok Build's turn index, from one. */
export function turnIndex(input: unknown): number {
  if (!Array.isArray(input)) return 1;
  const turns = input.filter((item) => item && typeof item === 'object' && (item as any).role === 'user' && (!(item as any).type || (item as any).type === 'message')).length;
  return Math.max(1, turns);
}

/** The body, as the proxy takes it. */
export function shapeGrokRequest(body: Record<string, any>, model: string, reasoningEffort?: unknown): Record<string, any> {
  const shaped: Record<string, any> = { ...body, model, stream: true, store: false };

  if (Array.isArray(shaped.input)) {
    shaped.input = shaped.input
      // Nothing is stored upstream, so an item id it would have to resolve is left out.
      .filter((item: any) => !(item?.type === 'item_reference'))
      .map((item: any) => {
        if (item?.type === 'message' && item.role === 'developer') return { ...item, role: 'system' };
        if (item && typeof item === 'object' && 'id' in item && typeof item.id === 'string' && /^(rs|fc|resp|msg)_/.test(item.id)) {
          const { id: _id, ...rest } = item;
          return rest;
        }
        return item;
      });
  }

  if (Array.isArray(shaped.tools)) {
    shaped.tools = shaped.tools
      .map((tool: any) => {
        const fn = tool?.function;
        if (tool?.type === 'function' && fn && typeof fn === 'object') {
          return { type: 'function', name: fn.name, ...(fn.description ? { description: fn.description } : {}), parameters: fn.parameters ?? { type: 'object', properties: {} } };
        }
        return tool;
      })
      .filter((tool: any) => tool?.type !== 'function' || typeof tool.name === 'string');
  }

  const effort = typeof reasoningEffort === 'string' ? reasoningEffort.trim().toLowerCase() : '';
  const reasoning: Record<string, any> = { ...(typeof shaped.reasoning === 'object' && shaped.reasoning ? shaped.reasoning : {}), summary: shaped.reasoning?.summary ?? 'concise' };
  if (takesEffort(model)) reasoning.effort = EFFORTS.has(reasoning.effort) ? reasoning.effort : EFFORTS.has(effort) ? effort : effort === 'max' ? 'xhigh' : 'high';
  else delete reasoning.effort;
  shaped.reasoning = reasoning;
  const include = new Set<string>(Array.isArray(shaped.include) ? shaped.include : []);
  include.add('reasoning.encrypted_content');
  shaped.include = [...include];

  for (const key of Object.keys(shaped)) if (!ACCEPTED.has(key)) delete shaped[key];
  return shaped;
}

/** The headers Grok Build sends with a turn. */
export function grokHeaders(options: {
  accessToken: string;
  sessionId: string;
  turn: number;
  model: string;
  agentId: string;
  email?: string;
  userId?: string;
}): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    Authorization: `Bearer ${options.accessToken}`,
    'User-Agent': GROK_CLI_USER_AGENT,
    'x-grok-client-identifier': CLIENT_IDENTIFIER,
    'x-grok-client-version': GROK_CLI_VERSION,
    'x-grok-session-id': options.sessionId,
    'x-grok-conv-id': options.sessionId,
    'x-grok-req-id': crypto.randomUUID(),
    'x-grok-turn-idx': String(options.turn),
    'x-grok-agent-id': options.agentId,
    'x-grok-model-override': options.model,
    ...(options.email ? { 'x-email': options.email } : {}),
    ...(options.userId ? { 'x-userid': options.userId } : {}),
  };
}

/** The headers of the proxy's account calls (who the account is, its billing). */
export function grokAccountHeaders(accessToken: string, extra: { email?: string; userId?: string } = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'User-Agent': GROK_CLI_USER_AGENT,
    'x-xai-token-auth': 'xai-grok-cli',
    'x-grok-client-identifier': CLIENT_IDENTIFIER,
    'x-grok-client-version': GROK_CLI_VERSION,
    'x-grok-client-mode': 'headless',
    ...(extra.email ? { 'x-email': extra.email } : {}),
    ...(extra.userId ? { 'x-userid': extra.userId } : {}),
  };
}
