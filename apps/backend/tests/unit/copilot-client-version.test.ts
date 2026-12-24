import { afterEach, describe, expect, it } from 'bun:test';
import { exchangeSessionToken, getGitHubProfile } from '@/providers/copilot/auth/token-exchange';
import { getCopilotHeaders } from '@/providers/copilot/upstream/headers';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('the client Copilot is asked as', () => {
  it('is one version of the extension on a turn, the token exchange and the profile', async () => {
    const sent: (string | null)[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(new Headers(init?.headers).get('user-agent'));
      return new Response('{}', { status: 401 });
    }) as unknown as typeof fetch;

    await exchangeSessionToken('token').catch(() => undefined);
    await getGitHubProfile('token').catch(() => undefined);

    const turn = getCopilotHeaders('token');
    expect(turn['User-Agent']).toBe('GithubCopilot/1.388.0');
    expect(turn['Editor-Plugin-Version']).toBe('copilot/1.388.0');
    expect(turn['Editor-Version']).toBe('vscode/1.151.1');
    expect(sent).toEqual(['GithubCopilot/1.388.0', 'GithubCopilot/1.388.0']);
  });
});
