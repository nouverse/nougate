/** VS Code's current stable release, and the last one of its GitHub Copilot extension: the client every request names. */
const VSCODE_VERSION = '1.151.1';
const COPILOT_PLUGIN_VERSION = '1.388.0';
export const COPILOT_USER_AGENT = `GithubCopilot/${COPILOT_PLUGIN_VERSION}`;

export function getCopilotHeaders(sessionToken: string): Record<string, string> {
  return {
    'Authorization': `Bearer ${sessionToken}`,
    'Content-Type': 'application/json',
    'Editor-Version': `vscode/${VSCODE_VERSION}`,
    'Editor-Plugin-Version': `copilot/${COPILOT_PLUGIN_VERSION}`,
    'User-Agent': COPILOT_USER_AGENT,
    'Copilot-Integration-Id': 'vscode-chat',
    'Openai-Intent': 'conversation-panel',
    'Openai-Organization': 'github-copilot',
    'Accept': '*/*',
    'Accept-Encoding': 'gzip,deflate,br',
    'Connection': 'keep-alive',
  };
}
