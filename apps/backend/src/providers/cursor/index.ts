/**
 * Cursor, through a Cursor subscription: signed in as Cursor's own CLI signs in, and asked as 9router asks it.
 *
 * The sign-in is read from Cursor's CLI (`agent` 2026.11.22-e9042b2, its `login-core`, run in a Linux container with
 * no account): a verifier and its SHA-256 challenge, a page at cursor.com for the person to approve, and
 * `api2.cursor.sh/auth/poll` asked until it answers the tokens (a 404 while it waits). The CLI renews only the
 * key-bound sign-in it may be switched to; a plain one is used until the end its token states and then signed in
 * again, and that end is said on the account before it comes (the kit's "Sign-in ends in"). A key-bound answer is
 * refused: its tokens need a key Nougate does not hold.
 *
 * The call is 9router's (`open-sse/executors/cursor.js`, `open-sse/utils/cursorChecksum.js`,
 * `open-sse/providers/registry/cursor.js`; decolua/9router, MIT, see NOTICE): `agent.v1.AgentService/Run` at
 * agent.api5.cursor.sh, with the headers 9router sends (the IDE's, a machine id derived from the token) and 9router's
 * model list. Not tried here on a real account.
 */

import { createHash } from 'node:crypto';
import { AccountProvider } from '@/core/account-provider/provider';
import { jwtClaims } from '@/core/account-provider/oauth';
import type { AccountProviderSpec, PollAnswer } from '@/core/account-provider/types';
import { AGENT_RUN_PATH, askCursor } from './agent';

const WEBSITE = 'https://cursor.com';
const API = 'https://api2.cursor.sh';
export const AGENT_ENDPOINT = 'https://agent.api5.cursor.sh';
/** Cursor's current stable release and its commit, as its download API gives the two together. */
const CLIENT_VERSION = '3.36.4';
const CLIENT_COMMIT = '5bc9968f8fd296fb222e9752a5194c9ae05aa76c';

/** As long as the CLI waits for an approval: 150 polls, the first after a second, each a fifth longer, up to ten. */
const SIGN_IN_SECONDS = Math.round(Array.from({ length: 150 }, (_, attempt) => Math.min(1000 * 1.2 ** attempt, 10_000)).reduce((sum, wait) => sum + wait, 0) / 1000);

const base64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const sha256Hex = (text: string) => createHash('sha256').update(text).digest('hex');

/** A name-based UUID (v5) in the DNS namespace, as 9router derives Cursor's session id from the token. */
function uuidV5(name: string): string {
  const namespace = Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex');
  const hash = createHash('sha1').update(namespace).update(name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The `x-cursor-checksum` header: the time, scrambled as 9router scrambles it, then the machine id. Byte for byte as
 * 9router's JavaScript computes it, where `>> 40` and `>> 32` shift by 8 and by 0 (a shift's count is taken modulo 32),
 * so its first two bytes repeat the last two: what 9router sends, and what Cursor has been taking from it.
 */
export function cursorChecksum(machineId: string, now = Date.now()): string {
  const stamp = Math.floor(now / 1_000_000);
  const bytes = new Uint8Array([(stamp >> 8) & 0xff, stamp & 0xff, (stamp >> 24) & 0xff, (stamp >> 16) & 0xff, (stamp >> 8) & 0xff, stamp & 0xff]);
  let key = 165;
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = ((bytes[i] ^ key) + (i % 256)) & 0xff;
    key = bytes[i];
  }
  return `${base64Url(bytes)}${machineId}`;
}

/** The headers 9router sends with a turn. */
export function cursorHeaders(accessToken: string): Record<string, string> {
  const machineId = sha256Hex(`${accessToken}machineId`);
  return {
    authorization: `Bearer ${accessToken}`,
    'connect-accept-encoding': 'gzip',
    'connect-protocol-version': '1',
    'content-type': 'application/connect+proto',
    'user-agent': 'connect-es/1.6.1',
    'x-amzn-trace-id': `Root=${crypto.randomUUID()}`,
    'x-client-key': sha256Hex(accessToken),
    'x-cursor-checksum': cursorChecksum(machineId),
    'x-cursor-client-version': CLIENT_VERSION,
    'x-cursor-client-commit': CLIENT_COMMIT,
    'x-cursor-client-type': 'ide',
    'x-cursor-client-os': process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux',
    'x-cursor-client-arch': process.arch === 'arm64' ? 'aarch64' : 'x64',
    'x-cursor-client-device-type': 'desktop',
    'x-cursor-config-version': crypto.randomUUID(),
    'x-cursor-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    'x-ghost-mode': 'true',
    'x-request-id': crypto.randomUUID(),
    'x-session-id': uuidV5(accessToken),
  };
}

export function cursorSpec(agentEndpoint = AGENT_ENDPOINT): AccountProviderSpec {
  return {
    id: 'cursor',
    displayName: 'Cursor',
    accountCopy: {
      label: 'Cursor',
      hint: 'A Cursor subscription, signed in as its CLI signs in',
      order: 10,
      button: 'Sign In with Cursor',
    },

    async startSignIn() {
      const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
      const challenge = base64Url(new Uint8Array(createHash('sha256').update(verifier).digest()));
      const uuid = crypto.randomUUID();
      const page = new URL('/loginDeepControl', WEBSITE);
      page.search = new URLSearchParams({ challenge, uuid, mode: 'login', redirectTarget: 'cli', supportsSelectedTeamLogin: 'true' }).toString();
      return {
        device: { device_code: uuid, verification_uri: page.toString(), verification_uri_complete: page.toString(), expires_in: SIGN_IN_SECONDS, interval: 1 },
        state: { verifier },
      };
    },

    async pollSignIn(uuid, state): Promise<PollAnswer> {
      const query = new URLSearchParams({ uuid, verifier: String(state.verifier) });
      const response = await fetch(`${API}/auth/poll?${query}`, { headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15_000) });
      // Not yet approved.
      if (response.status === 404) return { pending: true };
      if (!response.ok) return response.status >= 500 ? { pending: true } : { failed: `Cursor's sign-in answered HTTP ${response.status}.` };
      const body: any = await response.json().catch(() => null);
      if (typeof body?.accessToken !== 'string' || typeof body?.refreshToken !== 'string') return { failed: 'Cursor answered without a token.' };
      if ((body.token_type ?? body.tokenType) === 'DPoP' || body.refreshToken.startsWith('session_rt_')) {
        return { failed: 'Cursor answered with a key-bound sign-in, whose key this gateway does not hold.' };
      }
      return { tokens: { accessToken: body.accessToken, refreshToken: body.refreshToken } };
    },

    async identify(tokens) {
      const claims = jwtClaims(tokens.accessToken) ?? {};
      if (typeof claims.sub !== 'string' || !claims.sub) throw new Error('Cursor did not say which account signed in.');
      return { id: claims.sub, email: typeof claims.email === 'string' ? claims.email : undefined };
    },

    dialect: 'openai',

    transport(account, body, ctx) {
      return askCursor({ url: `${agentEndpoint}${AGENT_RUN_PATH}`, headers: cursorHeaders(account.accessToken), body, model: ctx.modelId, stream: ctx.stream, signal: ctx.signal, idleMs: ctx.timeoutMs });
    },

    // 9router's list (`open-sse/providers/registry/cursor.js`), but its "default", which it resolves through a model
    // catalog this provider does not read.
    models: [
      { id: 'claude-4.5-opus-high-thinking', displayName: 'Claude 4.5 Opus High Thinking' },
      { id: 'claude-4.5-opus-high', displayName: 'Claude 4.5 Opus High' },
      { id: 'claude-4.5-sonnet-thinking', displayName: 'Claude 4.5 Sonnet Thinking' },
      { id: 'claude-4.5-sonnet', displayName: 'Claude 4.5 Sonnet' },
      { id: 'claude-4.5-haiku', displayName: 'Claude 4.5 Haiku' },
      { id: 'claude-4.5-opus', displayName: 'Claude 4.5 Opus' },
      { id: 'gpt-5.2-codex', displayName: 'GPT 5.2 Codex' },
      { id: 'claude-4.6-opus-max', displayName: 'Claude 4.6 Opus Max' },
      { id: 'claude-4.6-sonnet-medium-thinking', displayName: 'Claude 4.6 Sonnet Medium Thinking' },
      { id: 'kimi-k2.5', displayName: 'Kimi K2.5' },
      { id: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview' },
      { id: 'gpt-5.2', displayName: 'GPT 5.2' },
      { id: 'gpt-5.3-codex', displayName: 'GPT 5.3 Codex' },
    ],
  };
}

export class CursorProvider extends AccountProvider {
  constructor(poolFile?: string, agentEndpoint?: string) {
    super(cursorSpec(agentEndpoint), poolFile);
  }
}
