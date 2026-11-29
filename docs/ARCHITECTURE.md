# Nougate Architecture

How the gateway is put together, and why. For task-level guidance when editing it,
see the `nougate-contributing` skill in `../.claude/skills/`.

Nougate is provider-agnostic by construction: the core never knows a provider's name.
Behaviour that differs per provider is expressed as an **optional method on the
`IProvider` contract**, and callers test for the method rather than the id. Adding a
provider is adding a directory; adding a provider *feature* is implementing one more
method.

---

## 1. Planes

**Data plane** — translates client protocol to upstream, resolves the model, picks an
account, streams the response back.

**Control plane** — dashboard, admin API, auth, metrics, SSE event stream.

```mermaid
graph TD
    Client[CLI tools / IDEs / SDKs] -->|OpenAI or Anthropic protocol| Ingress[Bun.serve → handleRequest]

    subgraph DataPlane["Data plane (provider-agnostic)"]
        Ingress --> MW[middleware: CORS, path normalise, log]
        MW --> Guard[dashboard auth guard]
        Guard --> Find[findHandler by path + method]
        Find --> KeyAuth[gateway API key check<br/>or dashboard session]
        KeyAuth --> Resolve[resolveModel 'provider:model' or bare]
        Resolve --> Route[routeCandidates → ordered providers]
        Route --> Proto[protocol handler: openai / anthropic]
        Proto --> Fail[executeWithFailover]
    end

    subgraph Providers["Providers (isolated plugins)"]
        Fail -->|execute| AG[Antigravity]
        Fail -->|execute| CX[Codex]
        Fail -->|execute| CC[Claude Code]
        Fail -->|execute| CP[Copilot]
        Fail -->|execute| CU[CustomProvider × N]
    end

    AG --> Google[Google Cloud Code Assist]
    CX --> OpenAI[chatgpt.com Codex Responses API]
    CC --> Anthropic[api.anthropic.com Messages API]
    CP --> GitHub[GitHub Copilot API]
    CU --> Any[Any OpenAI/Anthropic-compatible endpoint]

    subgraph Control["Control plane"]
        Admin[router/admin, metrics, api-keys,<br/>custom-providers, users, auth]
        DB[(SQLite / Postgres via Drizzle)]
        Bus[adminEventBus]
        Admin <--> DB
        Bus -->|SSE /api/sse| Dash[React dashboard]
        Dash <--> Admin
    end

    Proto -.->|token usage, cost| DB
    AG -.->|cooldowns, status| Bus
    CU -.->|updates| Bus
```

---

## 2. Request pipeline

`router/index.ts :: handleRequest` is the single entry point. In order:

1. **Normalise + log** the path; answer CORS preflight.
2. **`handleAuthRoute`** — `/api/auth/*` runs first and returns directly, bypassing
   the CORS wrapper so its `Set-Cookie` headers survive intact.
3. **`enforceDashboardAuth`** — everything except the proxy routes, `/oauth/start`,
   `/oauth-callback` and the frontend assets requires a dashboard session. A user
   flagged `mustChangePassword` can reach only `/api/auth/{me,logout,profile}`.
4. **`findHandler(path, method)`** — if a protocol handler claims the path, this is a
   proxy request:
   - **Gateway API key** check — returning a 401 shaped for the protocol the client is
     speaking. A dashboard session plus an `x-nougate-api-key-id` header is accepted in
     its place, which is how the Playground calls the proxy: keys are stored hashed, so
     nothing can hand a signed-in operator the secret back. The session authorises; the
     header only names the key to bill.
   - **Preview body** — the body is cloned and parsed only to read `model`, so
     routing can happen before the handler consumes the stream.
   - **Client id** — `x-client-id` header → `client_id` query → the API key's name →
     `unknown`. A named key therefore gives per-machine cost attribution for free.
   - **`resolveModel`** splits `provider:model`. A prefix is an instruction: it resolves
     to that provider or to nothing. A **bare** model instead fans out — see below.
   - The handler receives a `RequestContext` and returns a `Response`.
5. **`handleAdminRoute`** — admin API, OAuth routes, SSE, and the frontend SPA.
6. Otherwise 404.

### Routing a bare model

`core/smart-routing.ts` answers "who can serve this?" and `executeWithFailover` in
`core/provider-execute.ts` answers "what if they cannot?".

`routeCandidates` returns an ordered list. A prefixed model yields exactly one entry or
none. A bare model yields every provider that **declares** the model and holds at least
one account, in registration order — the sequence in `boot.ts`, which is also the order
the dashboard sidebar shows, so an operator can predict where a request goes.

> Discovery reads `listModelIds()`, never `getSpec()`. A custom provider with
> `bypassModelValidation` answers `getSpec()` for *any* model id, so asking it that way
> gets a yes every time and every bare request lands there regardless of what it serves.

Custom providers need no wiring to take part: they are registry entries, so they are
discovered like anything else, and because `initCustomProviders()` runs last they sort after
the built-ins — a fallback rather than a replacement. Disabling one unregisters it, which
removes it from routing without a restart.

Failover then walks the list. Two rules make it safe:

- **Only before the first byte.** While `executeWithFailover` runs, the handler still
  holds the `Response` and has not returned it, so nothing has reached the client — which
  is what makes discarding a 429 and trying the next provider legitimate even for a
  stream. After it returns, that stops being true. No retry may be added downstream of it.
- **Only failures another provider could fix.** A 400, 413 or 422 is the request being
  wrong, and every provider refuses the identical body — the search stops and the caller
  sees the real reason instead of "all providers failed". A spent quota, dead credentials
  or an unreachable upstream moves on.

Providers disagree about how they give up: most throw, Antigravity returns a 429 with an
`attempts` array. Both are read through the status, because only checking for a throw left
a healthy provider unused while the caller was told the quota was gone.

Whatever it returns says who served it, the same way for every provider: `x-nougate-provider`,
`x-nougate-model` (the model as that provider names it), `x-nougate-attempts` (providers tried,
the one that served included) and `x-nougate-tried` (which, in order). When none answered — each
threw — it throws a `FailoverError` naming the providers tried around the last one's error, and
both protocol handlers answer with that error and the two headers. Set here and nowhere else, on
the one path every protocol takes, so no provider can forget them; the headers are reframed as they are copied, because a provider
may hand back the upstream's own response, whose encoding its body no longer has. A client keeping
its own accounting reads them — Nouride's `llm_usage` splits its calls by what actually ran.

---

## 3. The contracts

All in `core/interfaces.ts`.

### `IProvider`

```ts
export interface IProvider {
  readonly id: string;            // lowercase; becomes the model prefix
  readonly displayName: string;

  init(): Promise<void>;
  getBestAccount(options: AccountRequestOptions): Promise<IAccount | null>;
  updateAccountUsage(accountId: string, success: boolean, meta): Promise<void>;
  getAccounts(): IAccount[];
  getModelRegistry(): IModelRegistry;
  getSupportedModels(): string[];
  execute(params: ProviderExecuteParams): Promise<Response>;

  // Capabilities — declaring one turns the matching dashboard feature on.
  readonly accountFlow?: 'oauth-redirect' | 'device-code' | 'api-key';
  getQuotas?(): Promise<IProviderQuota[]>;
  getStrategy?(): string;
  setStrategy?(strategy: string): Promise<void>;
  getConfig?(): any;
  updateConfig?(updates: any): Promise<any>;
  addAccount?(body: any): Promise<any>;
  removeAccount?(accountId: string): Promise<void>;
  resetAccount?(accountId: string): Promise<void>;
  resetAllAccounts?(): Promise<void>;
  markAccountCooldown?(accountId: string, pool: string, duration?: string): Promise<void>;
  getCooldowns?(): Record<string, number>;
  handleAccountAction?(accountId: string, action: string, payload?: any): Promise<any>;
}
```

### Capabilities, not names

The rule the whole design rests on. `/api/providers/:id` computes:

```ts
const supportsQuota = typeof p.getQuotas === "function";
return { …, capabilities: { quota: supportsQuota, accountFlow: p.accountFlow ?? null }, quotas };
```

`accountFlow` works the same way and selects which add-account form to render.

The dashboard shows its **Quota** tab from `capabilities.quota` — never from the
provider id, and never from whether data happens to have loaded. Antigravity keeps
the tab while its accounts are still verifying, and shows an explanatory empty state
inside it; Copilot gained the same tab by implementing one method, with zero changes
to the router or the UI.

`IProviderQuota` is the normalised shape every provider reports:

```ts
interface IProviderQuota {
  id: string; label: string; remainingFraction: number;
  unlimited?: boolean; used?: string; limit?: string; unit?: string;
  resetIn?: string; modelIds?: string[];
}
```

Antigravity counts per-model rolling windows and averages them across its account
pool. Copilot counts monthly per-entitlement allowances (chat / completions /
premium interactions) per seat. Neither shape reaches the dashboard — only
`IProviderQuota` does.

### `IProtocolHandler`

```ts
interface IProtocolHandler {
  readonly protocol: ProtocolId;   // 'openai' | 'anthropic' | …
  readonly paths: string[];
  readonly methods: string[];
  handle(ctx: RequestContext): Promise<Response>;
}
```

Registered in `core/registry.ts` the same way providers are, so the router matches
paths without a table of its own.

### Model namespacing

Clients address every model as `provider:model-id`. `core/model-resolver.ts` parses
it; `getModelRegistry().getSpec()` resolves it to an `IModelSpec` carrying
`maxOutputTokens`, thinking mode, pool, timeout and optional per-1M prices.

**A list decides what is offered, not what may be asked for.** A built-in provider answers
`getSpec()` for an id its list does not show with a default spec, so a prefixed id is still sent and
the upstream's own answer decides: an install may have an agent pinned to an id its plan is served
though one account's list lacks it. A refusal comes back as the error the upstream gave, and costs no
account its health (§5). A bare id is routed only by the lists (`listModelIds()`, below). Antigravity
answers an id every account's list lacks with a 404 before asking, since Google answers such a model
with "no longer available" as a 200 reply. A custom provider passes an unknown id through only with
`bypassModelValidation` on.

**A provider's models are the ones its upstream lists.** No model id is written into the code: a
written list goes stale the day an upstream adds a model. Each provider asks its upstream
(`core/live-models.ts`) at start, after an account is added, and every six hours, on one unref'd timer
each whose body cannot throw, since a host's process is the gateway's. Each answer replaces the list
whole; the last good one is kept in `data/providers/<id>/models.json`, written atomically, and read
back at start before boot goes on, so a restart or an outage never empties a picker. A failed fetch
keeps the last list, and so does an answer listing nothing once there is a list to lose. Lookups read
memory; nothing on the request path waits on the network. The providers on the account kit are the
exception, until a list of theirs is known (§11).

Accounts on different plans are offered different models, so every account is asked, one after
another (at most twenty), and the list is the union; an account that cannot answer keeps what its last
answer listed, and only when none answers does the last list stay. Each account's own list is kept
beside the union, and decides where a request goes (§5).

What each offers is its own rule, read from its upstream's fields: Codex what its CLI's picker shows;
Claude Code every listed model, a dated snapshot reachable by its undated id; Copilot the chat models
its picker shows, policy not disabled, that it serves on `/chat/completions`; Kiro its catalogue,
under the catalogue's spelling; Antigravity the union of its accounts' lists on each of Google's hosts,
with the hosts that listed each model, asked as Antigravity's desktop app (Google lists the IDE fewer:
on 2026-11-30 one Gemini 4 model where the app was listed Hydrogen at four levels), without the models
the reply marks internal or not in the account's plan (`disabled`), one it names nothing named from its
id (`gemini-4-hydrogen-sonar`), one id per display name, a `-tiered` model at its level ids.

What an upstream does not state stays, keyed by what it is about — never as a list of which models
exist, and a fact table names a model only to say something about it: the Claude models that accept
sampling parameters, the Kiro families that take thinking variants, a default output limit named as a
default. Specs carry no price; cost resolves through the price book by family (§8). An operator's
override file is laid over the upstream's spec of the model it names, or makes a model of its own.

**A Google request is shaped by the facts on the spec.** Antigravity serves Claude, Gemini and GPT-OSS
through one Gemini-shaped request, and they do not take it alike. `fetchAvailableModels` states each
model's maker, whether it thinks by level, the file types it takes and its limits; the spec carries
them, and `providers/antigravity/config/shape.ts` decides from them the call ids, thought signatures,
validated tool calls, endpoint and headers a request gets. Nothing reads the model's name for that,
so a `gemini-4-*` or a Claude named some new way is shaped right with no code change. Only a model
Google did not list (an override, or an id asked for by name) is read off its id, the one thing known.

---

## 4. Protocol translation

Client protocol and upstream API style are independent, so all four combinations
must work. The shared mappers live in `core/mappers/` and are used by every provider:

| Client | Upstream | Mapper |
|---|---|---|
| Anthropic | OpenAI | `anthropic-to-openai.ts` |
| OpenAI | Anthropic | `openai-to-anthropic.ts` |
| OpenAI | OpenAI | `openai-passthrough.ts` (sanitising only) |
| Anthropic | Anthropic | passthrough with model swap |

OpenAI's *Responses* API is the third upstream dialect, beside the others in `core/mappers/`:
`openai-to-responses.ts` flattens `messages` into `input` (an assistant turn's `tool_calls`
become sibling `function_call` items) and `responses-stream.ts` turns the Responses event
stream back into Chat Completions chunks. An Anthropic client reaches it by composition —
translated to Chat Completions first by the shared mapper, and back last — so there is one
Responses translation rather than two that would drift. Codex and Grok speak it.

`core/mappers/dialect.ts` is the whole table in two calls: `bodyForUpstream(protocol, dialect, …)`
and `answerForClient(protocol, dialect, response, …)`, streamed or whole. The custom providers
and every provider on the account kit (§11) use it, so a dialect is translated one way only.

A provider whose upstream speaks none of the three supplies its own mappers under
`providers/<id>/mappers/`: **Antigravity**, for Google's Cloud Code Assist protocol.

> A native `/codex/v1/responses` route is still to come: `ProtocolId` already carries
> `'codex'`, and a client that speaks Responses should not be translated to Chat
> Completions and back to reach an upstream that wanted Responses.

Streaming is transformed, never buffered: the upstream `ReadableStream` is piped
through a transformer that rewrites events and extracts usage as bytes pass.

```mermaid
sequenceDiagram
    autonumber
    actor Client
    participant R as handleRequest
    participant H as Protocol handler
    participant P as Provider
    participant U as Upstream

    Client->>R: POST /anthropic/v1/messages { model: "copilot:claude-opus-4.6" }
    R->>R: API key check → resolveModel → registry lookup
    R->>H: handle(ctx)
    H->>P: execute({ protocol: 'anthropic', body, modelSpec, ctx })
    P->>P: getBestAccount() → ensure token
    P->>U: POST /chat/completions (OpenAI style)
    U-->>P: SSE stream (OpenAI events)
    P-->>H: stream piped through openai→anthropic transformer
    H-->>Client: Anthropic SSE
    H->>H: record usage + cost (buffered, non-blocking)
```

---

## 5. Accounts and rotation

An account is whatever lets a provider make a call: an OAuth identity for Antigravity,
Codex or Claude Code, a GitHub token for Copilot, an API key for a custom provider. All
are `IAccount`, all carry a health score on the same 0–100 scale, cooldowns and a
last-used timestamp, and all render in the same dashboard views.

Selection: drop excluded ids, drop anything still cooling down, then highest health
score with least-recently-used as the tie-break. Strategy (`hybrid`, `sticky`,
`round-robin`, `least-used`, `random`) is global config; scoring weights and
penalties are too, so providers stay comparable.

**A conversation goes back to the account that answered it.** Claude Code and Codex ask the
account that answered a conversation last (`core/conversation-accounts.ts`, keyed by the
request's session id: who names the conversation, `user` or `metadata.user_id` or the client,
and the first block of its first message without its cache marker, so the id is the same from
its first request on) before their strategy, while that account can answer: an upstream's
prompt cache belongs to one account, and the least-recently-used tie-break alone sent each
request of a conversation to the next account, which wrote the conversation's prefix into
its own cache instead of reading it. Cooling, invalidated, removed or already tried this
request, the account gives the conversation up to whichever answers instead. Kept in
memory for an hour after the last answer, at most ten thousand conversations.

**Every account is offered the models its own list has.** Codex, Claude Code, Copilot and Kiro send
a request for a model to an account whose last list has it, or to one with no list yet; only a model
no account's list has — an id asked for by name — may go to any account, and the upstream's answer
decides. An account that answers it does not have the model (Codex's 400 `model_not_found`,
Anthropic's 404 `not_found_error`, Copilot's 400 `model_not_supported`, Kiro's 400
`INVALID_MODEL_ID`) hands the request to the next eligible account and loses nothing; that answer
reaches the client only once no account is left. Antigravity keeps its accounts' lists on the
accounts themselves, and adds a rule of host, below.

**An Antigravity account whose list lacks the model is passed over while another lists it.**
Google moves accounts to a new model generation one by one, and an account asked for a model
it does not list answers "no longer available" as a 200 reply, which reads as the model's
answer. Each account keeps the model ids its last readable `fetchAvailableModels` reply from
the first host listed (`availableModels`, refreshed with the quota), and while some account's
list has the model, selection skips one whose list lacks it, matched on the id Google knows it
by (`gemini-3.8-flash` is `gemini-3.8-flash-medium`). An account with no list yet stays
eligible. When no account's list has the model, every account may be asked, as with the other
providers, and Google's answer decides: Nougate refuses no model by its lists.

**An Antigravity request goes to a host that listed its model.** Google's hosts do not list
the same models: on 2026-11-25 Gemini 4 Hydrogen was on the two daily hosts only, Gemini 2.5
Pro on the production host only, and a host asked for a model it does not list answered a
404, or a 429 that would be read as the account's quota spent. So every host is asked for its
list, each model keeps the hosts that listed it, and the endpoint walk of a retry keeps to
those hosts. A model no list has walks every endpoint, as before.

Failure of one account is not failure of the request — the executor retries with the next
account before surfacing an error, and a bare model then falls through to the next
*provider* as well.

**What a failure is charged to matters.** A 4xx that is not 401 or 429 is the request's
fault: every credential on the same plan refuses the identical body, so it must not cost
the account any health. Getting that wrong took a healthy Codex credential from 100 to 0
in six requests for models the plan did not include, and left a red badge describing a
caller's typo.

---

## 6. Custom providers

`providers/custom/` is a single implementation instantiated many times, once per row
in `custom_providers`. It is the reference for "provider as data":

- The record carries id, display name, base URL, API style (`openai` | `anthropic`),
  extra headers and an enabled flag.
- What a service needs beyond a key is said by the record, never read from its id: an extra
  header whose value holds `{session}` is sent with the request's conversation id
  (`RequestContext.sessionId`) in its place, which is how a provider on OpenCode Go says
  `x-opencode-session`. The dashboard's known services fill that header into the form; the
  backend knows no service by name. A saved header's value is not sent to the dashboard
  (`visibleHeaders`), and a save that names a header without a value keeps the one stored.
- Keys are accounts, with rotation, health and cooldown.
- Models are rows, optionally auto-discovered from the upstream `/models` endpoint.
  Re-syncing adds new models and never overwrites hand-edited prices.
- `refresh()` re-reads the row, keys and specs into in-memory snapshots, because
  `IProvider`'s getters are synchronous while the store is async.
- Registered **last** in `boot.ts`, so a user-chosen id can never shadow a built-in.

---

## 7. Persistence

Two stores, chosen by what the data is.

**SQLite or Postgres** (Drizzle, selected by `DB_URL`) for anything queried or
aggregated: users, gateway API keys, custom providers and their keys and models,
per-request token usage, daily rollups.

**JSON files** for provider accounts and configs, so they stay inspectable and
hand-editable. Written atomically (temp + rename) and coalesced, because they hold
OAuth refresh tokens.

Everything lives under one directory — `/app/data` in Docker, `./data` locally —
resolved through `core/paths.ts`, never from `process.cwd()`. There are no fallback
locations and no seed copies inside the image.

The two Drizzle schemas (`schema/sqlite.ts`, `schema/pg.ts`) are the same tables
written twice, because Drizzle types tables per dialect. `tests/unit/schema-parity.test.ts`
fails the build if they drift in tables, columns, nullability, defaults or JS types.
Postgres deliberately stores epoch milliseconds as `bigint` and booleans as `0/1`, so
rows round-trip identically and no call site branches on the backend.

---

## 8. Metrics

Every proxied request is recorded: provider, model, protocol, client, gateway API
key, token counts, duration, status, and the tokens compression saved.

- **Non-blocking.** Rows buffer in memory and batch-insert on a timer, so a slow
  database cannot stall an in-flight stream.
- **Real usage where the upstream reports it**, estimated from payload size
  otherwise, and flagged as estimated when so.
- **Compression is attributed per engine.** `prepareRequestPayload` re-measures the
  payload between passes rather than once at each end, so RTK's and Headroom's
  contributions are stored separately as a JSON breakdown on the detail row. The
  parts always sum to the headline total, so the dashboard never shows savings that
  nothing claims. Rollups keep only the combined figure, and the API reports
  `available: false` for those windows instead of an empty split.
- **Cost is resolved, never guessed:** the model's own rate → the built-in price book
  matched on model family → an optional blanket rate (off by default) → otherwise
  **unpriced at $0**, badged in the dashboard. An invented rate is
  indistinguishable from a real one on a chart.
- **Retention:** hourly rollup into daily aggregates, then pruning — in that order, so
  the aggregate exists before its source is dropped. Detail rows are pruned at
  `detailRetentionDays` (14), rollups at `rollupRetentionDays` (90). The read side picks
  its table from the *same* `detailRetentionDays` (`core/metrics/retention.ts`), so the
  two cannot drift into keeping rows nothing reads. Rollups carry the API key, so key
  filtering works across the full 90 days.

---

### Prompt caching

Two halves, and only one of them is central.

**Reading** the cache is provider-agnostic. `core/usage-cache.ts` knows all three vocabularies —
Gemini's `cachedContentTokenCount`, OpenAI's `prompt_tokens_details.cached_tokens`, Anthropic's
`cache_read_input_tokens` — so every provider, including a custom one pointed at any of them, is
accounted for without writing code.

One trap lives here: the two families disagree about what the prompt count *means*. OpenAI and
Gemini report a total with the cached part as a subset; Anthropic reports the **remainder** and puts
the cached tokens beside it. `promptTokens()` adds them back, and without it a 2,830-token prompt was
logged as 6 and emitted as an OpenAI usage block whose `cached_tokens` exceeded its `prompt_tokens`.

**Causing** the cache is per upstream, because the upstreams differ:

| Upstream | What creates the cache |
|---|---|
| OpenAI, Codex, Copilot | Automatic. Nothing to send |
| Gemini / Antigravity | Implicit, provider-side |
| Anthropic, from an **OpenAI-shaped client** | Nougate marks the system block with `cache_control` once it passes `CACHE_BREAKPOINT_MIN_CHARS` — that dialect has no way to ask, so nobody else can |
| Anthropic, from an **Anthropic client** | The client's own breakpoints, passed through untouched |

Anthropic orders its cache prefix `tools → system → messages`, so a breakpoint on the system block
covers the tool schemas too — usually the larger half on an agent client.

---

## 9. Auth

Two independent systems, because the clients are different.

**Dashboard** — username + password in the database, argon2id hashes, stateless
HMAC-signed session cookies. Always on; there is no switch. The signed-in user is
re-read on every request, so deleting an account takes effect immediately.

**Proxy routes** — gateway API keys (`sk-nou-…`), SHA-256 hashed, shown once. Always
required: `/openai/v1/*` and `/anthropic/v1/*` reject unauthenticated requests in the
shape the client's protocol expects, and there is no config that relaxes it. An
instance with no keys serves nobody, which is the safe direction for something
reachable from the internet — "none configured" must never read as "none needed".
Verification is synchronous against an in-memory cache, refreshed on mutation.

CLI clients cannot hold a browser session, which is exactly why the two are separate.

---

## 10. Known gap: browser-redirect OAuth is not yet agnostic

`/oauth/start` and `/oauth-callback` in `router/admin.ts` are hardcoded to
Antigravity — they import `exchangeCode`, `getUserEmail` and `getProjectId` directly
and construct an `AntigravityAccount`. Copilot avoids the issue entirely by using a
device flow through `addAccount()`, which needs no global route.

A second redirect-OAuth provider requires generalising those two routes first:
optional `getOAuthStartUrl(baseUrl, state)` / `handleOAuthCallback(code, baseUrl)` on
`IProvider`, provider id carried in the OAuth `state` parameter (alongside a CSRF
nonce, which the current route lacks), and the Antigravity specifics moved into the
provider. Details in the `nougate-contributing` skill.

Prefer device flow or key-based auth where the upstream offers it. Every provider on the
account kit (§11) signs in by polling — an RFC 8628 device code, or Z.ai's sign-in page read
back with a token of Nougate's own — so none of them needs these routes.

---

## 11. Adding a provider, in short

### On the account kit

A provider a person signs in to with an account is written on `core/account-provider/`: an
`AccountProviderSpec` and `class XProvider extends AccountProvider`. Grok, Kimi Code, the GLM
Coding Plan, MiniMax Code and Cursor are; Antigravity, Codex, Claude Code, Copilot and Kiro came before
it and keep their own code. The spec says only what differs between services:

| Field | Says |
|---|---|
| `startSignIn()` / `pollSignIn(code, state)` | How a sign-in starts and is read back. `state` is what the poll needs (a PKCE verifier, a poll token, a device id) and is never kept on the account |
| `identify(tokens, extra)` | Who signed in: the account's id, email, name, and what to keep with it |
| `refresh?(account)` / `refreshLeadMs` | How a token is renewed, and how long before its end. Absent where the credential lives until the next sign-in |
| `dialect` / `call(account, body, ctx)` | Which dialect the upstream speaks (§4), and where a call goes with which headers; the body arrives translated, for the provider to shape |
| `transport(account, body, ctx)` | In place of `call`, where a call is not one HTTP request (Cursor's two-way HTTP/2 stream): the provider carries it and answers as the dialect's own HTTP answer would, status included |
| `planSpent?(status, body)` | A refusal the service words as its plan spent under a status other than 429 or 402 |
| `models` | The models, with their windows and output limits |
| `quotas?(account)` | What of the plan is left, in `IProviderQuota`'s shape (`core/account-provider/quota.ts`) |

The kit does the rest, the same way for each: the pool, its health scores and cooldowns (§5),
picked the healthiest first or each in turn (the provider's strategy), a token renewed before its
end and one renewal at a time per account (MiniMax spends a refresh token on use), a renewal that
fails for a moment leaving the still-good token in use and tried again 30 s later, a 401 renewed
and asked once more (unless another request renewed the token meanwhile), a 429, a 402 or a
spent plan resting the whole account and the next one asked, a 403 costing the account as a fatal
error and the next one asked, a Responses stream failing inside its 200 read before the account
is credited, a model one account lacks asked of the next, a model the provider does not list sent
with a default spec where validation is bypassed, a request's own 4xx handed back costing no
account anything, the dashboard's device-code screen, a pasted
token, the use read on the Quota tab, and, for a token that ends and cannot be renewed (its
end read from its own claims where the sign-in states none), "Sign-in ends in …" on that tab. `core/account-provider/oauth.ts` holds the OAuth
pieces they share (a form POST, RFC 8628's answers, the refresh grant, PKCE, a JWT's claims).

Its tests stand a service in with `tests/unit/fixtures/stand-in.ts`: `fetch` replaced for the
test, answering by routes in the service's own shapes, every call kept to be read back.

The kit's providers write their model list down, where the others ask their upstream (§3):
none of the five has a model list Nougate reads yet. A list endpoint, once known,
belongs in the kit as one more field.

### By hand

1. `apps/backend/src/providers/<id>/` — implement `IProvider`.
2. Credentials via device flow or API keys where possible (see the gap above).
3. Reuse `core/mappers/` unless the upstream speaks something exotic.
4. Provider-local settings in `data/providers/<id>/config.json`, never global config.
5. Optional capabilities — `getQuotas()`, `getConfig()`, `addAccount()` — light up
   dashboard features with no core changes.
6. Register in `boot.ts` before `initCustomProviders()`. Position in that list is display
   order and bare-model routing order; which provider is *default* is decided by id in
   `core/registry`, not by position.
7. Tests under `apps/backend/tests/unit/`.

Clients can then call `<id>:<model>` on either protocol, or the bare `<model>` to let the
gateway choose among every provider that declares it.
