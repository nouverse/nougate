/**
 * Cursor, signed in as its CLI signs in and asked as 9router asks it, against stand-ins: `fetch` for cursor.com's
 * sign-in poll, and a local HTTP/2 server speaking `agent.v1.AgentService/Run` in the frames 9router's tests build
 * (`tests/unit/cursor-agent-exec-request.test.js`, `cursor-kv-metadata-roundtrip.test.js`). No Cursor account has been
 * tried.
 *
 * Held: the sign-in link and poll as the CLI makes them, the verifier never kept, a key-bound answer refused, and the
 * token's end said on the account; a turn asked with the system prompt folded in and 9router's headers, the server's
 * questions answered (the client's context, a blob, an IDE tool refused) and the answer streamed back; a declared tool
 * called as an OpenAI tool call; and a refusal said in the stream's end (an expired token, a spent plan) read as the
 * HTTP status Connect gives it, the account signed out or rested.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadProxyConfig } from '@/config/manager';
import { ProviderUnavailableError, UnsupportedContentPartError } from '@/core/upstream-errors';
import { CursorProvider, cursorChecksum } from '@/providers/cursor';
import { bytesField, bytesOf, decode, encodeValue, frame, intField, message, readFrames, textOf } from '@/providers/cursor/protobuf';
import { ask, json, jwt, standIn, streamedText } from './fixtures/stand-in';

let dir: string;
let upstream: ReturnType<typeof standIn>;

beforeAll(async () => {
  await loadProxyConfig();
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nougate-cursor-'));
  upstream = standIn();
});

afterEach(() => {
  upstream.restore();
  rmSync(dir, { recursive: true, force: true });
});

// The server's messages, as 9router's tests build them.
const text = (value: string) => frame(bytesField(1, bytesField(1, bytesField(1, value))));
const thinking = (value: string) => frame(bytesField(1, bytesField(4, bytesField(1, value))));
const turnEnded = () => frame(bytesField(1, bytesField(14, new Uint8Array())));
const exec = (variant: number, payload: Uint8Array = new Uint8Array()) => frame(bytesField(2, message(intField(1, 7), bytesField(15, 'exec-7'), bytesField(variant, payload))));
const kvGet = () => frame(bytesField(4, message(intField(1, 3), bytesField(2, bytesField(1, 'blob-id')), bytesField(4, 'meta'))));
const toolCall = (name: string, args: Record<string, unknown>) =>
  exec(11, message(
    bytesField(1, name),
    ...Object.entries(args).map(([key, value]) => bytesField(2, message(bytesField(1, key), bytesField(2, encodeValue(value))))),
    bytesField(3, 'call-1'),
    bytesField(5, name),
  ));
/** Connect's end of stream, with its error. */
function endWith(code: string, said: string): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify({ error: { code, message: said } }));
  const out = frame(payload);
  out[0] = 0x02;
  return out;
}

interface Io {
  headers: Record<string, string | string[] | undefined>;
  sent: Uint8Array[];
  send(bytes: Uint8Array): void;
  /** Waits until the client has sent this many messages, the run request counted. */
  received(count: number): Promise<void>;
  /** Ends the stream as Connect does: its end message, then the stream. */
  end(): void;
  /** Ends the stream with no end message: cut. */
  cut(): void;
}

/** A local HTTP/2 server answering `Run` by the test's script. */
async function agentStandIn(script: (io: Io) => Promise<void>): Promise<{ url: string; io: () => Io; close: () => void }> {
  const server = http2.createServer();
  let last: Io | undefined;
  server.on('stream', (stream: http2.ServerHttp2Stream, headers) => {
    stream.respond({ ':status': 200, 'content-type': 'application/connect+proto' });
    let pending: Uint8Array = new Uint8Array();
    const sent: Uint8Array[] = [];
    const waiters: (() => void)[] = [];
    stream.on('data', (chunk: Buffer) => {
      const joined = new Uint8Array(pending.length + chunk.length);
      joined.set(pending);
      joined.set(chunk, pending.length);
      const read = readFrames(joined);
      pending = read.rest;
      for (const one of read.frames) if (one.kind === 'message') sent.push(one.payload);
      waiters.splice(0).forEach((wake) => wake());
    });
    stream.on('error', () => {});
    const io: Io = {
      headers: headers as any,
      sent,
      send: (bytes) => {
        if (!stream.closed) stream.write(Buffer.from(bytes));
      },
      received: async (count) => {
        while (sent.length < count) await new Promise<void>((wake) => waiters.push(wake));
      },
      end: () => {
        if (stream.closed) return;
        const done = frame(new TextEncoder().encode('{}'));
        done[0] = 0x02;
        stream.write(Buffer.from(done));
        stream.end();
      },
      cut: () => stream.end(),
    };
    last = io;
    script(io).catch(() => stream.close());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  return { url: `http://127.0.0.1:${port}`, io: () => last!, close: () => server.close() };
}

function signedIn(endpoint: string) {
  const provider = new CursorProvider(join(dir, 'accounts.json'), endpoint);
  provider.pool.add({ id: 'auth0|user_1', providerId: 'cursor', accessToken: 'cursor-token', refreshToken: 'cursor-refresh', expiresAt: Date.now() + 30 * 86_400_000, signedInAt: Date.now() } as any);
  return provider;
}

/** The run request's parts: the person's words, the model, the tools' names. */
function runRequest(payload: Uint8Array) {
  const run = decode(bytesOf(decode(payload), 1));
  const action = decode(bytesOf(decode(bytesOf(run, 2)), 1));
  const user = decode(bytesOf(action, 1));
  // Each history entry: user (1) or assistant (2), then its content's text.
  const history = (decode(bytesOf(action, 7)).get(1) ?? []).map((entry) => {
    const kind = decode(entry.value);
    const role = kind.has(2) ? 'assistant' : 'user';
    const content = decode(bytesOf(decode(bytesOf(kind, kind.has(2) ? 2 : 1)), 1));
    return `${role}: ${textOf(decode(bytesOf(content, 1)), 1)}`;
  });
  const tools = (decode(bytesOf(run, 4)).get(1) ?? []).map((tool) => textOf(decode(tool.value), 1));
  return { said: textOf(user, 1), history, model: textOf(decode(bytesOf(run, 9)), 1), tools };
}

describe('signing in', () => {
  test("as the CLI does: the page to approve with the verifier's challenge, the poll waited on, the token's end said on the account", async () => {
    let approved = false;
    const token = jwt({ sub: 'auth0|user_1', exp: Math.floor(Date.now() / 1000) + 60 * 86_400 });
    upstream.on((call) => (call.url.startsWith('https://api2.cursor.sh/auth/poll?') ? (approved ? json({ accessToken: token, refreshToken: 'refresh-1' }) : new Response('', { status: 404 })) : null));
    const provider = new CursorProvider(join(dir, 'accounts.json'), 'http://127.0.0.1:1');

    const started: any = await provider.addAccount({});
    const page = new URL(started.verification_uri);
    expect(page.origin + page.pathname).toBe('https://cursor.com/loginDeepControl');
    expect(Object.fromEntries(page.searchParams)).toMatchObject({ uuid: started.device_code, mode: 'login', redirectTarget: 'cli' });
    expect(await provider.completeDeviceFlow(started.device_code)).toEqual({ status: 'pending' });
    approved = true;
    expect((await provider.completeDeviceFlow(started.device_code)).status).toBe('success');

    const poll = new URL(upstream.to('https://api2.cursor.sh/auth/poll?')[0].url);
    expect(poll.searchParams.get('uuid')).toBe(started.device_code);
    const verifier = poll.searchParams.get('verifier')!;
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(page.searchParams.get('challenge')!);

    const account = provider.pool.get('auth0|user_1')!;
    expect(account.extra ?? {}).toEqual({});
    expect(Math.round((account.expiresAt! - Date.now()) / 86_400_000)).toBe(60);
    const [ending] = await provider.getQuotas();
    expect(ending.label).toMatch(/^Sign-in ends in (59d 23h|60d 0h)$/);
    expect(ending.remainingFraction).toBeGreaterThan(0.99);
  });

  test('a key-bound answer is refused: its tokens need a key this gateway does not hold', async () => {
    upstream.on(() => json({ accessToken: jwt({ sub: 'u' }), refreshToken: 'session_rt_abc', token_type: 'DPoP' }));
    const provider = new CursorProvider(join(dir, 'accounts.json'), 'http://127.0.0.1:1');
    const started: any = await provider.addAccount({});
    expect(await provider.completeDeviceFlow(started.device_code)).toMatchObject({ status: 'expired', error: expect.stringContaining('key-bound') });
    expect(provider.pool.list()).toEqual([]);
  });
});

describe('a turn', () => {
  test("is asked with the system prompt carried, the server's questions answered on the way, and streamed back", async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(exec(10));
      await io.received(2);
      io.send(kvGet());
      await io.received(3);
      io.send(exec(3));
      await io.received(4);
      io.send(text('Hel'));
      io.send(text('lo'));
      io.send(turnEnded());
      io.end();
    });
    try {
      const response = await ask(signedIn(stand.url), 'claude-4.5-sonnet', { stream: true });
      expect(response.status).toBe(200);
      expect(await streamedText(response)).toBe('Hello');

      const io = stand.io();
      expect(io.headers[':path']).toBe('/agent.v1.AgentService/Run');
      expect(io.headers).toMatchObject({ authorization: 'Bearer cursor-token', 'content-type': 'application/connect+proto', 'x-ghost-mode': 'true', 'x-cursor-client-type': 'ide' });
      expect(String(io.headers['x-cursor-checksum'])).toEndWith(createHash('sha256').update('cursor-tokenmachineId').digest('hex'));
      // 9router's conversion: the system message carried as the person's, marked as instructions.
      expect(runRequest(io.sent[0])).toEqual({ said: 'hi', history: ['user: [System Instructions]\nbe brief'], model: 'claude-4.5-sonnet', tools: [] });

      // The client's context, on the request's own ids.
      const context = decode(bytesOf(decode(io.sent[1]), 2));
      expect([context.get(1)?.[0].value, textOf(context, 15), context.has(10)]).toEqual([7, 'exec-7', true]);
      // The blob acknowledged, its metadata given back.
      const blob = decode(bytesOf(decode(io.sent[2]), 3));
      expect([blob.get(1)?.[0].value, blob.has(2), textOf(blob, 4)]).toEqual([3, true, 'meta']);
      // The IDE tool refused on its own result field, in words that send the model to the tools it was given.
      const refused = decode(bytesOf(decode(io.sent[3]), 2));
      expect(textOf(decode(bytesOf(decode(bytesOf(refused, 3)), 2)), 2)).toContain('Tool not available');
    } finally {
      stand.close();
    }
  });

  test('asked whole is answered whole', async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(text('Hello'));
      io.send(turnEnded());
      io.end();
    });
    try {
      const answer = await (await ask(signedIn(stand.url), 'gpt-5.2')).json();
      expect(answer.choices[0]).toMatchObject({ message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' });
    } finally {
      stand.close();
    }
  });

  test('that only thought says its thinking as the answer, as 9router does', async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(thinking('  The answer is 4. '));
      io.send(turnEnded());
      io.end();
    });
    try {
      const answer = await (await ask(signedIn(stand.url), 'gpt-5.2')).json();
      expect(answer.choices[0].message.content).toBe('The answer is 4.');
    } finally {
      stand.close();
    }
  });

  test('a declared tool the model calls comes back as an OpenAI tool call, with its arguments', async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(toolCall('get_weather', { city: 'Jakarta', days: 2 }));
      io.end();
    });
    try {
      const tools = [{ type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
      const answer = await (await ask(signedIn(stand.url), 'gpt-5.2', { body: { model: 'cursor:gpt-5.2', messages: [{ role: 'user', content: 'weather?' }], tools } })).json();
      expect(answer.choices[0].finish_reason).toBe('tool_calls');
      expect(answer.choices[0].message.tool_calls).toEqual([{ id: 'call-1', type: 'function', function: { name: 'get_weather', arguments: JSON.stringify({ city: 'Jakarta', days: 2 }) } }]);
      expect(runRequest(stand.io().sent[0]).tools).toEqual(['get_weather']);
    } finally {
      stand.close();
    }
  });
});

describe('a refusal said in the stream', () => {
  test('of the token (unauthenticated) signs the account out: it cannot be renewed, only signed in again', async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(endWith('unauthenticated', 'Not logged in'));
      io.end();
    });
    try {
      const provider = signedIn(stand.url);
      expect(await ask(provider, 'gpt-5.2').catch((error) => error)).toBeInstanceOf(ProviderUnavailableError);
      expect(provider.pool.get('auth0|user_1')!.status).toBe('invalid');
    } finally {
      stand.close();
    }
  });

  test("at the plan's limit (resource_exhausted) rests the account", async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(endWith('resource_exhausted', 'You have reached your usage limit'));
      io.end();
    });
    try {
      const provider = signedIn(stand.url);
      expect(await ask(provider, 'gpt-5.2').catch((error) => error)).toBeInstanceOf(ProviderUnavailableError);
      expect(provider.pool.get('auth0|user_1')!.status).toBe('cooldown');
    } finally {
      stand.close();
    }
  });

  test('an empty turn is said as one, not as an answer', async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(turnEnded());
      io.end();
    });
    try {
      const response = await ask(signedIn(stand.url), 'gpt-5.2', { stream: true });
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toContain('empty turn');
    } finally {
      stand.close();
    }
  });
});

describe('a conversation with tools', () => {
  test("carries the tool's result as 9router does, the call it answers named, from an OpenAI client", async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(text('Sunny.'));
      io.send(turnEnded());
      io.end();
    });
    try {
      const messages = [
        { role: 'user', content: 'weather in Jakarta?' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Jakarta"}' } }] },
        { role: 'tool', tool_call_id: 'call-1', content: 'sunny, 31 <C>' },
      ];
      const answer = await (await ask(signedIn(stand.url), 'gpt-5.2', { body: { model: 'cursor:gpt-5.2', messages } })).json();
      expect(answer.choices[0].message.content).toBe('Sunny.');
      const run = runRequest(stand.io().sent[0]);
      expect(run.said).toBe('<tool_result>\n<tool_name>get_weather</tool_name>\n<tool_call_id>call-1</tool_call_id>\n<result>sunny, 31 &lt;C&gt;</result>\n</tool_result>');
      expect(run.history).toEqual(['user: weather in Jakarta?', 'assistant: [tool_call id=call-1 name=get_weather args={"city":"Jakarta"}]']);
    } finally {
      stand.close();
    }
  });

  test("and from an Anthropic client, its tool_result block", async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(text('Sunny.'));
      io.send(turnEnded());
      io.end();
    });
    try {
      const body = {
        model: 'cursor:gpt-5.2',
        max_tokens: 100,
        messages: [
          { role: 'user', content: 'weather in Jakarta?' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Jakarta' } }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny' }] },
        ],
      };
      const response = await ask(signedIn(stand.url), 'gpt-5.2', { protocol: 'anthropic', body });
      expect((await response.json()).content.find((part: any) => part.type === 'text').text).toBe('Sunny.');
      const run = runRequest(stand.io().sent[0]);
      expect(run.said).toContain('<tool_name>get_weather</tool_name>');
      expect(run.said).toContain('<tool_call_id>toolu_1</tool_call_id>');
      expect(run.said).toContain('<result>sunny</result>');
    } finally {
      stand.close();
    }
  });

  test('a picture is refused by name, not sent as an empty "Continue."', async () => {
    const body = { model: 'cursor:gpt-5.2', messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] };
    await expect(ask(signedIn('http://127.0.0.1:1'), 'gpt-5.2', { body })).rejects.toBeInstanceOf(UnsupportedContentPartError);
  });
});

describe("the stream's deadline and its end", () => {
  test('a server that takes the stream and never answers is given up at the deadline, and the account pays', async () => {
    const server = http2.createServer();
    server.on('stream', () => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const provider = signedIn(`http://127.0.0.1:${(server.address() as any).port}`);
      provider.getModelRegistry().getSpec('gpt-5.2')!.timeoutMs = 300;
      const before = provider.pool.get('auth0|user_1')!.healthScore;
      const started = Date.now();
      expect(await ask(provider, 'gpt-5.2').catch((error) => error)).toBeInstanceOf(ProviderUnavailableError);
      expect(Date.now() - started).toBeLessThan(3000);
      expect(provider.pool.get('auth0|user_1')!.healthScore).toBeLessThan(before);
    } finally {
      server.close();
    }
  });

  test('a model thinking past the deadline, its thinking streaming, is not cut off', async () => {
    const stand = await agentStandIn(async (io) => {
      for (let i = 0; i < 6; i++) {
        io.send(thinking('.'));
        await new Promise((wait) => setTimeout(wait, 100));
      }
      io.send(text('Done thinking.'));
      io.send(turnEnded());
      io.end();
    });
    try {
      const provider = signedIn(stand.url);
      provider.getModelRegistry().getSpec('gpt-5.2')!.timeoutMs = 300;
      const answer = await (await ask(provider, 'gpt-5.2')).json();
      expect(answer.choices[0].message.content).toBe('Done thinking.');
    } finally {
      stand.close();
    }
  });

  test('a stream cut before any word is the upstream failing: the account pays and the next is asked', async () => {
    const stand = await agentStandIn(async (io) => io.cut());
    try {
      const provider = signedIn(stand.url);
      const before = provider.pool.get('auth0|user_1')!.healthScore;
      expect(await ask(provider, 'gpt-5.2').catch((error) => error)).toBeInstanceOf(ProviderUnavailableError);
      expect(provider.pool.get('auth0|user_1')!.healthScore).toBeLessThan(before);
    } finally {
      stand.close();
    }
  });

  test('a stream cut after the answer began ends as a failure, never as a clean finish', async () => {
    const stand = await agentStandIn(async (io) => {
      io.send(text('Hel'));
      await new Promise((wait) => setTimeout(wait, 20));
      io.cut();
    });
    try {
      const out = await (await ask(signedIn(stand.url), 'gpt-5.2', { stream: true })).text();
      expect(out).toContain('"content":"Hel"');
      expect(out).toContain("ended before the turn did");
      expect(out).not.toContain('"finish_reason":"stop"');
    } finally {
      stand.close();
    }
  });
});

describe("the checksum header", () => {
  test("is 9router's, byte for byte, for any instant", () => {
    // 9router's `generateCursorChecksum` (open-sse/utils/cursorChecksum.js), as written there.
    function nineRouter(machineId: string, now: number) {
      const timestamp = Math.floor(now / 1000000);
      const byteArray = new Uint8Array([(timestamp >> 40) & 0xff, (timestamp >> 32) & 0xff, (timestamp >> 24) & 0xff, (timestamp >> 16) & 0xff, (timestamp >> 8) & 0xff, timestamp & 0xff]);
      let t = 165;
      for (let i = 0; i < byteArray.length; i++) {
        byteArray[i] = ((byteArray[i] ^ t) + (i % 256)) & 0xff;
        t = byteArray[i];
      }
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
      let encoded = '';
      for (let i = 0; i < byteArray.length; i += 3) {
        const a = byteArray[i];
        const b = i + 1 < byteArray.length ? byteArray[i + 1] : 0;
        const c = i + 2 < byteArray.length ? byteArray[i + 2] : 0;
        encoded += alphabet[a >> 2];
        encoded += alphabet[((a & 3) << 4) | (b >> 4)];
        if (i + 1 < byteArray.length) encoded += alphabet[((b & 15) << 2) | (c >> 6)];
        if (i + 2 < byteArray.length) encoded += alphabet[c & 63];
      }
      return `${encoded}${machineId}`;
    }
    for (const now of [Date.UTC(2026, 10, 27, 12), 1_700_000_000_000, 1_234_567_890_123, Date.now()]) {
      expect(cursorChecksum('m'.repeat(64), now)).toBe(nineRouter('m'.repeat(64), now));
    }
  });
});
