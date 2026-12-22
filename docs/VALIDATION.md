# Validation

What was run, with what result, and what was not. Three kinds of evidence are kept apart:

- **Scripted provider:** real sandboxes and real agent CLIs, with a local program in place of the model. All
  automated suites work this way (the backend suite scripts the agent as well).
- **Real provider:** turns answered by Anthropic or OpenAI.
- **Estimate:** token counts reported by the agent, multiplied by the public list prices of 21 December 2026.
  An estimate is not an invoice.

## Automated tests

Scripted provider. Windows 11 with Docker Desktop, unless stated otherwise.

| Suite | Command | Result |
|---|---|---|
| Lint, type checks, builds | `pnpm lint`, `pnpm typecheck`, `pnpm build` | Clean |
| Web unit | `pnpm test` | 209 passed |
| API unit | `pnpm test` | 413 passed, on Linux in CI. On this Windows host one is skipped: it may not create a symbolic link |
| Backend: API, PostgreSQL, Redis, scripted agent | `pnpm test:backend` | 246 passed |
| Integration: real sandboxes and agent CLIs | `pnpm test:integration` | 186 passed. Three of them first failed on an answer that the restored agent session had changed; the expectation was corrected and their two files passed again |
| Credential injection over HTTPS | `pnpm test:tls` | 13 passed |
| Browser: Chromium, with accessibility checks | `pnpm test:browser` | 34 passed. Three tests written afterwards passed on their own here, and with the others on Linux |
| Preview attack over HTTPS, one domain, Chromium | `pnpm test:https` | 3 passed |
| Deployed proxy: password, cookies, streaming, WebSockets | `pnpm test:proxy` | 5 passed |
| Dependency audit | `pnpm audit` | No known vulnerabilities |
| Native Linux, fresh clone | [linux.yml](../.github/workflows/linux.yml) | Integration 185 passed, 1 skipped: the skill package is not in this repository; TLS 13 passed; proxy 5 passed; deployment rehearsal passed, with the server's Docker and rootless; browser 37 passed ([run](https://github.com/Mo-Abdelmonem-mo/incorta/actions/runs/51142052193)) |

The backend, integration and TLS tests are in [apps/api/test](../apps/api/test), the browser tests in
[apps/web/e2e](../apps/web/e2e).

**Setup time.** On the `ubuntu-24.04` runner, with no image cached, `pnpm install` took 2 to 3 s and
`pnpm infra:up` about two minutes. On Windows, a fresh clone with the images cached took 11 s for
`pnpm install` and 49 s from `pnpm dev` to a healthy API. Building the images from nothing took about five
and a half minutes there, plus downloads.

**Checked by hand.** The PostgreSQL container was restarted and then replaced: same row counts and content
hash, and the API answered again after 2 s. A dump of the development database was restored into a new one
with equal row counts in all 19 tables.

## Live validation

Real providers, 21 and 22 December 2026, on the Windows machine. Most scenarios were driven through the web
application in Chromium; the changes of provider and one Codex turn were sent by a script through the
running API.

### Agent and model pairs

Every supported pair completed at least one turn.

| | Claude Sonnet 5.5 | Claude Haiku 5.5 | GPT-5.6 Sol | GPT-5.4 mini |
|---|---|---|---|---|
| Claude Code | PASS | PASS | n/a | n/a |
| OpenCode | PASS | PASS | PASS | PASS |
| Codex | n/a | n/a | PASS | PASS |

### Scenarios

| Scenario | Result | Agent and what decided it |
|---|---|---|
| Streamed answer, tool calls, files in the tree and viewer | PASS | Claude Code, OpenCode, Codex |
| Follow-up in the same agent session | PASS | All three. With OpenCode and Codex the answer held a value that only an earlier tool result contained. Codex passed on the third attempt, see below |
| A page built and shown in the preview | PASS | Claude Code in the browser; Codex and OpenCode (GPT-5.4 mini) through the gateway: status 200 and the expected heading |
| Hot reload through the preview gateway | PASS | Claude Code started Vite; after an edit the heading changed without a navigation ([picture](evidence/live-hmr-preview.png)) |
| Package installed through the mirror | PASS | Claude Code |
| Refresh while streaming | PASS | Claude Code: 600 numbers, none repeated or out of order |
| Stop, with the partial answer kept | PASS | Claude Code |
| Agent question answered in the page | PASS | [Claude Code](evidence/live-agent-question-claude-code.png), [OpenCode](evidence/live-agent-question-opencode.png). With both, the question still showed the answer after the page was loaded again ([record](evidence/live-question-answered-2026-12-22.json)) |
| One chat from start to end | PASS | Claude Code, then OpenCode with GPT-5.4 mini: page built and previewed, edited during a refresh, provider changed, picture and question answered, stop ([record](evidence/live-end-to-end-2026-12-22.json)) |
| Agent question with Codex | PASS | Through a tool the application gives it. GPT-5.6 Sol asked, and used the answer. GPT-5.4 mini did so only when told to use that tool; twice, not told, it wrote the question as text ([record](evidence/live-codex-question-2026-12-22.json)) |
| Text file and picture attached | PASS | Text: Claude Code. Picture: Claude Code, and OpenCode with GPT-5.4 mini, named the number and colour drawn in it; Codex with GPT-5.4 mini named the colour of a plain one |
| Reasoning shown | PASS | Claude Code and Codex. Claude Haiku 5.5 sent none in the first run, and some at low and high effort in the last |
| Effort low and high | PASS | Claude Code (80 and 186 output tokens; 63 and 192 in a second pair) and Codex (64 and 73). Not a comparison of quality |
| A skill chosen by its rule and used | PASS | Claude Code, with UI UX Pro Max (third-party, MIT-licensed, upstream commit `b2ac9b2`; not in this repository). A tool call of the turn named the skill's folder |
| Change of agent inside a chat | PASS | Claude Code to OpenCode on Anthropic: file and conversation kept |
| Change of provider inside a chat | PASS after a fix | Both directions and back, see below |
| Fallback before anything was sent | PASS | Claude Sonnet 5.5 switched off: Claude Haiku 5.5 answered; across providers, OpenCode with GPT-5.4 mini answered |
| Fallback after a provider outage | NOT RUN live | A real outage cannot be staged. Shown with the scripted provider |
| API restarted between two turns | PASS | Same sandbox |
| Idle stop and restore | PASS | Claude Code: saved and stopped in 1.5 s; the next message found the file and the conversation in a new sandbox ([record](evidence/live-idle-restore-2026-12-22.json)). The idle time was set to one minute |
| The agent's own session after a stop | PASS | Claude Code (Haiku 5.5), Codex and OpenCode (GPT-5.4 mini): in a new sandbox, each named a random value that only an earlier tool result contained, without running anything ([record](evidence/live-session-restore-2026-12-22.json)) |
| Model switched off and on, emergency stop and resume | PASS | Control center |
| Connection test and model discovery | PASS | Both providers. No prompt is sent |

### Failed attempts

- **OpenCode, first turn on Anthropic: failed, then passed when repeated.** Security software on the test
  machine intercepted about half of Docker's HTTPS connections with a certificate of its own. The sidecar
  refused each of them, so the key was never sent over one, and OpenCode ran out of retries.
- **Codex follow-up: failed twice, then passed.** The first prompt told the model not to repeat a value, and
  the follow-up asked for it. The question was at fault, not the session.
- **Claude Code to OpenCode on another provider: failed, a defect of this application.** The clean-up of the
  warm pool removed a sandbox that had waited for more than 90 s while files were still being moved into it.
  It now counts from the moment a sandbox is handed out (`sandbox-pool.backend.test.ts`, seen failing before
  the fix). The repeat passed for Claude Code → OpenCode (GPT-5.6 Sol) and for Codex → OpenCode (Claude
  Sonnet 5.5) → Codex, each new session recalling the file and the conversation.
- **Claude Code needed 20 s or more to answer in every turn** of the first checklist run on 22 December (Anthropic). It
  repeated a startup request that the sidecar dropped. The sidecar now answers it with an empty 404; nothing
  new reaches the provider.

### Records

Sanitized, without keys, e-mail addresses or long message text:
[21 December, full run](evidence/live-validation-live-2026-12-21T10-37-35.472Z.json),
[repeat](evidence/live-validation-live-2026-12-21T10-38-59.211Z.json) and
[restart](evidence/live-validation-live-2026-12-21T10-41-14.973Z.json);
22 December, [Anthropic](evidence/live-validation-live-2026-12-22T09-10-29.222Z.json),
[OpenAI](evidence/live-validation-live-2026-12-22T09-59-48.354Z.json),
[Codex with GPT-5.6 Sol](evidence/live-codex-gpt-5.6-sol-2026-12-22.json),
[change of provider, with the failure](evidence/live-provider-switch-2026-12-22.json),
[both directions](evidence/live-provider-switch-both-ways-2026-12-22.json), and the
[last full run](evidence/live-validation-live-2026-12-22T11-43-08.048Z.json): 23 turns with both providers, every
scenario that can be staged passed. The operator's spending limits were removed from the records; no result,
time, token count or cost was changed.

Records named `live-validation-dry` in the same folder are rehearsals with the **scripted** provider, never
live results. All of [docs/screenshots](screenshots) also comes from the scripted provider, so the times and
costs in those pictures are not a model's.

### Repeating it

`pnpm test:live` runs the checklist with the scripted provider and spends nothing (it needs what
`pnpm test:browser` needs). For a paid run, use a dedicated key with a blocking limit at the provider, start
`pnpm dev`, and set these variables in a second terminal:

| Variable | Meaning |
|---|---|
| `LIVE_PROVIDER_TESTS` | `I-approve-paid-requests`, exactly. Anything else means a scripted run |
| `LIVE_PROVIDERS` | `anthropic`, `openai` or both, with a comma |
| `LIVE_MAX_USD_ANTHROPIC`, `LIVE_MAX_USD_OPENAI` | Ceilings of this run, both required; `0` for a provider left out |
| `LIVE_ADMIN_EMAIL`, `LIVE_ADMIN_PASSWORD` | An administrator of the running application. Read the password from a hidden prompt |
| `LIVE_ONLY`, `LIVE_EXTRAS=1` | Optional: only these scenario ids; also the extra scenarios |
| `LIVE_RECORD_INTO`, `LIVE_RESTART_SIGNAL`, `SCREENSHOTS=1` | Optional: add to an earlier record; the file that the restart scenario waits for; save pictures |

The precheck stops before any turn if a credential or room in a limit is missing, or if the application's own
limit for a provider is above the run's ceiling. No new scenario starts at a provider once 80 % of its ceiling
is counted, earlier turns on the same database included. The run works as a new
user, and at the end deletes its chats, disables that user and restores the settings it changed; it prints
`RESTORE FAILED` if it could not. Delete the test keys at the provider afterwards.

## Performance

### Real provider

Times are on the API's clock from the start of the turn, unless noted. "First output" is the first piece of
text or reasoning. Tokens are input / output / cache read / cache write, as the agent reported them.

**Measured series, 22 December.** New chats one after another, no tests running, a sandbox waiting for each. The
first message asks for a one-sentence greeting without tools, the follow-up asks what that message was. 52
turns, all completed ([record](evidence/live-latency-series-2026-12-22.json)). Seconds, median, with the
lowest and highest value; cost is the median of the estimates.

| Agent and model | Chats | First output, first turn | First output, follow-up | Cost, first turn | Cost, follow-up |
|---|---|---|---|---|---|
| Codex, GPT-5.6 Sol | 3 | **1.58** (1.39 to 1.63) | 1.92 (0.92 to 2.56) | USD 0.061 | USD 0.006 |
| Codex, GPT-5.4 mini | 3 | **1.76** (1.36 to 2.08) | 0.87 (0.80 to 1.06) | USD 0.006 | USD 0.001 |
| Claude Code, Sonnet 5.5 | 3 | **1.83** (1.76 to 2.39) | 1.35 (1.29 to 1.74) | USD 0.002 | USD 0.002 |
| Claude Code, Haiku 5.5 | 5 | 2.07 (1.85 to 2.54) | 1.58 (1.49 to 1.66) | USD 0.001 | USD 0.001 |
| OpenCode, Sonnet 5.5 | 3 | 3.81 (3.69 to 4.13) | 0.84 (0.79 to 1.05) | USD 0.001 | USD 0.001 |
| OpenCode, GPT-5.6 Sol | 3 | 4.01 (3.88 to 4.58) | 0.87 (0.68 to 1.46) | USD 0.039 | USD 0.004 |
| OpenCode, Haiku 5.5 | 3 | 4.11 (4.02 to 4.13) | 0.95 (0.85 to 1.10) | USD 0.001 | USD 0.001 |
| OpenCode, GPT-5.4 mini | 3 | 4.79 (4.78 to 6.23) | 2.47 (1.17 to 2.58) | USD 0.005 | USD 0.001 |

The sandbox was ready in 0.05 to 0.07 s in every turn. Three to five chats show a tendency, not a
distribution. Most of these prompts were already in the provider's prompt cache from the chat before; the first
Claude Code turn on Haiku 5.5, which had to write it, cost USD 0.012; the first with OpenCode on Sonnet 5.5
cost USD 0.028.

**Turns with real work** (tools, files, a change of provider), single turns or very few, many while tests ran on the
same machine:

| Sandbox ready | Time |
|---|---|
| From the warm pool | 0.06 to 0.13 s |
| From the pool, with the chat's files moved in | 1.7 to 2.2 s |
| Created during the turn | 5.9 to 8.5 s |

| Agent and model | First output | Tokens of one turn | Estimated cost |
|---|---|---|---|
| Claude Code, Sonnet 5.5, first turn | 3.7 and 4.4 s to a question, 6.5 and 7.0 s to text | 6 / 243 / 37,681 / 19,052 | USD 0.054 |
| Claude Code, Haiku 5.5, first turn | 2.6 to 6.1 s; 10.6 s when it wrote and served a page first; 20.0 s when it installed packages first | see the totals below | see the totals below |
| Claude Code, Haiku 5.5, after a change | 5.3 s | 4 / 336 / 19,837 / 20,197 | at most USD 0.014; the agent reported 0.003 |
| OpenCode, Sonnet 5.5, after a change | 7.5 s | 6 / 75 / 11,592 / 11,669 | USD 0.031 |
| OpenCode, Haiku 5.5 | 5.8 to 6.8 s; follow-up 1.2 to 3.3 s | see the totals below | see the totals below |
| OpenCode, GPT-5.6 Sol, first turn | 6.6 s to a question, 10.4 s to text | 9 / 180 / 12,721 / 6,539 | USD 0.053 |
| OpenCode, GPT-5.6 Sol, after a change | 9.2 s | 6 / 79 / 6,496 / 6,581 | USD 0.047 |
| OpenCode, GPT-5.4 mini | 4.8 to 6.6 s; follow-up 1.7 s; 7.2 and 8.2 s after a change; 14.4 s with a sandbox created | 7,593 / 867 / 19,456 / 0 | USD 0.011 |
| Codex, GPT-5.6 Sol | 2.4 s; 3.5 s after a change | 6 / 93 / 10,031 / 10,141 | USD 0.071 |
| Codex, GPT-5.4 mini | 1.9 to 3.6 s; follow-up 1.0 to 1.2 s | 8,333 / 302 / 15,104 / 0 | USD 0.009 |

"After a change" is the first turn after a change of provider, with the files moved first.

| Totals of a checklist run | Tokens | Estimated cost |
|---|---|---|
| 13 turns, Haiku 5.5, 21 December | 30 / 2,099 / 220,995 / 58,883 | USD 0.053 |
| 13 turns, Haiku 5.5, 22 December (9 Claude Code, 4 OpenCode) | 54 / 2,653 / 353,313 / 56,554 | at most USD 0.060 |
| 12 turns, GPT-5.4 mini, 22 December | 48,966 / 527 / 27,264 / 0 for the 8 turns in the record; the 4 of the two failed attempts are not in it | USD 0.056 |
| 17 turns, Haiku 5.5, last full run | 56 / 3,343 / 377,726 / 52,775 | at most USD 0.060 |
| 6 turns, GPT-5.4 mini, last full run | 20,384 / 376 / 34,688 / 0 | USD 0.020 |

**Targets.** A sandbox ready in under one second is met when one is waiting, and not met otherwise. A first
token in under two seconds on a first turn is met, by the median of the series, with Codex on both models and
with Claude Code on Sonnet 5.5. It is **not met** with Claude Code on Haiku 5.5 (2.07 s), with OpenCode (3.8 to
4.8 s), without a waiting sandbox, or in most turns that begin with real work.

**Earlier figures.** Before the startup fix, Claude Code needed 20.2 to 35.5 s to its first output. On 21
December, before the warm pool and the prepared image, a first turn took 19.2 to 35.6 s, and a later one 3.5
to 5.7 s.

**Against the providers' own figures.** At the end of the runs, all turns together: OpenAI, 52 turns, estimate USD
0.72, usage page 0.70 (read shortly before the last few turns). Anthropic, 85 turns, estimate USD 0.55, usage
page 0.35. The catalog prices Haiku 5.5 at its higher tier (prompts above 100,000 tokens), so Haiku estimates are
an upper bound. Turns that were stopped have no token count and no estimate. Only these totals were compared,
not single requests or an invoice.

### Scripted provider

`pnpm bench`: real sandboxes and agent CLIs, a provider that answers at once, 5 runs. This is the product's
own share of a turn, **not the speed of any model**. Client clock, median / 95th percentile, in seconds
([record](evidence/benchmark-scripted-2026-12-22-final.json)).

| | Claude Code | OpenCode | Codex |
|---|---|---|---|
| Sandbox ready, pooled | 0.09 / 0.19 | 0.09 / 0.10 | 0.09 / 0.09 |
| Sandbox ready, created | 6.6 / 7.3 | 6.6 / 6.7 | 6.0 / 6.7 |
| First text, first turn, pooled | 1.28 / 1.37 | 2.3 / 2.4 (before the change below: 3.7 / 3.9) | 0.91 / 1.01 |
| First text, first turn, created | 7.6 / 8.3 | 10.3 / 10.7 | 6.9 / 7.4 |
| First text, later turn | 0.58 / 0.61 | 0.34 / 0.39 | 0.31 / 0.34 |

OpenCode loads its list of models before it answers. The sandbox image now holds a list with the offered providers
only. Its first-text figure is the median and maximum of 6 runs with it, in turn with 6 runs without it (3.9 s), on a
busy machine ([with, 1](evidence/benchmark-scripted-latency-r1-latency.json), [with, 2](evidence/benchmark-scripted-latency-r2-latency.json),
[without, 1](evidence/benchmark-scripted-latency-r1-local.json), [without, 2](evidence/benchmark-scripted-latency-r2-local.json)).
The figures with real providers above are from before that change.

Before the warm pool, the prepared image and a shorter wait after each command, a first turn took 16.2 s with
Claude Code and 16.4 s with OpenCode
([record](evidence/benchmark-scripted-before-2026-12-21T11-38-32-170Z.json)).

| First text of the next message | Small workspace | About 20 MB |
|---|---|---|
| OpenCode to Claude Code, pooled | 3.0 / 3.0 | 4.2 / 4.6 |
| OpenCode to Claude Code, created | 9.2 / 10.0 | 10.6 / 11.5 |
| Claude Code to OpenCode, pooled | 5.5 / 6.0 | not measured |
| Claude Code to Codex, pooled | 2.7 / 2.7 | not measured |
| Another model, Claude Code, pooled | 2.9 / 3.1 | not measured |
| After an idle stop and restore, pooled | 1.2 / 1.7 | 1.7 / 1.8 |

An idle stop (pack, store, read back, remove) takes 1.7 s, or 2.4 s for 20 MB. With four first turns at once
and a pool of two, the median was 1.3 s for the two that found a sandbox and 6.9 s for the others. The pool
fills in 12.7 s and replaces one sandbox in 6.7 s.

| Memory, MiB | Idle after a turn | While streaming | While a command runs |
|---|---|---|---|
| Claude Code sandbox | 56 | 185 | 194 |
| OpenCode sandbox | 511 | 558 | 583 |
| Codex sandbox | 47 | not measured | 51 |

Each sidecar adds about 82 MiB. A waiting sandbox uses about 6 MiB, plus its sidecar.

## Not verified

- **With a real provider:** an outage and the fallback after it; how a turn ends when the provider's own spending
  limit refuses it.
- **Billing:** no invoice was seen; only usage totals were compared.
- **Platforms:** macOS and a Linux desktop. On a Linux server, only the few turns of the
  [private demonstration](DEPLOYMENT.md).
- **Browsers:** Firefox, Safari, a screen reader, 200 % zoom. The suites use only Playwright's Chromium. Safari does
  not resolve the local preview addresses.
- **Scale:** more than one API process, a workspace near the 256 MB limit, any load beyond a few turns at
  once.
- **A restore without a waiting sandbox** was not timed; it adds the creation of a sandbox.
- **Security:** no dynamic scan of the running application.
- **Skill scripts:** the test that runs the imported package's own script is skipped where that package is
  not present, CI included.
- **`pnpm admin:create`** typed by a person at a terminal.

**Known behaviour.** A sandbox lost in the middle of a turn is noticed after about 30 s, and that turn is
charged its full reservation. A workspace above the size limit cannot be saved or moved: its sandbox is kept
until it expires, and a change of agent fails with the reason. The pinned Codex CLI has no metadata for GPT-5.4 mini, logs a
warning and uses its generic profile; its turns complete.
