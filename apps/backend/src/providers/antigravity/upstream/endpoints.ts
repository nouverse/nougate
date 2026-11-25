/**
 * The Google Cloud Code endpoints this provider talks to.
 *
 * Deliberately code, not config. These are not a preference — they are the
 * hosts that speak the exact wire format the mappers in
 * `providers/antigravity/mappers/` produce, in the order the retry logic in
 * `selectGoogleUrl` expects. Editing them from the dashboard could only ever
 * break a working gateway: a typo, a reordered list, or an emptied array all
 * fail at request time, on a screen that gives no way to tell you so.
 *
 * A different upstream that happens to be OpenAI- or Anthropic-shaped belongs in
 * a custom provider, which exists precisely so a URL can be set from the UI.
 */
export interface AntigravityEndpoints {
  sandbox: string[];
  cli: string[];
}

export const ANTIGRAVITY_ENDPOINTS: AntigravityEndpoints = {
  // Ordered by attempt: the first entry serves attempt 1, and a request that
  // keeps failing walks down the list.
  sandbox: [
    'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
    'https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
    'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:streamGenerateContent?alt=sse',
  ],
  cli: [
    'https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
    'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
  ],
};

/**
 * Each host the sandbox pool sends to, once, in its order. The hosts do not serve the same models:
 * on 2026-11-25 Gemini 4 Hydrogen was listed and answered on the two daily hosts only (the production
 * host answered it with a 429), and Gemini 2.5 Pro on the production host only (daily: 404). So each
 * is asked what it serves (`api/models.ts`), and a request goes to a host that listed its model.
 */
export const ANTIGRAVITY_HOSTS: readonly string[] = [
  ...new Set(ANTIGRAVITY_ENDPOINTS.sandbox.map((url) => new URL(url).origin)),
];

/** The host of an endpoint, as `ANTIGRAVITY_HOSTS` names it. */
export function hostOf(url: string): string {
  return new URL(url).origin;
}
