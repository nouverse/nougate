/**
 * The OAuth pieces account providers share: a form POST, RFC 8628's device-code answers, PKCE, the refresh grant, and
 * a JWT's claims read without verifying it (the upstream verifies; Nougate only reads who the token is for).
 */

import { SignInGoneError, type PollAnswer, type TokenSet } from './types';

export interface FormAnswer {
  status: number;
  body: Record<string, any>;
}

/** A form-encoded POST and its JSON answer; a body that is not JSON comes back as `{ error }` naming the status. */
export async function postForm(url: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<FormAnswer> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...headers },
    body: new URLSearchParams(fields).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let body: Record<string, any>;
  try {
    const parsed = JSON.parse(text);
    body = parsed && typeof parsed === 'object' ? parsed : { error: `invalid_response (HTTP ${response.status})` };
  } catch {
    body = { error: `invalid_response (HTTP ${response.status})` };
  }
  return { status: response.status, body };
}

/** A token endpoint's answer, as RFC 8628 has it: waiting, refused for good, or the tokens. */
export function deviceTokenAnswer(body: Record<string, any>): PollAnswer {
  const error = typeof body.error === 'string' ? body.error : '';
  if (error === 'authorization_pending' || error === 'slow_down') return { pending: true };
  if (typeof body.access_token === 'string' && body.access_token) return { tokens: tokenSet(body) };
  if (error) {
    const said = typeof body.error_description === 'string' ? `: ${body.error_description}` : '';
    return { failed: error === 'expired_token' ? 'The code expired. Start the sign-in again.' : `${error}${said}` };
  }
  return { failed: 'The sign-in answered without a token.' };
}

/** An OAuth token answer's fields, in the kit's shape. */
export function tokenSet(body: Record<string, any>): TokenSet {
  const expiresIn = Number(body.expires_in);
  return {
    accessToken: String(body.access_token),
    ...(typeof body.refresh_token === 'string' && body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresIn } : {}),
    ...(typeof body.id_token === 'string' && body.id_token ? { idToken: body.id_token } : {}),
  };
}

/**
 * The refresh grant. An `invalid_grant` is the sign-in gone (a refresh token revoked, spent or expired) and is thrown as
 * `SignInGoneError`; anything else is thrown as a plain failure, which a later request may try again.
 */
export async function refreshGrant(url: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<TokenSet> {
  const { status, body } = await postForm(url, { grant_type: 'refresh_token', ...fields }, headers);
  if (body.error === 'invalid_grant') throw new SignInGoneError(String(body.error_description ?? 'the refresh token was refused'));
  if (status < 200 || status >= 300 || typeof body.access_token !== 'string' || !body.access_token) {
    throw new Error(`refresh failed (HTTP ${status}): ${String(body.error ?? '').slice(0, 120)}`);
  }
  const tokens = tokenSet(body);
  // An upstream that rotates refresh tokens hands back a new one; one that omits it keeps the old.
  return { ...tokens, refreshToken: tokens.refreshToken ?? fields.refresh_token };
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A PKCE pair for S256. */
export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

/** A JWT's claims, unverified; null when the token is not a JWT. */
export function jwtClaims(token: string | undefined): Record<string, any> | null {
  const part = token?.split('.')[1];
  if (!part) return null;
  try {
    const claims = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return claims && typeof claims === 'object' ? claims : null;
  } catch {
    return null;
  }
}

/** Seconds from now to an absolute time given in seconds or milliseconds; null when it is not one in the future. */
export function secondsUntil(at: unknown): number | null {
  const raw = Number(at);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const ms = raw > 1e12 ? raw : raw * 1000;
  const seconds = Math.floor((ms - Date.now()) / 1000);
  return seconds > 0 ? seconds : null;
}
