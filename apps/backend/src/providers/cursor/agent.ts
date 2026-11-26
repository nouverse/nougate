/**
 * One turn on Cursor's agent stream (`agent.v1.AgentService/Run`), answered as OpenAI Chat Completions.
 *
 * Adapted from 9router (`open-sse/executors/cursor.js`, `executeAgent` and the helpers above it; decolua/9router, MIT,
 * see NOTICE). The stream goes both ways over HTTP/2: the run request goes first; the server streams the turn and asks
 * the client things along the way, which are answered as 9router answers them — the client's context (nothing beyond
 * the tools already sent), a blob of the conversation the client is meant to keep (acknowledged, nothing kept), an IDE
 * tool it does not have (refused, so the model goes on with the tools it was given). A tool the client declared,
 * called by the model, ends the turn as an OpenAI tool call. The conversation is first put as 9router puts it
 * (`cursorMessages`): system messages and tool results become the person's, as a custom system prompt makes the server
 * answer with an empty turn.
 *
 * Read past 9router: the Connect end-of-stream message, where a stream's error is said, so a refusal (an expired
 * token, a spent plan) comes back with the HTTP status Connect maps its code to, before anything is streamed; and a
 * stream that ends with neither that message nor the turn's end is the upstream failing, never a finished answer.
 */

import http2 from 'node:http2';
import { UnsupportedContentPartError } from '@/core/upstream-errors';
import { bytesField, bytesOf, decode, decodeValue, encodeValue, frame, intField, message, readFrames, textOf, type Fields } from './protobuf';

export const AGENT_RUN_PATH = '/agent.v1.AgentService/Run';

const textOfContent = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string').map((part: any) => part.text).join('\n')
      : '';

function toolResultBlock(name: string, id: string, result: string): string {
  const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // Control characters in a tool's output make the upstream refuse the request.
  const clean = result.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  return ['<tool_result>', `<tool_name>${xml(name || 'tool')}</tool_name>`, `<tool_call_id>${xml(id)}</tool_call_id>`, `<result>${xml(clean)}</result>`, '</tool_result>'].join('\n');
}

/**
 * The conversation as 9router hands it to Cursor (`open-sse/translator/request/openai-to-cursor.js`): a system message
 * becomes the person's, marked as instructions; a tool's result becomes the person's message holding a
 * `<tool_result>` block, named by the call it answers (an OpenAI `tool` message, or an Anthropic `tool_result` block);
 * an assistant's tool calls stay on it. A picture is refused by name: this stream is not sent one.
 */
export function cursorMessages(messages: any[]): any[] {
  const toolNames = new Map<string, string>();
  for (const entry of messages) {
    if (entry?.role !== 'assistant') continue;
    for (const call of entry.tool_calls ?? []) if (call?.id) toolNames.set(String(call.id).split('\n')[0], call.function?.name || 'tool');
    if (Array.isArray(entry.content)) for (const part of entry.content) if (part?.type === 'tool_use' && part.id) toolNames.set(String(part.id), part.name || 'tool');
  }
  const nameOf = (id: string) => toolNames.get(id) ?? toolNames.get(id.split('\n')[0]) ?? 'tool';
  const out: any[] = [];
  for (const entry of messages) {
    if (Array.isArray(entry?.content) && entry.content.some((part: any) => part?.type === 'image_url' || part?.type === 'image')) {
      throw new UnsupportedContentPartError('image', 'cursor');
    }
    if (entry?.role === 'system') {
      out.push({ role: 'user', content: `[System Instructions]\n${textOfContent(entry.content)}` });
    } else if (entry?.role === 'tool') {
      const id = String(entry.tool_call_id ?? '');
      out.push({ role: 'user', content: toolResultBlock(entry.name || nameOf(id), id, textOfContent(entry.content)) });
    } else if (entry?.role === 'user' && Array.isArray(entry.content)) {
      const parts = entry.content.flatMap((part: any) =>
        part?.type === 'text' && typeof part.text === 'string'
          ? [part.text]
          : part?.type === 'tool_result'
            ? [toolResultBlock(nameOf(String(part.tool_use_id ?? '')), String(part.tool_use_id ?? ''), textOfContent(part.content))]
            : [],
      );
      const joined = parts.filter(Boolean).join('\n');
      if (joined) out.push({ role: 'user', content: joined });
    } else if (entry?.role === 'assistant') {
      const content = textOfContent(entry.content);
      const calls = entry.tool_calls?.length
        ? entry.tool_calls.map(({ index: _index, ...call }: any) => call)
        : Array.isArray(entry.content)
          ? entry.content.filter((part: any) => part?.type === 'tool_use' && part.id).map((part: any) => ({ id: part.id, type: 'function', function: { name: part.name || 'tool', arguments: JSON.stringify(part.input ?? {}) } }))
          : [];
      if (calls.length) out.push({ role: 'assistant', content, tool_calls: calls });
      else if (content) out.push({ role: 'assistant', content });
    } else if (entry?.role === 'user') {
      const content = textOfContent(entry.content);
      if (content) out.push({ role: 'user', content });
    }
  }
  return out;
}

/** A message before the current one, as `ConversationHistoryMessage`; tool calls and results said in its text. */
function historyEntry(entry: any): Uint8Array | null {
  const extras: string[] = [];
  if (entry?.role === 'assistant') {
    for (const call of entry.tool_calls ?? []) extras.push(`[tool_call id=${call.id || ''} name=${call.function?.name || 'tool'} args=${call.function?.arguments || '{}'}]`);
  }
  if (entry?.role === 'tool') extras.push(`[tool_result id=${entry.tool_call_id || ''}]`);
  const text = [textOfContent(entry?.content), ...extras].filter(Boolean).join('\n');
  if (!text) return null;
  const body = bytesField(1, bytesField(1, bytesField(1, text)));
  return entry.role === 'assistant' ? bytesField(2, body) : bytesField(1, body);
}

/** A declared tool as `McpToolDefinition`: name, description, schema as a `Value`, provider, tool name. */
function toolDefinition(tool: any): Uint8Array {
  const fn = tool?.function ?? tool ?? {};
  const name = String(fn.name ?? '');
  return bytesField(1, message(
    bytesField(1, name),
    bytesField(2, String(fn.description ?? '')),
    bytesField(3, encodeValue(fn.parameters ?? {})),
    bytesField(4, 'nougate'),
    bytesField(5, name),
  ));
}

/** The run request: the person's message (with the system prompt and the history), the model, the tools. */
export function runFrame(messages: any[], model: string, tools: any[] = [], reasoningEffort?: unknown): Uint8Array {
  const system = messages.filter((entry) => entry?.role === 'system').map((entry) => textOfContent(entry.content)).filter(Boolean).join('\n\n');
  const chat = messages.filter((entry) => entry?.role !== 'system');
  const currentIndex = chat.map((entry) => entry?.role).lastIndexOf('user');
  const current = currentIndex >= 0 ? chat[currentIndex] : chat.at(-1);
  const history = chat.slice(0, currentIndex >= 0 ? currentIndex : -1).map(historyEntry).filter((entry): entry is Uint8Array => entry !== null);
  const said = textOfContent(current?.content) || 'Continue.';

  // selected_context (3) and mode 1 (4) as cursor-agent sends them: without them the server may stream an empty turn.
  const userMessage = message(bytesField(1, system ? `${system}\n\n${said}` : said), bytesField(2, crypto.randomUUID()), bytesField(3, new Uint8Array()), intField(4, 1));
  const userAction = message(bytesField(1, userMessage), ...(history.length ? [bytesField(7, message(...history.map((entry) => bytesField(1, entry))))] : []));

  const effort = String(reasoningEffort ?? '').toLowerCase();
  const effortValue = effort === 'ultra' ? 'max' : effort === 'minimal' ? 'low' : effort;
  const parameter = effortValue && effortValue !== 'none' ? bytesField(3, message(bytesField(1, /gpt-/i.test(model) ? 'reasoning' : 'effort'), bytesField(2, effortValue))) : null;
  const requestedModel = message(bytesField(1, model), intField(7, 1), ...(parameter ? [parameter] : []));
  // ModelDetails as well as RequestedModel: thinking variants answer an empty turn without it.
  const modelDetails = message(bytesField(1, model), bytesField(3, model), bytesField(4, model));

  const runRequest = message(
    // An empty conversation state starts a fresh session.
    bytesField(1, new Uint8Array()),
    bytesField(2, bytesField(1, userAction)),
    bytesField(3, modelDetails),
    ...(tools.length ? [bytesField(4, message(...tools.map(toolDefinition)))] : []),
    bytesField(9, requestedModel),
  );
  return frame(bytesField(1, runRequest));
}

function execReply(exec: Fields, resultField: number, payload: Uint8Array): Uint8Array {
  const id = Number(exec.get(1)?.[0]?.value ?? 0);
  return frame(bytesField(2, message(...(id ? [intField(1, id)] : []), bytesField(15, textOf(exec, 15)), bytesField(resultField, payload))));
}

/** The IDE tools the server may ask for, each answered on the result field of its own number. */
const IDE_TOOLS = new Set([2, 3, 4, 5, 7, 8, 9, 16, 20, 23]);

/** An IDE tool refused, so the model goes on without it; diagnostics (9) has no refusal, and an empty answer does. */
function refuseIdeTool(exec: Fields): Uint8Array | null {
  const variant = [...exec.keys()].find((field) => field !== 1 && field !== 15);
  if (variant === undefined || !IDE_TOOLS.has(variant)) return null;
  if (variant === 9) return execReply(exec, 9, new Uint8Array());
  return execReply(exec, variant, bytesField(2, bytesField(2, 'Tool not available in this environment. Use the MCP tools provided instead.')));
}

function kvReply(kv: Fields, resultField: number, payload: Uint8Array): Uint8Array {
  const id = Number(kv.get(1)?.[0]?.value ?? 0);
  const metadata = kv.get(4)?.[0]?.value as Uint8Array | undefined;
  return frame(bytesField(3, message(...(id ? [intField(1, id)] : []), bytesField(resultField, payload), ...(metadata?.length ? [bytesField(4, metadata)] : []))));
}

export type TurnEvent =
  | { type: 'text'; value: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | { type: 'done'; finishReason: 'stop' | 'tool_calls' }
  | { type: 'error'; message: string; code?: string };

interface Session {
  status: Promise<number>;
  write(bytes: Uint8Array): void;
  read(): Promise<Uint8Array | null>;
  close(): void;
}

/**
 * One HTTP/2 stream both ways, as Node's fetch cannot hold one open in both directions. The caller's signal bounds the
 * wait for the answer's headers; once they come, the stream ends only when nothing at all arrives for `idleMs`, so a
 * model that thinks for minutes, its thinking streaming, is not cut off mid-thought.
 */
function openSession(url: URL, headers: Record<string, string>, signal: AbortSignal, idleMs: number): Session {
  const client = http2.connect(url.origin);
  let settleStatus: { resolve: (status: number) => void; reject: (error: Error) => void } | undefined;
  const status = new Promise<number>((resolve, reject) => (settleStatus = { resolve, reject }));
  status.catch(() => {});
  let idle: ReturnType<typeof setTimeout> | undefined;
  const queue: Uint8Array[] = [];
  let waiting: ((chunk: Uint8Array | null) => void) | null = null;
  let ended = false;
  let failure: Error | null = null;
  const wake = (chunk: Uint8Array | null) => {
    const resolve = waiting;
    waiting = null;
    resolve?.(chunk);
  };
  const fail = (error: Error) => {
    if (failure) return;
    failure = error;
    ended = true;
    clearTimeout(idle);
    settleStatus?.reject(error);
    wake(null);
  };
  const stillAlive = () => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      fail(new Error(`Cursor sent nothing for ${Math.round(idleMs / 1000)} s.`));
      close();
    }, idleMs);
  };
  client.on('error', fail);
  const request = client.request({ ':method': 'POST', ':path': url.pathname, ...headers });
  request.on('error', fail);
  request.on('data', (chunk: Buffer) => {
    stillAlive();
    if (waiting) wake(new Uint8Array(chunk));
    else queue.push(new Uint8Array(chunk));
  });
  request.on('end', () => {
    ended = true;
    clearTimeout(idle);
    wake(null);
  });
  const close = () => {
    clearTimeout(idle);
    try {
      request.destroy();
    } catch {}
    try {
      client.close();
    } catch {}
  };
  const onAbort = () => {
    fail(new Error('The request was cancelled.'));
    close();
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  request.once('response', (answer) => {
    // The caller's deadline was for the answer to begin; from here the idle deadline keeps the stream.
    signal.removeEventListener('abort', onAbort);
    stillAlive();
    settleStatus?.resolve(Number(answer[':status'] ?? 0));
  });
  return {
    status,
    write: (bytes) => {
      if (!request.destroyed) request.write(Buffer.from(bytes));
    },
    async read() {
      if (queue.length) return queue.shift()!;
      if (ended) {
        if (failure) throw failure;
        return null;
      }
      const chunk = await new Promise<Uint8Array | null>((resolve) => (waiting = resolve));
      if (failure) throw failure;
      return chunk;
    },
    close,
  };
}

/** The turn's events, the server's questions answered along the way. */
async function* turn(session: Session): AsyncGenerator<TurnEvent> {
  let pending: Uint8Array = new Uint8Array();
  let thinking = '';
  let answered = false;
  const finish = (): TurnEvent[] => {
    // A turn that only thought says its thinking as the answer, as 9router does.
    if (!answered && thinking.trim()) return [{ type: 'text', value: thinking.trim() }, { type: 'done', finishReason: 'stop' }];
    return [answered ? { type: 'done', finishReason: 'stop' } : { type: 'error', message: 'Cursor returned an empty turn.' }];
  };
  for (;;) {
    const chunk = await session.read();
    // Ended with neither the turn's end nor Connect's: the stream was cut, and the upstream failed.
    if (chunk === null) {
      yield { type: 'error', message: "Cursor's stream ended before the turn did.", code: 'unavailable' };
      return;
    }
    const joined = new Uint8Array(pending.length + chunk.length);
    joined.set(pending);
    joined.set(chunk, pending.length);
    const { frames, rest } = readFrames(joined);
    pending = rest;
    for (const one of frames) {
      if (one.kind === 'end') {
        if (one.error) yield { type: 'error', message: one.error.message || one.error.code, code: one.error.code };
        else yield* finish();
        return;
      }
      const server = decode(one.payload);
      if (server.has(1)) {
        const update = decode(bytesOf(server, 1));
        const text = update.has(1) ? textOf(decode(bytesOf(update, 1)), 1) : '';
        if (text) {
          answered = true;
          yield { type: 'text', value: text };
        }
        if (update.has(4)) thinking += textOf(decode(bytesOf(update, 4)), 1);
        if (update.has(14)) {
          yield* finish();
          return;
        }
      }
      // The conversation's blobs, which the client is asked to keep: acknowledged so the stream goes on.
      if (server.has(4)) {
        const kv = decode(bytesOf(server, 4));
        if (kv.has(2)) session.write(kvReply(kv, 2, bytesField(1, new Uint8Array())));
        else if (kv.has(3)) session.write(kvReply(kv, 3, new Uint8Array()));
      }
      if (server.has(2)) {
        const exec = decode(bytesOf(server, 2));
        if (exec.has(10)) {
          session.write(execReply(exec, 10, bytesField(1, bytesField(1, new Uint8Array()))));
        } else if (exec.has(11)) {
          const call = decode(bytesOf(exec, 11));
          const args: Record<string, unknown> = {};
          for (const entry of call.get(2) ?? []) {
            const pair = decode(entry.value);
            const key = textOf(pair, 1);
            if (key) args[key] = decodeValue(bytesOf(pair, 2));
          }
          const name = textOf(call, 5) || textOf(call, 1);
          if (!name) {
            yield { type: 'error', message: 'Cursor asked for a tool it did not name.' };
            return;
          }
          yield { type: 'tool_call', id: textOf(call, 3) || `call_${crypto.randomUUID()}`, name, arguments: JSON.stringify(args) };
          yield { type: 'done', finishReason: 'tool_calls' };
          return;
        } else {
          const refusal = refuseIdeTool(exec);
          if (!refusal) {
            yield { type: 'error', message: 'Cursor asked for an IDE tool this gateway does not know.' };
            return;
          }
          session.write(refusal);
        }
      }
    }
  }
}

/** The HTTP status Connect gives each of its error codes (connectrpc.com/docs/protocol#error-codes). */
const CONNECT_STATUS: Record<string, number> = {
  canceled: 499, unknown: 500, invalid_argument: 400, deadline_exceeded: 504, not_found: 404, already_exists: 409,
  permission_denied: 403, resource_exhausted: 429, failed_precondition: 400, aborted: 409, out_of_range: 400,
  unimplemented: 501, internal: 500, unavailable: 503, data_loss: 500, unauthenticated: 401,
};

const errorResponse = (status: number, text: string, code?: string) =>
  new Response(JSON.stringify({ error: { message: text, type: 'api_error', ...(code ? { code } : {}) } }), { status, headers: { 'Content-Type': 'application/json' } });

const chunk = (model: string, id: string, delta: Record<string, unknown>, finishReason: string | null = null) =>
  `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

/**
 * A turn asked of Cursor, answered as Chat Completions would be: a refusal before any word as its HTTP status, then
 * the stream or the whole answer.
 */
export async function askCursor(options: { url: string; headers: Record<string, string>; body: any; model: string; stream: boolean; signal: AbortSignal; idleMs: number }): Promise<Response> {
  const messages = cursorMessages(options.body?.messages ?? []);
  const session = openSession(new URL(options.url), options.headers, options.signal, options.idleMs);
  session.write(runFrame(messages, options.model, options.body?.tools ?? [], options.body?.reasoning_effort ?? options.body?.reasoning?.effort));

  let status: number;
  try {
    status = await session.status;
  } catch (error) {
    session.close();
    throw error;
  }
  if (status !== 200) {
    let text = '';
    for (let part = await session.read().catch(() => null); part; part = await session.read().catch(() => null)) text += Buffer.from(part).toString('utf8');
    session.close();
    return errorResponse(status || 502, `Cursor answered HTTP ${status}${text ? `: ${text.slice(0, 500)}` : ''}`);
  }

  const events = turn(session);
  const first = await events.next();
  if (first.done || first.value.type === 'error') {
    session.close();
    const failure: { message: string; code?: string } = first.done ? { message: 'Cursor returned an empty turn.' } : (first.value as Extract<TurnEvent, { type: 'error' }>);
    // An empty turn is 9router's 400: the turn, not the account, is what failed.
    return errorResponse(failure.code ? (CONNECT_STATUS[failure.code] ?? 502) : 400, failure.message, failure.code);
  }

  const id = `chatcmpl-${crypto.randomUUID()}`;
  if (!options.stream) {
    let content = '';
    const toolCalls: any[] = [];
    let finishReason = 'stop';
    try {
      for (let event: TurnEvent | undefined = first.value; event; event = (await events.next()).value || undefined) {
        if (event.type === 'text') content += event.value;
        else if (event.type === 'tool_call') toolCalls.push({ id: event.id, type: 'function', function: { name: event.name, arguments: event.arguments } });
        else if (event.type === 'done') finishReason = event.finishReason;
        else return errorResponse(event.code ? (CONNECT_STATUS[event.code] ?? 502) : 502, event.message, event.code);
      }
    } finally {
      session.close();
    }
    const reply = { role: 'assistant', content: content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
    return new Response(JSON.stringify({ id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: options.model, choices: [{ index: 0, message: reply, finish_reason: finishReason }] }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string) => controller.enqueue(encoder.encode(text));
      try {
        for (let event: TurnEvent | undefined = first.value; event; event = (await events.next()).value || undefined) {
          if (event.type === 'text') send(chunk(options.model, id, { content: event.value }));
          else if (event.type === 'tool_call') send(chunk(options.model, id, { tool_calls: [{ index: 0, id: event.id, type: 'function', function: { name: event.name, arguments: event.arguments } }] }));
          else if (event.type === 'done') send(chunk(options.model, id, {}, event.finishReason));
          // A failure after the answer began ends the stream as a failure, never as a clean finish.
          else send(`data: ${JSON.stringify({ error: { message: event.message, type: 'api_error', ...(event.code ? { code: event.code } : {}) } })}\n\n`);
        }
      } catch (error) {
        send(`data: ${JSON.stringify({ error: { message: `Cursor's stream broke: ${String((error as Error)?.message ?? error)}`, type: 'api_error' } })}\n\n`);
      } finally {
        session.close();
      }
      send('data: [DONE]\n\n');
      controller.close();
    },
    cancel() {
      session.close();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}
