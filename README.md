# Agent Workspace

A chat workspace that runs real coding agents (Claude Code, OpenCode and Codex) in isolated
[OpenSandbox](https://github.com/alibaba/OpenSandbox) containers through the AI SDK harness. Each chat
has its own sandbox, with its files, a live preview and an agent session that continues from one
message to the next.

![A turn with reasoning and tool calls, beside the live preview of the page the agent built](docs/screenshots/02-turn-with-tools-and-preview.png)

**Demonstration:** [incorta-demo.mo-abdelmonem.com](https://incorta-demo.mo-abdelmonem.com) has the film and a link to the
live application. The application is private; its access details are sent separately.

## Quick start

Requirements: Docker with Compose v2, Node.js 24, pnpm 10.

```bash
pnpm install
pnpm dev
# once, in a second terminal, when the API is up (the password is typed at a hidden prompt):
pnpm admin:create you@example.com
```

Open **http://localhost:5173** in Chrome or Edge and sign in with that account.

`pnpm dev` writes `.env` with secrets generated for your machine, builds the images, starts
PostgreSQL, Redis, the OpenSandbox server, the package mirror and an S3-compatible object store, and
runs the API and the web app. A clean Linux machine needed about two minutes for the infrastructure; on
Windows the first image builds took about five and a half minutes plus downloads. Later starts take
under a minute.

There is no anonymous use and no registration: the administrator creates the other accounts under
**Users** in the control center (`/admin`). `pnpm admin:create` also resets an administrator's password; there
is no other way to make or change an administrator.

### Add a provider key

Without a key the application runs, and refuses a message with the reason. Set one provider or both in
`.env`, then restart `pnpm dev`:

```
ANTHROPIC_API_KEY=            # Claude Code, and OpenCode with Claude models
OPENAI_API_KEY=               # Codex, and OpenCode with GPT models
ANTHROPIC_SPEND_LIMIT_USD=0   # 0 means that no turn may start with this provider
OPENAI_SPEND_LIMIT_USD=0
TURN_RESERVATION_USD=0.5      # held against the limit by each turn; 0.1 allows more turns
```

Use a dedicated key with a **blocking** spending limit at the provider, and switch automatic top-up off:

- **Anthropic:** a separate workspace with a monthly spend limit. Requests are refused once it is reached.
- **OpenAI:** a hard limit on the key itself (edit the key, "Monthly spend limit", "Set hard limit"), or on a separate
  project with "Enforce a hard limit" switched on. A spend alert only sends a notice; requests go on
  ([OpenAI's description](https://developers.openai.com/api/docs/guides/spend-limits)).

Enforcement can lag. OpenAI documents that recorded spending can pass a hard limit slightly; leave a margin at both. The
application's own limit is accounting: it stops new turns from starting, and does not cap what a provider
charges. A key can also be
stored, encrypted, in the control center (Providers & API Keys) without a restart; it then takes
precedence over the one in `.env`, and the limits stay in `.env`. Never put a key in a commit or on a command
line, and delete it at the provider when you are done: stopping a turn does not revoke it. A restricted OpenAI
key needs permission for `POST /v1/responses`.

Most other settings are described in [.env.example](.env.example); the full list is in
[app-config.ts](apps/api/src/config/app-config.ts). To change `CREDENTIAL_MASTER_KEY` without
losing stored keys, stop the API, move the old value to `CREDENTIAL_MASTER_KEY_PREVIOUS`, set the new one, run
`pnpm --filter @incorta/api credentials:rekey` and remove the `PREVIOUS` line.

### Five things to try

1. Claude Code with Claude Haiku 5.5: *"Create index.html, a small page with a table, and serve it on
   port 8080 in the background."* Watch the tool calls, the Files tab and the Preview tab.
2. Send a follow-up and refresh the browser while it answers. The answer goes on.
3. Ask for something long and press Stop. The part already written stays.
4. *"Use your question tool to ask me which colour to use: Blue or Green."* Answer in the page.
5. With both keys, change the agent and model in the same chat and ask about the earlier file.

To see the workspace work without any key, run `pnpm test:browser` (below): it drives real sandboxes and
the real agent programs with a scripted model.

`pnpm infra:down` stops the containers and keeps the data; `docker compose down --volumes` also deletes
it.

## Features

### Must-haves implemented

| Area | What works |
|---|---|
| Chats | Create, open, rename and delete in the sidebar. Stored in PostgreSQL. Agent and model are chosen per chat and can be changed between turns, across providers |
| Agent turns | Text, reasoning and tool calls stream into AI Elements. Stop keeps the partial answer. A refresh resumes the running answer from Redis. An agent's question is answered in the page |
| Sandboxes | One OpenSandbox sandbox per chat behind the AI SDK harness interface. Follow-ups continue the same agent session. The status is always visible |
| Workspace panel | File tree with a read-only viewer, live preview with hot reload, and file and image attachments; images are also sent to the model as images |

### Stretch goals implemented

| Goal | What works |
|---|---|
| Fast first reply | A pool of warm sandboxes, ready in about 0.1 s. First output in 1.6 to 4.8 s, by agent and model: see [Numbers](#numbers) |
| Keys never enter the sandbox | A sidecar outside the sandbox adds the provider key to the agent's requests |
| Idle stop, seamless resume | An idle sandbox is saved and stopped; the next message restores the files, and the agent's session where it can be used |
| Tokens and cost | Tokens and estimated cost per turn and per chat |
| "Worked for 1m 12s" | Active time per turn, without the time spent waiting for the user |
| More agents and models | Claude Code, OpenCode and Codex, with the models below |
| Operations view | A control center: usage and cost, running turns with emergency stop, sandbox inventory |
| Cloud-ready | [A design document for AWS and GCP](docs/DEPLOYMENT.md#13-aws-gcp-and-scaling): images, storage, secrets, scaling, and what a second API process needs |

### Beyond the assignment

Sign-in and users with spending limits, encrypted provider keys, models and profiles, routing with fallback, skills,
a playground and an audit log, all in the control center.

### Agents and models

| Agent | Models |
|---|---|
| Claude Code | Claude Sonnet 5.5, Claude Haiku 5.5 |
| OpenCode | Claude Sonnet 5.5, Claude Haiku 5.5, GPT-5.6 Sol, GPT-5.4 mini |
| Codex | GPT-5.6 Sol, GPT-5.4 mini |

Every pair in this table has completed a turn with its real provider. All three agents can ask the user a question
during a turn.

Each requirement of the assignment, with its implementation and evidence, is in
[docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).

**Settings** reach a provider only where the agent's adapter supports them: effort for all three agents, the
largest answer and the agent's own repeats for Claude Code only. An unsupported setting is refused, not dropped.

**Fallback** is off until an administrator lists a chain, which may cross agents and providers. It runs
only before anything was sent, or after a provider outage with evidence that the agent did nothing: no
output, and an unchanged workspace. Otherwise the turn ends and the user decides. The agent and model
that answered are always shown.

**Skills** are versioned bundles of text files and scripts that an administrator imports and approves
(`pnpm --filter @incorta/api skills:import <folder>`). Rules on the words of a message select them, and
their scripts run only inside the sandbox. This repository contains no skill, so a new installation has
none.

## Architecture

```
Browser (React, Vite, AI Elements)
   │  /api                         │  <capability>.preview.localhost:3002
NestJS API ─────────────────── preview gateway (same process, own listener)
   │   ├ PostgreSQL     users, chats, messages, turns, encrypted keys, snapshot records
   │   ├ Redis          one replayable event stream per turn, circuit-breaker state
   │   └ object store   saved workspaces and agent sessions
   │  OpenSandbox SDK                                                    trusted
───┼─────────────────────────────────────────────────────────────────────────────
   │  HTTP and WebSocket                                               untrusted
OpenSandbox container, one per chat
   ├─ harness bridge → agent CLI (Claude Code, OpenCode or Codex)
   ├─ /workspace, dev server on :8080 → live preview
   └─ egress sidecar (trusted): default deny, adds the provider key on the wire
```

A message starts a turn that the server owns. The API takes a waiting sandbox or creates one, stores the
provider credential in that sandbox's egress sidecar, and starts or rejoins the agent through the
harness. Events go to a Redis stream that the browser follows and can rejoin. PostgreSQL keeps the
record. When the turn ends, the credential is withdrawn.

Where to start reading:

| Path | What it is |
|---|---|
| [apps/api/src/turns/turns.service.ts](apps/api/src/turns/turns.service.ts) | The life of a turn: admission, streaming, stop, answers, recovery |
| [apps/api/src/sandbox/opensandbox-session.ts](apps/api/src/sandbox/opensandbox-session.ts) | The AI SDK harness sandbox interface on OpenSandbox |
| [egress/incorta_guard.py](egress/incorta_guard.py) | How a key is used without entering the sandbox |
| [apps/api/src/turns/provider-destination.ts](apps/api/src/turns/provider-destination.ts) | Where model requests may go; it refuses instead of defaulting |
| [apps/api/src/agents/catalog.ts](apps/api/src/agents/catalog.ts) | The allowed agents, models and prices |
| `apps/api/src/preview`, `apps/api/src/workspace` | Preview gateway; files, attachments and sandbox status |
| `apps/api/src/admin`, `auth`, `providers`, `skills` | Control center, sign-in, provider keys, skills |
| `apps/web/src/features` | The web app, by feature |
| `sandbox/`, `egress/`, `server/`, `docker-guard/`, `registry/` | The images: agent runtime, sidecar, OpenSandbox server, filter in front of Docker, package mirror |
| `deploy/` | Packaging for one Linux server |

The reasons behind this shape are in [DECISIONS.md](DECISIONS.md); the trust boundaries and controls are
in [docs/SECURITY.md](docs/SECURITY.md).

## Testing

| Command | What it runs | Needs |
|---|---|---|
| `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` | Static checks, unit tests, builds | Nothing |
| `pnpm test:backend` | The API on PostgreSQL and Redis with a scripted agent | `pnpm infra:up` |
| `pnpm test:integration` | Real sandboxes and agent CLIs, scripted provider | `pnpm infra:up`, free port 80 |
| `pnpm test:tls` | Key injection over HTTPS; restarts the local OpenSandbox server | `pnpm infra:up`, free port 443 |
| `pnpm test:browser` | The web app in Chromium on the same stack, with accessibility checks | `pnpm infra:up`; free ports 80, 3901, 5273; stop `pnpm dev` first |
| `pnpm test:https` | A preview page that attacks the application, on one domain over HTTPS, in Chromium | `pnpm infra:up`, free port 5443 |
| `pnpm test:proxy` | The deployed proxy: password, cookies, streaming, WebSockets | Docker, free port 18445 |
| `pnpm test:live` | The live checklist through the web app; scripted unless paid requests are switched on | See [docs/VALIDATION.md](docs/VALIDATION.md) |
| `pnpm bench` | The product's own share of a turn's time, scripted provider | `pnpm infra:up`, free port 80 |
| `pnpm scan:secrets` | Secret scan of staged changes, or of all commits with `--history` | Docker |

Install the test browser once with `pnpm --filter @incorta/web exec playwright install chromium`. On native
Linux the sandbox, TLS and browser suites also need `host.docker.internal` to resolve and ports 80 and 443
open to an ordinary user; the steps are in [linux.yml](.github/workflows/linux.yml).

**A scripted provider is a local stand-in for the model.** The automated suites never reach a real
provider. [CI](.github/workflows/ci.yml) runs lint, type checks, unit and backend tests, builds, a
dependency audit and a secret scan on each push. The [Linux workflow](.github/workflows/linux.yml),
started by hand, runs the sandbox, TLS and browser suites from a fresh clone. Results and the separate
validation with real providers are in [docs/VALIDATION.md](docs/VALIDATION.md).

## Numbers

| | Result | Kind |
|---|---|---|
| Sandbox ready, from the warm pool | 0.05 to 0.13 s; 1.7 to 2.2 s when a chat's files are moved in | Measured, real provider |
| Sandbox ready, none waiting | 5.9 to 8.5 s | Measured, real provider |
| First output, first turn: Codex, Claude Code, OpenCode | 1.6 to 1.8 s, 1.8 to 2.1 s, 3.8 to 4.8 s | Measured, real provider: medians by model, short prompt, 3 to 5 chats each |
| First output, follow-up: Codex, Claude Code, OpenCode | 0.9 to 1.9 s, 1.4 to 1.6 s, 0.8 to 2.5 s | Same series |
| First output of turns with real work | about 2 to 11 s, once 20 s after a package installation | Measured, real provider, single turns |
| First text, first turn, pooled: Codex, OpenCode, Claude Code | 0.9 s, 2.3 s, 1.3 s | Measured, **scripted** provider, median of 5 (OpenCode: 6) |
| Cost of a turn, Haiku 5.5 and GPT-5.4 mini | USD 0.001 to 0.033 | **Estimated** from token counts and list prices |
| Cost of a turn, Sonnet 5.5 and GPT-5.6 Sol | USD 0.001 to 0.07 | **Estimated** in the same way; the first turn costs most |

**Against the targets.** A waiting sandbox is ready well under the target of one second. The target of two seconds to the first
token on a first turn is met, by the median for a short prompt, with Codex and with Claude Code on Sonnet 5.5. Claude Code on
Haiku 5.5 (2.1 s) and OpenCode (3.8 to 4.8 s) are above it, as are most turns that begin with real work and those that have to
create a sandbox. Method, tokens and all figures: [docs/VALIDATION.md](docs/VALIDATION.md#performance).

## Scope and operational considerations

- **Deployment scope.** The project is packaged for one Linux server and a small group of users. One API process holds the
  running turns; [DEPLOYMENT.md, section 13](docs/DEPLOYMENT.md#13-aws-gcp-and-scaling) describes the steps to scale out.
- **Host isolation.** Sandboxes share the host's kernel, and the sandbox server controls all of them. Use a dedicated machine.
- **Provider spending.** Sandbox code never sees the provider key, but uses it through the sidecar during a turn, at a bounded
  rate. Displayed costs are estimates; the limit at the provider is the cap.
- **Continuity.** An agent resumes its own session after an idle stop. After a change of agent or model, a new session gets
  the files and the conversation as text, without the earlier tool history.
- **Platforms.** Tested in Chromium, on Windows with Docker Desktop and on Linux.

## Documents

| Document | Holds |
|---|---|
| [DECISIONS.md](DECISIONS.md) | Trade-offs, what was cut, what another week would bring |
| [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) | Each requirement, its implementation and its evidence |
| [docs/VALIDATION.md](docs/VALIDATION.md) | Test results, live-provider validation, measurements |
| [docs/SECURITY.md](docs/SECURITY.md) | Trust boundaries, isolation, access and spending controls, and how they were validated |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Runbook for one private Linux server; AWS, GCP and scaling |
| [AI_USAGE.md](AI_USAGE.md) | How AI tools were used |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | Licences of the copied components |
