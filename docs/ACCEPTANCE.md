# Requirement matrix

Where each requirement of the assignment is implemented, the strongest evidence, the gaps, and a status. Results and measurements are in [VALIDATION.md](VALIDATION.md); controls and open risks are in [SECURITY.md](SECURITY.md).

**Status.** *Met*: shown by the evidence cited, within the gaps listed. *Partly met*: the row says which part is not. *Hand-in step*: done by the author outside the repository.

**Paths.** `api/` is `apps/api/src/`, `web/` is `apps/web/src/`. The suffix gives a test's kind:

| Suffix | Place | What is real |
|---|---|---|
| `.backend.test.ts` | `apps/api/test/` | API, PostgreSQL, Redis; the agent is a scripted runner |
| `.integration.test.ts`, `.tls.test.ts` | `apps/api/test/` | Also sandboxes and agent CLIs (TLS: over HTTPS); the provider is a scripted stand-in |
| `.e2e.ts` | `apps/web/e2e/` | The web app in Chromium, sandboxes and agent CLIs; the provider is scripted |

**No automated test calls a real provider.** The assertions of the tests cited in tables 1 and 2 were read; tests in table 5 are cited by title.

**Live runs** used a real provider:

| Run | Coverage |
|---|---|
| [Full][full] | The latest and widest run: every scenario it could stage passed, on Claude Haiku 5.5 and GPT-5.4 mini |
| [Core][core] | Claude Code, main user flows. Its OpenCode scenario failed, then passed when [repeated][repeat]. It predates the warm pool, preview gateway, switching, snapshots, stored keys, Codex, skills, routing and image input |
| [Restart][restart] | API restarted between two turns of a chat |
| [Anthropic][anthropic] | Claude Code and OpenCode on Claude Haiku 5.5. Reasoning was not run |
| [OpenAI][openai] | OpenCode and Codex on GPT-5.4 mini. The Codex scenario passed on its third attempt |
| [Codex Sol][sol] | One Codex turn on GPT-5.6 Sol |
| [First switch][switch1], [both ways][switch2] | Provider changes inside a chat, sent through the API by a script |

[full]: evidence/live-validation-live-2026-12-22T11-43-08.048Z.json
[core]: evidence/live-validation-live-2026-12-21T10-37-35.472Z.json
[repeat]: evidence/live-validation-live-2026-12-21T10-38-59.211Z.json
[restart]: evidence/live-validation-live-2026-12-21T10-41-14.973Z.json
[anthropic]: evidence/live-validation-live-2026-12-22T09-10-29.222Z.json
[openai]: evidence/live-validation-live-2026-12-22T09-59-48.354Z.json
[sol]: evidence/live-codex-gpt-5.6-sol-2026-12-22.json
[switch1]: evidence/live-provider-switch-2026-12-22.json
[switch2]: evidence/live-provider-switch-both-ways-2026-12-22.json
[series]: evidence/live-latency-series-2026-12-22.json
[idle]: evidence/live-idle-restore-2026-12-22.json
[sessions]: evidence/live-session-restore-2026-12-22.json
[codexq]: evidence/live-codex-question-2026-12-22.json
[bench]: evidence/benchmark-scripted-2026-12-22-final.json

## 1. Must have

| ID | Requirement | Implementation | Tests | Live | Gaps | Status |
|---|---|---|---|---|---|---|
| M1 | Sidebar with chats: create, open, rename, delete | `api/chats/`, `web/features/chats/` | `chats.backend.test.ts` "lists, opens, renames and deletes chats"; `workspace.e2e.ts` "renames and deletes chats, and keeps them from another user" | [Core][core]: create, open | Rename and delete not run live | Met |
| M2 | Chats and messages in PostgreSQL survive a restart | `api/chats/`, `docker-compose.yml` | `chats.backend.test.ts` "keeps chats and messages across an API restart" | [Restart][restart], [Full][full] | Restarting and replacing the database container was checked by hand only; a machine restart was not tried | Met |
| M3 | Choose agent and model per chat | `api/agents/catalog.ts`, `web/features/conversation/AgentPicker.tsx` | `chats.backend.test.ts` "creates a chat only for a combination the catalog allows"; `workspace.e2e.ts` "offers profile shortcuts that set the agent and model, and says why one is unavailable" | All eight supported pairs completed a turn | Some pairs rest on one live turn | Met |
| M4 | Stream text, reasoning and tool calls with AI Elements | `api/turns/`, `web/features/conversation/MessageList.tsx` | `agent-tools.integration.test.ts` "streams reasoning, both tool calls with their results, and the final text"; for every agent, `agent-turn-streams.integration.test.ts` "streams the reasoning before the answer, and saves both"; `workspace.e2e.ts` "builds a page: reasoning, tool calls, files, viewer and live preview" | [OpenAI][openai], [Full][full]: tool calls from all agents, reasoning from Claude Code and Codex | Reasoning from OpenCode was seen with the scripted provider only | Met |
| M5 | Stop keeps the partial answer | `api/turns/turns.service.ts` | `agent-turn.integration.test.ts` "stops mid-stream, keeps the partial answer and leaves no credential behind", for every agent in `agent-turn-streams.integration.test.ts`; `workspace.e2e.ts` "stops a turn and keeps the partial answer" | [Core][core], [Full][full] | Live with Claude Code only | Met |
| M6 | Refresh mid-answer resumes the stream (Redis) | `api/turns/turn-events.ts` | `turns.backend.test.ts` "keeps the turn running when the browser disconnects, and replays it in order on reconnect"; `workspace.e2e.ts` "resumes a running turn after a refresh, without repeating text" | [Core][core], [Full][full] | If Redis is lost, the turn ends with its partial answer and is not resumed | Met |
| M7 | An agent's question is shown and answered, and the turn continues | `api/turns/turns.controller.ts` | `agent-turn.integration.test.ts` "asks the user a question and continues with the answer"; `workspace.e2e.ts` "shows an agent question inline and continues with the answer" | [Full][full]: Claude Code, OpenCode; [OpenAI][openai]: OpenCode; [Codex][codexq] | Codex asks through a tool this application gives it, because its adapter has none (`codex.integration.test.ts`). GPT-5.6 Sol used it for a plain request; GPT-5.4 mini did so only when the request named the tool, and otherwise wrote the question as text | Met |
| M8 | One OpenSandbox sandbox per chat | `api/sandbox/opensandbox-session.ts` | `sandbox-pool.integration.test.ts` "gives chats that start at the same moment different sandboxes, with nothing shared between them" | [Core][core]: a follow-up reused the sandbox | One at a time, not for life: a switch, fallback, idle stop or expiry gives the chat a new one. Unsaved files are lost on expiry | Met |
| M9 | Follow-ups continue the same agent session | `api/turns/harness-agent-runner.ts` | `agent-turn.integration.test.ts` "continues the same agent session in the same sandbox after an API restart" | [Full][full]: Claude Code after an API restart, OpenCode, Codex | After a switch or fallback the session is new and gets the conversation as text | Met |
| M10 | Sandbox status visible | `api/workspace/`, `web/features/workspace/` | `workspace.e2e.ts` "shows the sandbox starting while the first turn creates it, then ready" | [Core][core] | A sandbox lost during a turn is noticed after about 30 s; that turn is charged its full reservation | Met |
| M11 | File tree and read-only viewer | `api/workspace/`, `web/features/workspace/` | `workspace.integration.test.ts` "does not follow a path or a symbolic link out of the workspace"; `workspace-read-only.backend.test.ts` "offers no route that writes, renames or deletes a workspace file" | [Core][core] | Files over 1 MiB are cut off | Met |
| M12 | Live preview of the app in the sandbox | `api/preview/` | `preview-hmr.integration.test.ts` "carries the hot-reload socket, and an edit in the sandbox reaches the page as an update" | [Anthropic][anthropic], [Full][full]: Vite with hot reload | Chromium only; Safari does not resolve `*.localhost` | Met |
| M13 | Attach an image or file | `api/workspace/attachments.service.ts` | `agent-turn.integration.test.ts` "copies an attached file into the workspace and tells the agent where it is"; `workspace.e2e.ts` "shows an attached image with the message and in the workspace" | [Full][full]: text file, image with Claude Code and OpenCode; [Codex][sessions]: named the colour of a picture | None known | Met |

## 2. Stretch

| ID | Requirement | Implementation | Tests | Live | Gaps | Status |
|---|---|---|---|---|---|---|
| S1 | Fast first reply: sandbox ready under 1 s, first token under 2 s | `api/sandbox/sandbox-pool.ts` | `sandbox-pool.integration.test.ts` "gives a chat's first turn a pooled sandbox, then replaces it with a new one"; `sandbox-pool-profiles.integration.test.ts` "had each waiting sandbox ready for its chat in under a second"; [scripted benchmark][bench] | [Measured series][series], 52 turns with real providers, short prompt. Pooled sandbox: 0.05 to 0.07 s. First output, first turn, medians: Codex 1.6 and 1.8 s, Claude Code 1.8 s (Sonnet 5.5) and 2.1 s (Haiku 5.5), OpenCode 3.8 to 4.8 s. Follow-up: 0.8 to 2.5 s. Turns with real work in the [Full][full] run: Codex 1.9 s, Claude Code 2.6 to 6.1 s and once 20.0 s after a package installation, OpenCode 4.8 to 6.6 s. The [Anthropic][anthropic] run, before a startup delay was fixed: Claude Code 20 to 36 s | **Sandbox: met when a pooled one is waiting**; 5.9 to 8.5 s otherwise (first output of one such turn: 14.4 s), about 2 s when a switch moves files. **First token on a first turn: met by the median with Codex and with Claude Code on Sonnet 5.5, for a short prompt; not met with OpenCode or Claude Code on Haiku 5.5, nor in most turns with real work.** No test asserts the first-token target | Partly met |
| S2 | Provider keys never enter the sandbox | `egress/`, `api/turns/provider-destination.ts` | `agent-turn.integration.test.ts` "never exposed the credential to the sandbox, the database, the event log, any log or the client"; `https-injection.tls.test.ts` "injects the credential into the allowed HTTPS request only, and hides it from the sandbox" | No recorded scenario | Tested with synthetic keys; Codex is not in the HTTPS test. Sandbox code can spend the key through the sidecar during a turn, and a partial or masked echo of a key is not blanked ([Open risks](SECURITY.md#open-risks)) | Met |
| S3 | Idle stop and resume | `api/sandbox/sandbox-lifecycle.ts`, `api/sandbox/agent-session-archive.ts` | `acceptance-idle-timer.integration.test.ts` "restores every file into a new sandbox on the next message, byte for byte, and the conversation continues"; `agent-session-restore.integration.test.ts` "continues its own session in a new sandbox" | [Idle restore][idle]; [session restore][sessions]: every agent recalled a value only its own session held | Tested with less than the default 15 minutes. The agent's own session is not saved when the user typed an answer into a secret field; the new session then gets the conversation as text | Met |
| S4 | Tokens and cost per turn | `api/turns/turns.service.ts`, `api/agents/catalog.ts` | `acceptance-usage-cost.integration.test.ts` "$agentId with $modelId: stores the tokens the provider counted, the estimate at the price table, and the charge" | [Core][core], [Full][full] | Input, cache-read, cache-write and output tokens and the estimated cost are shown under each reply, behind one button with a breakdown, and added up under the chat's header. Cost is estimated from token counts and list prices; only totals were compared with the providers' consoles, no invoice | Met |
| S5 | "Worked for 1m 12s" active time | `api/turns/turns.service.ts`, `web/lib/format.ts` | `acceptance-active-time.integration.test.ts` "records a measured wait as waiting, leaves it out of the active time, and does not run the deadline during it" | [Core][core], [Full][full] | Shown as "Worked for 1m 12s", "Stopped after ..." or "Failed after ...". Waiting for the user is not counted, and is named in the breakdown | Met |
| S6 | More agents and models | `api/agents/catalog.ts` | `agent-turn.integration.test.ts` "runs a turn end to end with only its own provider credential" (OpenCode); `codex.integration.test.ts` "runs a turn end to end, with the credential added outside the sandbox, and continues the session on a follow-up" | As M3 | As M3 | Met |
| S7 | Operations view | `api/admin/`, `web/features/admin/OverviewScreen.tsx` | `admin.backend.test.ts` "reports usage, the three money figures and latency without any message content"; `acceptance-admin-sandbox.integration.test.ts` "stops a sandbox: saved first, checked, then both containers removed, and the owner continues with the files" | [Core][core], [Full][full]: model off and on, emergency stop | Running turns and rate limits are in one API process's memory | Met |
| S8 | Cloud-ready: a short document on AWS or GCP covering images, storage, secrets, scaling and a second backend replica | [DEPLOYMENT.md, section 13](DEPLOYMENT.md#13-aws-gcp-and-scaling) | None: a document. The packaging it builds on ran in [rehearsal.sh](../deploy/test/rehearsal.sh) on a throwaway Linux machine | A private demonstration on one Linux server ([what was checked](DEPLOYMENT.md)) | A design: nothing was run on AWS or GCP, or with two API processes | Met |

## 3. Hand-in

| ID | Requirement | Where | Evidence and gaps | Status |
|---|---|---|---|---|
| H1 | Git repository with small commits | Git history | Some feature commits are large and combine several features | Partly met |
| H2 | README | [README.md](../README.md) | No automated check of its commands or claims | Met |
| H3 | DECISIONS.md, one page | [DECISIONS.md](../DECISIONS.md) | Printed length not measured | Met |
| H4 | Five-minute video | Not in the repository | Under five minutes; supplied separately | Hand-in step |
| H5 | Numbers | [Performance](VALIDATION.md#performance) | Live figures come from few turns. The [benchmark][bench] provider answers at once, so it excludes model time | Met |
| H6 | How AI was used | [AI_USAGE.md](../AI_USAGE.md) | A written account; nothing checks it | Met |
| H7 | Runs on a clean machine with one documented command | `package.json`, [linux.yml](../.github/workflows/linux.yml) | Three commands, not one: `pnpm install`, `pnpm dev`, `pnpm admin:create <address>`. A message also needs a provider key and a spending limit. Install and stack start (`pnpm infra:up`, the first step of `pnpm dev`) work from a fresh clone on `ubuntu-24.04` with nothing cached. [ci.yml](../.github/workflows/ci.yml) starts no sandbox or browser | Partly met |

## 4. Mandatory stack

Versions are those pinned in the manifests; no test asserts one.

| ID | Item | Version | Where used | Exercised by | Status |
|---|---|---|---|---|---|
| K1 | React | 19.3.1 | `web/` | web unit, browser | Met |
| K2 | TypeScript | 6.0.3 | whole repository | `pnpm typecheck` | Met |
| K3 | Vite | 8.4.4 | `apps/web/vite.config.ts` | browser, build | Met |
| K4 | shadcn/ui | copied in, no version | `web/components/ui/` | browser | Met |
| K5 | AI Elements | copied in, no version | `web/components/ai-elements/` | web unit, browser | Met |
| K6 | `useChat` (`@ai-sdk/react`) | 4.0.203 | `web/features/conversation/use-turn.ts`, custom transport | web unit, browser | Met |
| K7 | NestJS | 12.7.3 | `api/` | backend, integration | Met |
| K8 | AI SDK v7 (`ai`) | 7.1.7 | `api/turns/`, `web/features/conversation/` | backend, browser | Met |
| K9 | `@ai-sdk/harness` | 1.0.211 | `api/sandbox/opensandbox-session.ts` | integration, TLS | Met |
| K10 | `@ai-sdk/harness-claude-code` | 1.0.215 | `api/turns/harness-agent-runner.ts` | integration, TLS, browser, live | Met |
| K11 | At least one more harness | `harness-opencode` 1.0.214, `harness-codex` 1.0.213 | same file | integration, browser, live; TLS: OpenCode only | Met |
| K12 | OpenSandbox, Docker runtime | SDK and server 1.3.1; server built from `server/Dockerfile`, base pinned by digest | `api/sandbox/opensandbox.service.ts`; run on Docker Desktop for Windows and native Linux | integration, TLS, browser | Met |
| K13 | PostgreSQL | 18.7 | `docker-compose.yml` | backend, integration, browser | Met |
| K14 | Redis | 8.4 | `api/turns/turn-events.ts` | backend, integration, browser | Met |
| K15 | Docker Compose | n/a | `docker-compose.yml`; also an object store and a package mirror | all but unit | Met |
| K16 | Node.js 24 | `>=24 <25` | `package.json`, `sandbox/Dockerfile` | all suites | Met |
| K17 | pnpm | 10.34.10 | `package.json` | all suites | Met |

## 5. Additional features

| ID | Feature | Implementation | Tests | Live | Gaps | Status |
|---|---|---|---|---|---|---|
| A1 | Sign-in, user management, roles | `api/auth/`, `api/admin/` | `accounts.backend.test.ts` "keeps every user-management route for administrators, and offers no way to change a role" | None | Two roles; administrators are made on the host. No self-registration, self-service reset, single sign-on or second factor | Met |
| A2 | Control center: limits, pause, emergency stop, audit | `api/admin/`, `api/settings/` | `admin.backend.test.ts` "lets an administrator tighten limits but never loosen them past the host configuration" | [Core][core], [Full][full] | Limits are the application's own accounting, not a provider cap. The audit log is tested in `audit.backend.test.ts` | Met |
| A3 | Encrypted provider keys, connection test, model discovery | `api/providers/` | `providers.backend.test.ts` "stores a credential encrypted, shows only its fingerprint, and puts it into use at once" | [Full][full]: connection test | These two providers only | Met |
| A4 | Profiles and effort settings | `api/agents/catalog.ts` | `routing.backend.test.ts` "runs a chat started from a profile with the profile's effort, and refuses settings a profile's agent cannot pass on"; `sandbox-pool-profiles.integration.test.ts`: four profiles, each with a waiting sandbox | [OpenAI][openai], [Full][full]: low and high effort, one turn each | Answer size and profiles not run live | Met |
| A5 | Routing, fallback, circuit breakers | `api/turns/` | `continuity.integration.test.ts` "falls back from Claude Code on Anthropic to Codex on OpenAI in a new sandbox, with the files and the message once" | [Full][full]: across providers, before anything was sent | Provider outages are scripted only | Met |
| A6 | Agent and model switching in a chat | `api/chats/`, `api/turns/` | `continuity.integration.test.ts` "lets the user change agent and model in a chat, and the next turn has the files and the conversation" | [Both directions and back][switch2] passed, also in the [Full][full] run. The [first attempt][switch1] failed: the pool removed the new sandbox while files moved in; fixed | Costs a new sandbox and session; the earlier agent's tool history is not carried over | Met |
| A7 | Workspace snapshots, restore | `api/sandbox/workspace-archive.ts` | `continuity.integration.test.ts` "falls back to the copy before when the newest one is damaged, and fails safely when none can be used" | [Idle restore][idle] | As S3. Workspaces over 256 MB (default) cannot be saved or moved; not tested near that size | Met |
| A8 | Preview gateway on its own origin | `api/preview/preview-gateway.ts` | `preview.backend.test.ts` "never shows the sandbox the session cookie, an authorization header, forwarding headers or the capability host name" | [Full][full] | Chromium only. Access ends about 3 s after a sign-out. Sandbox ports stay published on the host, behind a guard | Met |
| A9 | Versioned runtime skills, rollback | `api/skills/` | `skills.backend.test.ts` "moves to version 2 and rolls back to version 1, and agents always get the active one" | [Full][full]: the version in use was provisioned and used | The skill is not in the repository; its full-package test is skipped where it is not installed, CI included. With Codex, scripted only | Met |
| A10 | Usage accounting, cache tokens | `api/admin/` | `operations.backend.test.ts` "adds up usage per chat, most recently active first, with cache tokens and the three money figures apart" | [Core][core] | As S4. OpenCode and Codex report no cost of their own | Met |
| A11 | Images sent as image parts | `api/turns/harness-agent-runner.ts` | `image-input.integration.test.ts` "$name: the picture is in the request, a text file is not" | [Full][full] | As M13. No browser test asserts the image part | Met |
| A12 | Spending limit per account | `api/admin/users.service.ts` | `account-limits.backend.test.ts` "grants exactly as many simultaneous starts as the limit holds" | None | As A2 | Met |
| A13 | Playground: run a prompt with a chosen agent and model or a profile, and compare the runs by time, tokens and cost | `web/features/admin/PlaygroundScreen.tsx`, `api/admin/` | `admin.e2e.ts` "shows real usage on the four screens after scripted turns, and saves a tighter limit" starts a run and reads its row | None | Runs start one at a time, and each is charged like any turn. The screen itself warns that runs with different starting conditions are not directly comparable. No browser test chooses a profile | Met |
| A14 | Versioned system prompts, restore | `api/settings/`, `web/features/admin/` | `admin.e2e.ts` "saves a prompt version, makes it active and goes back to no added instructions" | None | Text only; its effect on answers is not measured | Met |
| A15 | Models switched on and off for new chats | `api/settings/` | `admin.e2e.ts` "takes a model out of use for new chats and puts it back" | [Core][core], [Full][full] | A chat that already uses the model is not moved | Met |
| A16 | Health and trends on the Overview | `web/features/admin/OverviewScreen.tsx` | `operations.e2e.ts` "shows health, trends, sandboxes and usage by chat on the Overview, and deletes a sandbox only after saying what is lost" | None | Computed from stored turns; no alerting | Met |

## Not shown

- **Live:** a provider refusal or outage, with the retries, fallback and breaker that follow; answer size and profiles.
- **Platforms:** macOS, a person's own Linux machine, any browser but Chromium, a screen reader. The suites ran on Windows and on a hosted Linux runner; the Linux server of the demonstration had a few turns by hand.
- **Targets:** first token under 2 s on a first turn with OpenCode, or without a waiting sandbox.
- **Operations:** a deployment under load, a machine restart, a dynamic security scan of the running application.
- **Billing:** cost per turn against an invoice.
- **Skipped test:** one symbolic-link case of the skill reader, on Windows only.
- **Sample size:** most live cells rest on one or two runs.
