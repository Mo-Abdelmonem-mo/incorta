# Agent Workspace

A chat workspace that runs real coding agents (Claude Code, OpenCode, Codex) inside isolated
[OpenSandbox](https://github.com/alibaba/OpenSandbox) containers through the AI SDK harness.

> **Status: the workspace and its control center work end to end against a scripted provider.**
> Chats, streaming turns with reasoning and tool calls, stop, refresh recovery, agent questions,
> the file tree, the live preview, attachments, package installs and the admin screens run in
> the browser against the real API, real sandboxes and the real agent CLIs. On 21 December 2026 the
> same flows were also run once with a **live Anthropic model**, with Claude Code and with
> OpenCode (13 turns, results in [docs/LIVE_VALIDATION.md](docs/LIVE_VALIDATION.md)). OpenAI
> has not been run live, so Codex and every OpenAI path are proven with the scripted provider
> only. The automated suites use a scripted local stand-in.
> [CURRENT_STATE.md](CURRENT_STATE.md) lists exactly what is proven and what is not.

![The workspace: chats, a turn with reasoning and tool calls, and the live preview](docs/screenshots/02-turn-with-tools-and-preview.png)

## Run it

Requirements: Docker (Compose v2), Node.js 24, pnpm 10.

```bash
pnpm install
pnpm dev
# once, in a second terminal, when the API is up:
pnpm admin:create you@example.com
```

`pnpm dev` creates `.env` with generated local-only infrastructure secrets, builds the sandbox
and egress images, starts PostgreSQL, Redis, the OpenSandbox server, the read-only package
mirror and an S3-compatible object store (MinIO) for saved workspaces, then runs the API
(`http://127.0.0.1:3001/api/health`) and the web app.

Open **`http://localhost:5173`** and sign in with that account. Everything is behind the
sign-in: there is no anonymous use and no registration. The administrator can use the
workspace directly and creates accounts for everyone else in the control center (Users).
Previews of what an agent builds are served by a separate listener of the API, at
`http://<random name>.preview.localhost:3002`: an origin of their own, so a page an agent wrote
never shares the app's cookie. Chromium-based browsers and Firefox resolve `*.localhost` to this machine by themselves; only
Chromium was tested, and Safari is known not to, so use Chrome or Edge for the preview. To send a message you need a provider key and a
spending limit in `.env` (next section); without them the app runs and says what is missing.

The first run builds the sandbox image and pulls the runtime images: the builds took about five
and a half minutes here from nothing, plus the downloads.
Later runs reuse them.

| Command | What it does |
|---|---|
| `pnpm dev` | Everything above |
| `pnpm infra:up` / `pnpm infra:down` | Infrastructure only |
| `pnpm admin:create <e-mail>` | Creates an administrator, or resets its password and re-enables it. The password is typed at a hidden prompt. The only way to make or change an administrator |
| `pnpm lint` · `pnpm typecheck` · `pnpm test` · `pnpm build` | Offline checks |
| `pnpm test:backend` | The API against PostgreSQL and Redis with a scripted agent (needs `pnpm infra:up`) |
| `pnpm test:integration` | Real sandboxes and real agent CLIs against a scripted provider; one file installs a small package from the public npm registry through the mirror (needs `pnpm infra:up`, free host port 80) |
| `pnpm test:tls` | Credential injection over HTTPS; restarts the local OpenSandbox server (free host port 443) |
| `pnpm test:browser` | The web app in Chromium against the real API, real sandboxes and a scripted provider, with accessibility checks (needs `pnpm infra:up`, free host ports 80, 3901, 5273; first run: `pnpm --filter @incorta/web exec playwright install chromium`) |
| `pnpm test:live` | The live-provider checklist, driven through the web app. Spends nothing unless explicitly switched to live mode; see [docs/LIVE_VALIDATION.md](docs/LIVE_VALIDATION.md) |
| `pnpm bench` | Where a turn's time goes: real sandboxes and agent CLIs, scripted provider, with and without the warm pool. Writes a record to [docs/evidence](docs/evidence). Never a measurement of a model (needs `pnpm infra:up`, free host port 80) |
| `pnpm --filter @incorta/api security-qa-server` | The API as a target for security testing: its own database, no provider key, spending limits 0, port 3101 |
| `pnpm scan:secrets` | Redacted secret scan of staged changes (`--history` for all commits) |

Native Linux Docker: set `OPENSANDBOX_ENDPOINT_HOST` and `OPENSANDBOX_PUBLISH_HOST` in `.env` to
the `docker0` gateway address (usually `172.17.0.1`). This path has not been tested yet; the
verified platform is Docker Desktop on Windows.

## Provider keys and spending limits

Nothing is sent to a model provider until a key **and** a spending limit are set in the local
`.env` file. Never paste a key into a chat, an issue or a commit.

**1. Create one dedicated key per provider, with a blocking limit at the provider.** The
limits in this application are accounting (choice 12 in [DECISIONS.md](DECISIONS.md)); only the
provider can stop a key from spending. In short: a new Anthropic **workspace** with a monthly
spend limit and a key created in it; a new OpenAI **project** with a budget and **"Enforce a
hard limit"** switched on; prepaid balance with automatic top-up off at both. Budget alerts
stop nothing, and both providers say a limit takes effect with a delay. The exact steps, the
gates before a first paid request and the checklist are in
[docs/LIVE_VALIDATION.md](docs/LIVE_VALIDATION.md).

**2. Put the keys and limits in `.env`** (the file is ignored by Git and by every Docker build):

```
ANTHROPIC_API_KEY=            # Claude Code, and OpenCode with Claude models
OPENAI_API_KEY=               # OpenCode with OpenAI models
ANTHROPIC_SPEND_LIMIT_USD=0   # 0 means no turn may start for this provider
OPENAI_SPEND_LIMIT_USD=0
TURN_RESERVATION_USD=0.5      # reserved against the limit when a turn starts
MAX_TURN_SECONDS=600          # working time; waiting for an answer is not counted
MAX_ACTIVE_TURNS=2
MAX_ACTIVE_TURNS_PER_USER=2   # with several users, keep this below MAX_ACTIVE_TURNS
```

Edit the file in an editor; do not `echo` a key on a command line. Restart `pnpm dev`. The
control center then shows each credential as *Present* or *Missing*; no screen, log or API
response shows a value.

**Or store the key in the control center** (Providers & API Keys): add, replace, revoke,
enable, disable or remove a provider's key without a restart. A stored key is encrypted with
AES-256-GCM under `CREDENTIAL_MASTER_KEY`, which `pnpm dev` generates into `.env` and which is
never in the database; a stored key takes precedence over the one in `.env`, which remains the
bootstrap. If a stored key cannot be read (the master key is missing or was changed), that
provider has **no key**: the one in `.env` is not used in its place, and the Providers screen
says so and offers Revoke. Replacing, revoking or switching off a key stops the turns that are
running on it. To change the master key without losing stored keys, stop the API, put the old
value in `CREDENTIAL_MASTER_KEY_PREVIOUS` and the new one in `CREDENTIAL_MASTER_KEY`, run
`pnpm --filter @incorta/api credentials:rekey`, remove the `PREVIOUS` line and start again; if
the old key is lost, revoke the stored keys and enter them again. Only Anthropic and OpenAI exist: the destinations are fixed in the code, and an
administrator cannot enter a URL. "Test connection" and "Discover models" call the provider's
model list with the key (free of charge, and the only requests the API itself makes to a
provider); discovery shows what the key can see and never changes the catalog. The spending
limits stay in `.env`.

**3. Revoke when done.** Delete the key at the provider after a test session. Stopping a turn,
its deadline, an emergency stop and an API restart each withdraw the credential from the
sandbox's broker, but the key itself stays valid until the provider revokes it.

An administrator can lower these limits in the control center but never raise them above what
`.env` says.

Hosting it somewhere other than this machine (not done, not tested; the runbook, with its
list of gaps, is [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)): set `WEB_ORIGIN` to the HTTPS origin
of the web app. The API then accepts only that origin and marks its session cookie `Secure`.
Previews need a wildcard DNS record and certificate on a **separate registrable domain**
(`PREVIEW_BASE_DOMAIN`): the API refuses to start when previews would be on the application's
own site, because a preview is a page an agent wrote and it has an origin of its own. Behind
one reverse proxy set `TRUSTED_PROXY_HOPS=1`, or the sign-in limits count the proxy as every
client. Sandbox ports must stay on loopback or a private interface. See choice 7 in DECISIONS.md.

## Control center

Administrators only, in the same app at **`/admin`**; an administrator who signs in lands
here, a regular user in the workspace. Create the first administrator on the host with
`pnpm admin:create you@example.com`.

| Screen | What it holds |
|---|---|
| Overview | Turns, tokens and latency per model and per day; spending against each limit; running turns with a stop button; provider and model health; four small trend charts with the numbers behind them; every sandbox with its owner, state, age, memory and CPU, and audited snapshot, stop and delete actions; usage per chat with cache tokens and estimated cost |
| Providers & API Keys | Each provider's state, where its key comes from (stored or environment), a fingerprint, and add, replace, revoke, enable, disable, remove, test connection and discover models |
| Agents & Models | Providers and their credential references (present or missing, never a value), which agent may run which model, the four profiles, and versioned instructions with restore |
| Model Routing | For the two operations that make a model request (a chat turn, a playground turn): on or off, allowed agents and providers, the pair a new chat starts with, an ordered fallback chain, effort, largest answer, the agent's own repeats, longest turn, a budget and an instructions version. Model availability with its circuit breaker, and a dry run that shows what a turn would run on |
| Skills | Import a `SKILL.md` with supporting text files as a new version, put a version in use (which is also the rollback), enable or disable, choose compatible agents and the rules that give the skill to a turn, edit the keyword categories, and try the rules on a sample message |
| Playground | Try an agent, model and prompt version, and compare runs by outcome, time, tokens and cost |
| Users | Create regular users (the server makes the password and shows it once), see each account's status, creation date, last sign-in, sessions, chats, turns and charge, disable or enable it, reset its password, sign it out everywhere. Administrator accounts are shown and cannot be changed here |
| Limits & Security | Spending and execution limits, pause, emergency stop, and the audit log |

![Control center overview: budgets, the three money figures and tokens](docs/screenshots/13-admin-overview.png)

Three money figures are kept apart everywhere: the cost **estimated** from the tokens an agent
reported, the cost the **agent reported** itself, and what is **charged against the limit**
(never less than the reservation). None is a provider invoice.

### Routing, effort and fallback

The user still chooses the agent and model of every chat. An administrator decides what may be
chosen and with which settings; nothing is overridden silently, and a turn that ran on another
model says so under its answer ("Answered by … because … could not be used").

- **Settings reach the provider only where the agent's adapter has a setting for them.** Claude
  Code: effort, largest answer and its own repeats. OpenCode: effort only. A setting an allowed
  agent cannot pass on is refused when the route or profile is saved and again when a turn
  starts; it is never dropped. The four profiles carry an effort and, for Claude Code, an answer
  size; a chat started from a profile runs with them.
- **Fallback is off until an administrator lists a chain**, which may cross agents and
  providers (Claude Code on Anthropic, then Codex on OpenAI, for example). A link without a
  credential, switched off or set aside by the circuit breaker is passed over and named.
- **It is used only on evidence that nothing was done.** Before anything is sent; or when the
  provider answers with an outage status (408, 429, 5xx, 529), the turn's stream held no
  output, and the workspace has the same fingerprint (every entry's kind, size, time and name)
  as before the attempt. A silent stream alone is not enough. After any output, a changed file,
  a stop, a refused request or a failure of unknown cause the turn ends, keeps its partial reply
  and workspace, and the user decides whether to send again.
- **A fallback, and a change of agent or model by the user, runs in a new sandbox** made for
  that provider. The files are copied over, the old sandbox loses its credential first and is
  removed after, and the new agent session is given the conversation as text and the user's
  message once. No agent's own session is moved. The chat keeps the agent and model its user
  chose; the next turn goes back to them.
- **Every attempt holds its own reservation** inside one shared deadline, and an attempt is not
  made when the limit has no room for it. Retries of the same model (0 to 2) and fallbacks
  (0 to 3) are bounded per turn. With a chain in place the agent's own repeats are switched
  off, so the host decides.
- **The circuit breaker is per model, and its state is kept in Redis** across restarts.

The user can change a chat's agent and model between turns, in the composer; not while a turn
runs. Under each answer: the agent and model that answered, why if it was not the chosen one,
and the skills provisioned and seen in use.

Verified with the scripted provider only: no live provider request was made for this.

### Skills

A skill is an approved bundle: `SKILL.md` plus supporting text files such as data and scripts
(64 files, 1 MiB each, 4 MiB in all; no symlinks, no binary files, a fixed list of extensions,
paths checked, every file hashed). Versions are never edited. Which skills a turn gets is
decided by rules on the words of the message (keyword categories, "every turn", or "given
earlier in this chat"), without asking a model, and users do not choose. The harness's own
`skills` setting writes the active versions into the chat's sandbox before the agent starts
(`~/.claude/skills` for Claude Code, `~/.agents/skills` for OpenCode and Codex) and removes the
ones no longer given. Nothing of a skill runs on the host. A script runs only when an agent
runs it, inside the sandbox, as the sandbox user, with the image's Python 3.13 (standard
library only), the sandbox's network policy and no credential. A turn records the skills it
was *given* and, separately, the ones a tool call was *seen to use* (a path under the skill's
directory in a command or file argument); a skill the model merely read about is not counted.

```bash
# from a folder on the host; symlinks are refused; caches and test folders are left out and listed
pnpm --filter @incorta/api skills:import <folder> [--note "..."] [--exclude <path>]... [--only-skill-md]
# rehearsal: prints every file with size and hash, and touches no database
node apps/api/node_modules/tsx/dist/cli.mjs apps/api/scripts/import-skill.ts <folder> --dry-run
```

The skill in the development database is UI UX Pro Max, approved for Claude Code only because
its commands name `~/.claude/skills`. Version 1 (its `SKILL.md` alone) is the one in use.
Version 2 is the working package: `SKILL.md`, its data and its search scripts (45 files,
3.3 MB); the package's own tests and Python cache folders (26 files) were left out by the
import. Version 2 is stored but **not in use**: putting a package with scripts and an
unconfirmed licence in use is the owner's decision, made under Skills in the control center. The copy was taken from a local installation that carries no
licence file, version or origin; its publisher's repository
([nextlevelbuilder/ui-ux-pro-max-skill](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill))
states MIT, which was not verified against this copy. It is not copied into this repository.

## Architecture

```
Browser (React, Vite)
   │  /api                         │  <capability>.preview.localhost:3002
NestJS API ─────────────────── preview gateway (same process, own listener)
   │   ├ PostgreSQL (users, chats, messages, turns, encrypted provider keys, snapshot records)
   │   ├ Redis (one replayable event stream per turn, circuit-breaker state)
   │   └ object store (saved workspaces)
   │  OpenSandbox SDK                       trusted
───┼──────────────────────────────────────────────────
   │  HTTP / WebSocket on 127.0.0.1         untrusted
OpenSandbox container, one per chat and provider
   ├─ harness bridge → agent CLI (Claude Code / OpenCode / Codex)
   ├─ /workspace, dev server on :8080 → live preview
   └─ egress sidecar: default deny, injects provider credentials on the wire
```

- `apps/api/src/sandbox/` is the heart of the task: the AI SDK harness sandbox interface
  (`HarnessV1NetworkSandboxSession`) implemented on OpenSandbox.
- `apps/api/src/turns/` is the one turn lifecycle: start, stream, stop, answer, record, recover.
- `apps/api/src/workspace/` serves sandbox status, the read-only file tree and attachments.
- `apps/api/src/preview/` is the preview gateway: the only way a browser reaches what a sandbox
  serves, authorized per request, on an origin of its own.
- `apps/api/src/providers/` holds provider configuration and the encrypted keys.
- `apps/api/src/sandbox/workspace-archive.ts`, `snapshot-store.ts` and `sandbox-lifecycle.ts`
  move a workspace between sandboxes, store it, and stop and restore idle sandboxes.
- `apps/api/src/agents/catalog.ts` lists the allowed agent, provider and model combinations.
- `apps/api/src/admin/` and `apps/api/src/settings/` are the control center: what an
  administrator may change, user accounts, the usage queries and the audit log.
  `apps/api/src/auth/` holds sessions, sign-in and the two guards: every route except the
  health check and sign-in needs a session, and each chat, turn, stream, file and attachment
  is looked up with its owner's id.
- `apps/web/src/features/` is the UI: `chats` (sidebar), `conversation` (`useChat` on a
  server-owned turn, AI Elements for messages, reasoning and tools), `workspace` (preview, files).
- `egress/` derives the credential-holding sidecar: two vulnerable packages replaced, unused
  tools removed, and a small addon that blanks keys in response bodies and caps injected requests.
- `registry/` is the read-only package mirror, the only thing a sandbox can reach besides its
  model provider. Each sandbox gets its own signed address there, with its own limits.
- `apps/api/src/turns/provider-destination.ts` decides where model requests may go; it refuses
  instead of defaulting, so a test can never reach a real provider and a real key never
  reaches a stand-in.
- `sandbox/` is the runtime image, with a pinned Python for skill scripts. The three agent bridges are installed at build time through the
  harness's own template API, so a chat starts without fetching or installing anything.
- `apps/api/src/sandbox/sandbox-pool.ts` keeps a few sandboxes ready (`WARM_SANDBOXES`, default
  2 per provider with a key, 0 to switch off). An idle one holds no credential, file or agent;
  it is given to exactly one chat and never taken back.
- `docker-compose.yml` pins every image by tag and digest and binds every port to `127.0.0.1`.

Decisions, trade-offs and the security model are in [DECISIONS.md](DECISIONS.md).
How AI tools were used is in [AI_USAGE.md](AI_USAGE.md).

## Requirements covered

Must-haves from the brief:

| Area | Requirement | State |
|---|---|---|
| Chats | Sidebar: create, open, rename, delete | Done; browser-tested |
| Chats | Stored in PostgreSQL; nothing lost on reload or restart | Done; tested (reload in the browser, restart at the API) |
| Chats | Pick agent and model per chat | Done (Claude Code; OpenCode with Anthropic or OpenAI models; Codex with OpenAI models), and changeable between turns; Claude Code and OpenCode browser-tested, Codex tested at the API on real sandboxes |
| Agent turns | Stream text, reasoning and tool calls with AI Elements | Done; browser-tested with the real Claude Code CLI and a scripted model |
| Agent turns | Stop ends the turn cleanly and keeps the partial answer | Done; browser-tested |
| Agent turns | A refresh mid-answer resumes the stream through Redis | Done; browser-tested, no repeated text |
| Agent turns | An agent question is shown and answering continues the turn | Done; browser-tested, including across a refresh |
| Sandboxes | One OpenSandbox sandbox per chat implementing the harness sandbox interface | Done; tested |
| Sandboxes | Follow-ups continue the same agent session | Done; tested, including across an API restart |
| Sandboxes | Sandbox status visible (starting, ready, error) | Done; "starting" and "ready" browser-tested on a real sandbox, "error" with a stubbed status response |
| Workspace | File tree with a read-only viewer | Done; browser-tested |
| Workspace | Live preview of the dev server | Done, through the authenticated preview gateway; browser-tested |
| Workspace | Attach an image or file to a message | Done; browser-tested with a text file and an image. A picture is also sent to the model as an image, by all three agents (seen in the request at the scripted provider; no real model has been shown one) |

Not yet shown with a live model: everything above ran with the scripted provider.

Stretch goals:

| Stretch goal | State |
|---|---|
| Fast first reply (first token under 2 s, sandbox ready under 1 s) | Sandbox ready: met with the warm pool (0.08 s when one is waiting; 6 s when the pool is empty or off). First token: not shown to be met. With a scripted provider the product's own share of a Claude Code first turn fell from 16.2 s to 1.0 s (OpenCode: 3.4 s); with a live model, before these changes, first output took 19 to 36 s on a first turn and 3.5 to 5.7 s later, and that was not measured again |
| Keys never enter the sandbox | Done with synthetic keys over HTTP and HTTPS, including the real agent CLIs over HTTPS; not yet with a real key |
| Idle stop and seamless resume | Done for files and conversation: an idle sandbox (15 minutes by default) is saved to object storage, verified and stopped, and the next message restores the files into a new sandbox. The agent's own session is not saved; the new one is given the conversation as text |
| Tokens and cost | Done. Under each answer: input and output tokens and an estimated cost; a total per chat above the composer; cache tokens and cost per chat, per model and per day in the control center. Prices were checked against the public price pages on 21 Dec 2026, not against a bill |
| "Worked for 1m 12s" | Done, worded "Active 1m 12s"; waiting for the user is not counted |
| More agents and models | Three agents, four models, two providers; Codex and OpenAI with a scripted provider only |
| Ops view | Done: running turns with stop, emergency stop, usage, audit, sandbox inventory with snapshot, stop and delete, provider and model health, trend charts |
| Cloud-ready document | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): a runbook for one private server, never executed, with its gaps listed |

Hand-in:

| Item | Where |
|---|---|
| Setup under 10 minutes, one command | "Run it" above. Measured parts are in CURRENT_STATE.md; a whole first run on a second machine was not timed |
| Architecture sketch | "Architecture" above |
| Trade-offs, what was cut, another week | [DECISIONS.md](DECISIONS.md) |
| Numbers and method | [CURRENT_STATE.md](CURRENT_STATE.md), "Measurements" |
| How AI was used | [AI_USAGE.md](AI_USAGE.md) |
| Requirement by requirement, with the test that shows each | [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md) |
| Five-minute video | Not recorded yet |

Numbers (this machine, **live Anthropic model**, Claude Haiku 5.5, 13 turns on 21 Dec 2026, API
clock from the start of the turn): a new sandbox is ready in 5.9 to 8.5 s and an existing one
in under 0.1 s; first output arrives 19 to 36 s into a chat's first turn and 3.5 to 5.7 s
(median 4.6 s) into later turns; a turn cost USD 0.001 to 0.012, USD 0.005 on average,
estimated from the tokens the agent reported and the public price table. That estimate is not
a bill: the provider's own figure is not available from this application.

Since then (Milestone 06) the product's own share of a turn was cut, measured with `pnpm bench`
against a **scripted provider** that answers at once, so these are not model timings: with a
pooled sandbox waiting, a sandbox is ready in 0.08 s and the first text of a chat's first turn
arrives after 1.0 s with Claude Code (16.2 s before) and 3.4 s with OpenCode (16.4 s); later
turns after 0.5 s and 0.3 s (1.3 s and 1.0 s). The live figures above were not repeated.
