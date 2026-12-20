# Agent Workspace

A chat workspace that runs real coding agents (Claude Code, OpenCode) inside isolated
[OpenSandbox](https://github.com/alibaba/OpenSandbox) containers through the AI SDK harness.

> **Status: the workspace and its control center work end to end against a scripted provider.**
> Chats, streaming turns with reasoning and tool calls, stop, refresh recovery, agent questions,
> the file tree, the live preview, attachments, package installs and the admin screens run in
> the browser against the real API, real sandboxes and the real agent CLIs. The model itself is
> still a **scripted local stand-in**: no turn has run against a real provider, because that
> needs a key and an approved spending limit from the owner.
> [CURRENT_STATE.md](CURRENT_STATE.md) lists exactly what is proven and what is not.

![The workspace: chats, a turn with reasoning and tool calls, and the live preview](docs/screenshots/02-turn-with-tools-and-preview.png)

## Run it

Requirements: Docker (Compose v2), Node.js 24, pnpm 10.

```bash
pnpm install
pnpm dev
```

`pnpm dev` creates `.env` with generated local-only infrastructure secrets, builds the sandbox
and egress images, starts PostgreSQL, Redis, the OpenSandbox server and the read-only package
mirror, then runs the API (`http://127.0.0.1:3001/api/health`) and the web app.

Open **`http://localhost:5173`**. Use `localhost`, not `127.0.0.1`: previews of what an agent
builds are served on `127.0.0.1`, and keeping the app on a different host name is what keeps
its session cookie away from those pages. To send a message you need a provider key and a
spending limit in `.env` (next section); without them the app runs and says what is missing.

The first run builds the sandbox image and pulls the runtime images, which takes a few minutes.
Later runs reuse them.

| Command | What it does |
|---|---|
| `pnpm dev` | Everything above |
| `pnpm infra:up` / `pnpm infra:down` | Infrastructure only |
| `pnpm admin:create <e-mail>` | Creates an administrator for the control center, or resets its password. The password is typed at a hidden prompt |
| `pnpm lint` · `pnpm typecheck` · `pnpm test` · `pnpm build` | Offline checks |
| `pnpm test:backend` | The API against PostgreSQL and Redis with a scripted agent (needs `pnpm infra:up`) |
| `pnpm test:integration` | Real sandboxes and real agent CLIs against a scripted provider; one file installs a small package from the public npm registry through the mirror (needs `pnpm infra:up`, free host port 80) |
| `pnpm test:tls` | Credential injection over HTTPS; restarts the local OpenSandbox server (free host port 443) |
| `pnpm test:browser` | The web app in Chromium against the real API, real sandboxes and a scripted provider, with accessibility checks (needs `pnpm infra:up`, free host ports 80, 3901, 5273; first run: `pnpm --filter @incorta/web exec playwright install chromium`) |
| `pnpm scan:secrets` | Redacted secret scan of staged changes (`--history` for all commits) |

Native Linux Docker: set `OPENSANDBOX_ENDPOINT_HOST` and `OPENSANDBOX_PUBLISH_HOST` in `.env` to
the `docker0` gateway address (usually `172.17.0.1`). This path has not been tested yet; the
verified platform is Docker Desktop on Windows.

## Provider keys and spending limits

Nothing is sent to a model provider until a key **and** a spending limit are set in the local
`.env` file. Never paste a key into a chat, an issue or a commit.

**1. Create one dedicated key per provider, with a cap at the provider.** The limits in this
application are accounting (choice 11 in [DECISIONS.md](DECISIONS.md)); only the provider can
stop a key from spending.

- *Anthropic:* in the Console, create a **new workspace** for this project (limits on the
  default workspace are documented as not always applied), set its monthly **spend limit**
  to the test budget, and create the API key **in that workspace**. Prefer a prepaid balance
  with auto-reload off.
- *OpenAI:* create a **new project**, set its monthly budget and turn on **"Enforce a hard
  limit"** if the project offers it (without it the budget only alerts), and create a
  **restricted** key in that project with only the permission model requests need (the app
  uses `POST /v1/responses`; the exact permission name was not confirmed here). Prefer a
  prepaid balance with auto-recharge off.
- Both providers say enforcement is monthly and not instantaneous. Check that the limit shows
  as blocking, not as an alert, before putting the key in `.env`.

**2. Put the keys and limits in `.env`** (the file is ignored by Git and by every Docker build):

```
ANTHROPIC_API_KEY=            # Claude Code, and OpenCode with Claude models
OPENAI_API_KEY=               # OpenCode with OpenAI models
ANTHROPIC_SPEND_LIMIT_USD=0   # 0 means no turn may start for this provider
OPENAI_SPEND_LIMIT_USD=0
TURN_RESERVATION_USD=0.5      # reserved against the limit when a turn starts
MAX_TURN_SECONDS=600          # working time; waiting for an answer is not counted
MAX_ACTIVE_TURNS=2
```

Edit the file in an editor; do not `echo` a key on a command line. Restart `pnpm dev`. The
control center (Agents & Models) then shows each credential as *Present* or *Missing*; no
screen, log or API response shows a value.

**3. Revoke when done.** Delete the key at the provider after a test session. Stopping a turn,
its deadline, an emergency stop and an API restart each withdraw the credential from the
sandbox's broker, but the key itself stays valid until the provider revokes it.

An administrator can lower these limits in the control center but never raise them above what
`.env` says.

## Control center

Administrators only, in the same app at **`/admin`**. Create the first administrator on the
host with `pnpm admin:create you@example.com`, then sign in.

| Screen | What it holds |
|---|---|
| Overview | Turns, tokens and latency per model and per day; spending against each limit; running turns with a stop button |
| Agents & Models | Providers and their credential references (present or missing, never a value), which agent may run which model, the four profiles, and versioned instructions with restore |
| Playground | Try an agent, model and prompt version, and compare runs by outcome, time, tokens and cost |
| Limits & Security | Spending and execution limits, pause, emergency stop, and the audit log |

![Control center overview: budgets, the three money figures and tokens](docs/screenshots/13-admin-overview.png)

Three money figures are kept apart everywhere: the cost **estimated** from the tokens an agent
reported, the cost the **agent reported** itself, and what is **charged against the limit**
(never less than the reservation). None is a provider invoice.

## Architecture

```
Browser (React, Vite)
   │  /api
NestJS API ── PostgreSQL (users, chats, messages, attachments, turns and their charges)
   │        └ Redis (one replayable event stream per turn)
   │  OpenSandbox SDK                       trusted
───┼──────────────────────────────────────────────────
   │  HTTP / WebSocket on 127.0.0.1         untrusted
OpenSandbox container, one per chat
   ├─ harness bridge → agent CLI (Claude Code / OpenCode)
   ├─ /workspace, dev server on :8080 → live preview
   └─ egress sidecar: default deny, injects provider credentials on the wire
```

- `apps/api/src/sandbox/` is the heart of the task: the AI SDK harness sandbox interface
  (`HarnessV1NetworkSandboxSession`) implemented on OpenSandbox.
- `apps/api/src/turns/` is the one turn lifecycle: start, stream, stop, answer, record, recover.
- `apps/api/src/workspace/` serves sandbox status, the read-only file tree and attachments.
- `apps/api/src/agents/catalog.ts` lists the allowed agent, provider and model combinations.
- `apps/api/src/admin/` and `apps/api/src/settings/` are the control center: what an
  administrator may change, the usage queries and the audit log. `apps/api/src/auth/` holds
  sessions, sign-in and the two guards.
- `apps/web/src/features/` is the UI: `chats` (sidebar), `conversation` (`useChat` on a
  server-owned turn, AI Elements for messages, reasoning and tools), `workspace` (preview, files).
- `egress/` derives the credential-holding sidecar: two vulnerable packages replaced, unused
  tools removed, and a small addon that blanks keys in response bodies and caps injected requests.
- `registry/` is the read-only package mirror, the only thing a sandbox can reach besides its
  model provider.
- `sandbox/` is the runtime image. Both agent bridges are installed at build time, so a chat
  starts without fetching anything.
- `docker-compose.yml` pins every image by tag and digest and binds every port to `127.0.0.1`.

Decisions, trade-offs and the security model are in [DECISIONS.md](DECISIONS.md).
How AI tools were used is in [AI_USAGE.md](AI_USAGE.md).

## Requirements covered

Must-haves from the brief:

| Area | Requirement | State |
|---|---|---|
| Chats | Sidebar: create, open, rename, delete | Done; browser-tested |
| Chats | Stored in PostgreSQL; nothing lost on reload or restart | Done; tested (reload in the browser, restart at the API) |
| Chats | Pick agent and model per chat | Done (Claude Code; OpenCode with Anthropic or OpenAI models); browser-tested with both agents |
| Agent turns | Stream text, reasoning and tool calls with AI Elements | Done; browser-tested with the real Claude Code CLI and a scripted model |
| Agent turns | Stop ends the turn cleanly and keeps the partial answer | Done; browser-tested |
| Agent turns | A refresh mid-answer resumes the stream through Redis | Done; browser-tested, no repeated text |
| Agent turns | An agent question is shown and answering continues the turn | Done; browser-tested, including across a refresh |
| Sandboxes | One OpenSandbox sandbox per chat implementing the harness sandbox interface | Done; tested |
| Sandboxes | Follow-ups continue the same agent session | Done; tested, including across an API restart |
| Sandboxes | Sandbox status visible (starting, ready, error) | Done; "starting" and "ready" browser-tested on a real sandbox, "error" with a stubbed status response |
| Workspace | File tree with a read-only viewer | Done; browser-tested |
| Workspace | Live preview of the dev server | Done; browser-tested |
| Workspace | Attach an image or file to a message | Done; browser-tested with a text file and an image |

Not yet shown with a live model: everything above ran with the scripted provider.

Stretch goal with groundwork in place: **keys never enter the sandbox** (verified with
synthetic credentials over HTTP and HTTPS, not yet with a real key).

Numbers so far (this machine, scripted provider, method in CURRENT_STATE.md): a new sandbox
is ready in about 20 s; first output arrives about 30 s into a chat's first turn and 1 to 2 s
into later turns, before any model latency. Time to first token and cost per turn with a live
model are not measured.
