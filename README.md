# Agent Workspace

A chat workspace that runs real coding agents (Claude Code, OpenCode) inside isolated
[OpenSandbox](https://github.com/alibaba/OpenSandbox) containers through the AI SDK harness.

> **Status: backend checkpoint.** Sandboxes, credential containment, chats, streaming turns,
> stop, questions and recovery are implemented and tested. The real agent CLIs have run complete
> turns inside sandboxes against a **scripted local stand-in for the provider**. No request has
> been sent to a real model yet, and the workspace UI is not built.
> [CURRENT_STATE.md](CURRENT_STATE.md) lists exactly what is proven and what is not.

## Run it

Requirements: Docker (Compose v2), Node.js 24, pnpm 10.

```bash
pnpm install
pnpm dev
```

`pnpm dev` creates `.env` with generated local-only infrastructure secrets, builds the sandbox
runtime image, starts PostgreSQL, Redis and the OpenSandbox server, then runs the API
(`http://127.0.0.1:3001/api/health`) and the web app (`http://127.0.0.1:5173`).

The first run builds the sandbox image and pulls the runtime images, which takes a few minutes.
Later runs reuse them.

| Command | What it does |
|---|---|
| `pnpm dev` | Everything above |
| `pnpm infra:up` / `pnpm infra:down` | Infrastructure only |
| `pnpm lint` · `pnpm typecheck` · `pnpm test` · `pnpm build` | Offline checks |
| `pnpm test:backend` | The API against PostgreSQL and Redis with a scripted agent (needs `pnpm infra:up`) |
| `pnpm test:integration` | Real sandboxes and real agent CLIs against a scripted provider (needs `pnpm infra:up`, free host port 80) |
| `pnpm test:tls` | Credential injection over HTTPS; restarts the local OpenSandbox server (free host port 443) |
| `pnpm scan:secrets` | Redacted secret scan of staged changes (`--history` for all commits) |

Native Linux Docker: set `OPENSANDBOX_ENDPOINT_HOST` and `OPENSANDBOX_PUBLISH_HOST` in `.env` to
the `docker0` gateway address (usually `172.17.0.1`). This path has not been tested yet; the
verified platform is Docker Desktop on Windows.

## Provider keys and spending limits

Nothing is sent to a model provider until a key **and** a spending limit are set in the local
`.env` file (never in chat, never in a commit):

```
ANTHROPIC_API_KEY=            # Claude Code, and OpenCode with Claude models
OPENAI_API_KEY=               # OpenCode with OpenAI models
ANTHROPIC_SPEND_LIMIT_USD=0   # 0 means no turn may start for this provider
OPENAI_SPEND_LIMIT_USD=0
TURN_RESERVATION_USD=0.5      # reserved against the limit when a turn starts
MAX_TURN_SECONDS=600
MAX_ACTIVE_TURNS=2
```

The limits above are enforced by this application before a turn starts. They are accounting
based on what the agent reports, so also bound each key at the provider: a dedicated key on a
prepaid balance with automatic top-up off, or a project budget that is confirmed to block
requests and not merely alert. That is the only limit code running in a sandbox cannot get
around. See [DECISIONS.md](DECISIONS.md), choice 13.

## Architecture

```
Browser (React, Vite)
   │  /api
NestJS API ── PostgreSQL (users, chats, messages, turns and their cost)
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
- `apps/api/src/agents/catalog.ts` lists the allowed agent, provider and model combinations.
- `sandbox/` is the runtime image. Both agent bridges are installed at build time, so a sandbox
  needs no package-registry access when a chat starts.
- `docker-compose.yml` pins every image by tag and digest and binds every port to `127.0.0.1`.

Decisions, trade-offs and the security model are in [DECISIONS.md](DECISIONS.md).
How AI tools were used is in [AI_USAGE.md](AI_USAGE.md).

## Requirements covered

Must-haves from the brief:

| Area | Requirement | State |
|---|---|---|
| Sandboxes | One OpenSandbox sandbox per chat implementing the harness sandbox interface | Done and tested |
| Sandboxes | Follow-ups continue the same agent session | Tested with the real CLIs against a scripted provider, including across an API restart |
| Sandboxes | Sandbox status visible | Not started |
| Chats | Create, open, rename, delete; stored in PostgreSQL | API done and tested; no UI |
| Chats | Pick agent and model per chat | API done and tested (Claude Code, OpenCode; Anthropic, OpenAI); no UI |
| Agent turns | Stream text, reasoning, tool calls; stop; resume; questions | API done and tested offline; not yet run against a real model |
| Workspace | File tree, live preview, attachments | Preview port reachable from the host; no API or UI |

Stretch goal with groundwork in place: **keys never enter the sandbox** (verified with
synthetic credentials over HTTP and HTTPS, not yet with a real key).
