# Agent Workspace

A chat workspace that runs real coding agents (Claude Code, OpenCode) inside isolated
[OpenSandbox](https://github.com/alibaba/OpenSandbox) containers through the AI SDK harness.

> **Status: integration checkpoint.** The sandbox layer, credential containment and both agent
> bridges are implemented and verified against the real runtime. The chat product (UI, chats,
> streaming turns) is not built yet. [CURRENT_STATE.md](CURRENT_STATE.md) lists exactly what is
> proven and what is not.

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
| `pnpm test:integration` | Tests against the real OpenSandbox runtime (needs `pnpm infra:up`) |
| `pnpm scan:secrets` | Redacted secret scan of staged changes (`--history` for all commits) |

Native Linux Docker: set `OPENSANDBOX_ENDPOINT_HOST` and `OPENSANDBOX_PUBLISH_HOST` in `.env` to
the `docker0` gateway address (usually `172.17.0.1`). This path has not been tested yet; the
verified platform is Docker Desktop on Windows.

## Architecture

```
Browser (React, Vite)
   │  /api
NestJS API ── PostgreSQL (chats, messages, sandbox state)   [planned]
   │        └ Redis (resumable streams)                     [planned]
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
- `sandbox/` is the runtime image. Both agent bridges are installed at build time, so a sandbox
  needs no package-registry access when a chat starts.
- `docker-compose.yml` pins every image by tag and digest and binds every port to `127.0.0.1`.

Decisions, trade-offs and the security model are in [DECISIONS.md](DECISIONS.md).
How AI tools were used is in [AI_USAGE.md](AI_USAGE.md).

## Requirements covered

Must-haves from the brief:

| Area | Requirement | State |
|---|---|---|
| Sandboxes | One OpenSandbox sandbox per chat implementing the harness sandbox interface | Interface implemented and tested; not yet wired to chats |
| Sandboxes | Follow-ups continue the same agent session | Sandbox reattach and pause/resume tested; agent-session continuity needs a live model call |
| Sandboxes | Sandbox status visible | Not started |
| Chats | Create, open, rename, delete; stored in PostgreSQL | Not started |
| Chats | Pick agent and model per chat | Two adapters start through the harness; no UI |
| Agent turns | Stream text, reasoning, tool calls; stop; resume; questions | Not started |
| Workspace | File tree, live preview, attachments | Preview port reachable from the host; no UI |

Stretch goal with groundwork in place: **keys never enter the sandbox** (verified with a
synthetic credential, not yet with a real key).
