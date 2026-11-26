# Backlog

What Nougate may do next, put off until someone needs it. Each line says what, its size as an estimate, and what it
waits on. What a release takes in is decided in that release's plan.

## Providers

- **More coding plans signed in as their own tools sign in** (half a day to a day each, estimated; each when someone has
  its plan). Done as 9router does them (`decolua/9router`, MIT, `src/lib/oauth/providers/`, its copyright notice kept
  beside what is taken): Gemini CLI, Qoder, CodeBuddy, Windsurf, Trae, Zed, Cline, Kilo Code, GitLab Duo, Nous Portal,
  Muse Code, iFlow, Xiaomi MiMo. Each is a spec on the account kit (ARCHITECTURE §11). Grok, Kimi Code, Z.ai's GLM
  Coding Plan, MiniMax Code and Cursor came with Nouride 0.8.49. A plan signed in outside its own tool may break its maker's
  terms, and the maker may close the account; each account put in is its owner's to risk.
- **The kit's providers' models read from their upstream** (half a day each, estimated; when an account shows a list).
  Grok Build's proxy answers `GET /models` and Cursor `agent.v1.AgentService/GetUsableModels` (9router reads both);
  for Kimi Code, the GLM Coding Plan and MiniMax Code no list is known, so their lists are 9router's, written down.
- **Cursor, past what 9router does** (half a day each, estimated; each when a Cursor account shows it is needed).
  Cursor came with Nouride 0.8.49: signed in as its CLI signs in (read from `agent` 2026.11.22-e9042b2 in a Linux
  container, no account), called as 9router calls it. Taken on 9router's word, untried: `agent.v1.AgentService/Run` at
  agent.api5.cursor.sh, the run request's fields, the answers to the server's questions, the IDE's headers (client
  type `ide`, version 3.12.17, a machine id derived from the token), and the model list. Read from Connect's own
  protocol, not 9router: a refusal in the stream's end message, read as Connect's HTTP status for its code; what words
  Cursor puts there for an expired token or a spent plan is not known. Left out, as 9router has them apart: the live
  model list (`agent.v1.AgentService/GetUsableModels`, and with it "default"), the plan's use
  (`aiserver.v1.DashboardService/GetCurrentPeriodUsage`), a retry of an empty turn with only the last messages, and
  images (9router sends them on another service). The CLI's key-bound sign-in (behind a server flag, its tokens and
  every refresh signed with a P-256 key, refreshed at `api2.cursor.sh/oauth/token` with `client_id: "cli"`) is
  refused when Cursor answers with one: a plain sign-in, which the CLI does not renew, is used until it ends, and its
  end is said on the account. Reading the CLI may itself be against Cursor's terms, part of the risk above.
