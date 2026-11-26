# Backlog

What Nougate may do next, put off until someone needs it. Each line says what, its size as an estimate, and what it
waits on. What a release takes in is decided in that release's plan.

## Providers

- **More coding plans signed in as their own tools sign in** (half a day to a day each, estimated; each when someone has
  its plan). Done as 9router does them (`decolua/9router`, MIT, `src/lib/oauth/providers/`, its copyright notice kept
  beside what is taken): Gemini CLI, Qoder, CodeBuddy, Windsurf, Trae, Zed, Cline, Kilo Code, GitLab Duo, Nous Portal,
  Muse Code, iFlow, Xiaomi MiMo. Each is a spec on the account kit (ARCHITECTURE §11). Grok, Kimi Code, Z.ai's GLM
  Coding Plan and MiniMax Code came with Nouride 0.8.49. A plan signed in outside its own tool may break its maker's
  terms, and the maker may close the account; each account put in is its owner's to risk.
- **The kit's providers' models read from their upstream** (half a day each, estimated; when an account shows a list).
  Grok Build's proxy answers `GET /models` (9router reads it); for Kimi Code, the GLM Coding Plan and MiniMax Code no
  list is known, so their lists are 9router's, written down.
- **A Cursor account, signed in and called as Cursor's CLI does** (2 to 4 days, estimated; waits on a Cursor account,
  to see what its server sends in a turn). Read from the CLI's installed program (`agent` 2026.11.22-e9042b2, in a
  Linux container, no account), 2026-11-27:
  - Sign-in, as `agent login` printed it: a verifier (32 random bytes, base64url), its challenge (base64url SHA-256)
    and a uuid; the person opens `https://cursor.com/loginDeepControl?challenge=…&uuid=…&mode=login&redirectTarget=cli&supportsSelectedTeamLogin=true`;
    the CLI polls `GET https://api2.cursor.sh/auth/poll?uuid=…&verifier=…`, a 404 while waiting (every 1 s, ×1.2, up
    to 10 s, 150 times), until it answers `{ accessToken, refreshToken }`. A second sign-in sits behind a server flag
    (`cli_dpop_login`): a login intent with a P-256 key's thumbprint, a short code, and tokens bound to that key
    (`session_rt_…`), every refresh signed with it. A fresh install used the first.
  - Fresh tokens: only the key-bound sign-in is refreshed, at `POST https://api2.cursor.sh/oauth/token` with
    `{ grant_type: "refresh_token", client_id: "cli", refresh_token }` (`shouldLogout: true` is the sign-in gone). A
    plain sign-in's token is used until the `exp` in it, then signed in again, unless an API key is set, which is
    exchanged at `/auth/exchange_user_api_key`. How long a token lasts is not known without an account.
  - Inference: Connect RPC over protobuf, `agent.v1.AgentService/Run` (a two-way stream) at api2.cursor.sh, or
    `RunSSE` with `aiserver.v1.BidiService/BidiAppend` for what the client sends; the models from
    `agent.v1.AgentService/GetUsableModels`. The client sends the run, its tools' answers, and keeps a key-value store
    the server reads and writes the conversation's blobs in; headers `Authorization: Bearer`,
    `x-cursor-client-type: cli`, `x-cursor-client-version`, `x-request-id`, `x-ghost-mode`, `x-cursor-timezone`.
    9router speaks the same `Run` (`open-sse/executors/cursor.js`, `utils/cursorProtobuf.js`, MIT, about 2,600 lines)
    and is what a build would adapt, with the CLI's sign-in in place of its imported desktop token. Reading the CLI
    may itself be against Cursor's terms, part of the risk above.
