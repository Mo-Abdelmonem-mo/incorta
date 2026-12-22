# Live provider validation

Status on 22 December 2026: **RUN with Anthropic (twice) and with OpenAI (once).** Results are in the
sections "Results of 22 December 2026" and "Results of 21 December 2026". This page also says
what has to be true before a paid request is made and how to run the check. Everything else in
the repository was tested against a scripted stand-in.

## What a run costs and what bounds it

Approved by the owner on 21 December 2026 for one run: at most USD 3 at Anthropic and USD 2 at
OpenAI, USD 5 in all. A provider is run only if its own limit blocks at or below that amount;
a prepaid balance of USD 5 is not a USD 3 limit. Otherwise it is left out of the run
(`LIVE_PROVIDERS`) and its scenarios are recorded as SKIPPED. That run was planned at 11
model turns (10 at Anthropic, 1 at OpenAI).

The walk-through as it is now ("What is checked" below) plans, all on the cheapest model of each
provider (Claude Haiku 5.5 and GPT-5.4 mini; the precheck confirms that from the application's
own price table):

| Providers in the run | Turns planned at Anthropic | Turns planned at OpenAI |
|---|---|---|
| `anthropic` | 14 (13 are sent: `reasoning` reuses a run of `playground-effort`) | 0 |
| `anthropic,openai` | 13 (12 are sent) | 6 |

The extras add up to 6 Anthropic turns. A turn is several provider requests, and OpenCode
retries a failed one up to five times, so that is a plan, not a bound:

| What | Kind of limit | Who enforces it |
|---|---|---|
| Spend limit on a dedicated Anthropic workspace | Blocks requests (monthly) | Anthropic |
| "Enforce a hard limit" on an OpenAI project or key | Blocks requests | OpenAI |
| Prepaid balance with auto-reload off | Stops when empty; both providers say not instantly | Provider |
| Budget alerts, e-mail thresholds | **Alert only** | Nobody |
| `ANTHROPIC_SPEND_LIMIT_USD` / `OPENAI_SPEND_LIMIT_USD` in `.env` | Accounting inside this application, from usage the agent reports | This application |

Both providers document that enforcement is not instantaneous: requests already in flight, and
a short period after the limit is crossed, can still be billed. The application's own limit is
never a provider cap. Remaining exposure is therefore the provider-side limit plus that delay.

The run adds two rules of its own, on top of the limits above and never in place of them. It
needs a ceiling for each provider (`LIVE_MAX_USD_ANTHROPIC`, `LIVE_MAX_USD_OPENAI`) and
**starts no scenario** if the application's spending limit for either provider, as the control
center shows it, is above that ceiling. And it starts no further scenario with turns at a
provider once the application has counted more than 80 % of that provider's ceiling; those
scenarios are recorded as BUDGET-STOP. Both rules use the application's own count: every turn
that reaches an agent counts for at least `TURN_RESERVATION_USD`, and the count is for all
time on that database, so what earlier runs counted is still in it. The precheck prints, per
provider, the count so far, the planned turns, the count after the plan and the stop line.

## Gates (all four, in this order)

1. The owner approves spending and its ceiling, in writing. Done on 21 December 2026.
2. The owner creates **dedicated test keys** and places them in the local `.env` themselves.
   A key is never pasted into a chat, an issue, a commit or a command line.
3. The owner confirms that each provider-side limit is of the blocking kind (table above).
4. The owner has decided on each open risk in [CURRENT_STATE.md](../CURRENT_STATE.md).

## Owner setup

**Anthropic** (Console)

1. Create a new workspace for this test. Limits on the default workspace are documented as not
   always applied.
2. Set the workspace's monthly spend limit to the ceiling (USD 3). If the Console will not
   accept so small a value, set the smallest it accepts and say so.
3. Buy the smallest prepaid credit and leave auto-reload **off**.
4. Create an API key **in that workspace**, with the shortest expiry offered that covers the
   test (one day).

**OpenAI** (Platform)

1. Create a new project for this test.
2. In the project's limits, set the budget to the ceiling (USD 2) and switch on **"Enforce a
   hard limit"**. Without that switch the budget only alerts.
3. Keep a small prepaid balance with auto-recharge **off**.
4. Create a key in that project. A restricted key needs permission for model requests on the
   Responses API (`POST /v1/responses`); the exact permission name was not confirmed from
   official documentation, so if a restricted key is refused, say so and do not widen it blindly.

**This machine**

Edit `.env` in an editor:

```
ANTHROPIC_API_KEY=<the Anthropic test key>
OPENAI_API_KEY=<the OpenAI test key>
ANTHROPIC_SPEND_LIMIT_USD=3
OPENAI_SPEND_LIMIT_USD=2
TURN_RESERVATION_USD=0.1
MAX_TURN_SECONDS=300
MAX_ACTIVE_TURNS=2
```

`TURN_RESERVATION_USD` is charged against the application's limit for every turn that reaches
an agent, so 0.1 allows about 30 Anthropic turns and 20 OpenAI turns in the application's own
accounting. Then, in a real terminal:

```bash
pnpm dev                                  # leave running
pnpm admin:create you@example.com         # hidden password prompt
```

## Running it

In a second terminal (Windows PowerShell; the password is typed at a hidden prompt, read from
the environment by the run and never printed). For Anthropic only, with `OPENAI_SPEND_LIMIT_USD=0`
in `.env`:

```powershell
$env:LIVE_PROVIDER_TESTS = "I-approve-paid-requests"
$env:LIVE_PROVIDERS = "anthropic"
$env:LIVE_MAX_USD_ANTHROPIC = "3"
$env:LIVE_MAX_USD_OPENAI = "0"
$env:LIVE_ADMIN_EMAIL = "you@example.com"
$env:LIVE_ADMIN_PASSWORD = [Net.NetworkCredential]::new("", (Read-Host -AsSecureString "Admin password")).Password
pnpm test:live
```

Without the first variable set to exactly that text, `pnpm test:live` runs the same steps
against the scripted stand-in and spends nothing (it then needs `pnpm infra:up` and free host
ports 80, 3901 and 5273, like `pnpm test:browser`).

| Variable | Meaning |
|---|---|
| `LIVE_PROVIDERS` | The providers a turn may be sent to: `anthropic`, `openai` or both, with a comma. Required in live mode. Scenarios that need a provider left out are recorded as SKIPPED |
| `LIVE_MAX_USD_ANTHROPIC`, `LIVE_MAX_USD_OPENAI` | The ceilings of this run. Both are required in live mode, also for a provider left out (then `0`) |
| `LIVE_ONLY` | Scenario ids, with commas. The precheck, `usage-lines` and `totals` always run. An id that does not exist stops the run |
| `LIVE_EXTRAS=1` | Also the extras at the end of the table below |
| `LIVE_RECORD_INTO` | The file name of an earlier record in `docs/evidence/`: the scenarios of this run replace theirs in it, and the rest of it stays |
| `LIVE_RESTART_SIGNAL` | For `restart` only: a file path. The run waits until that file exists |
| `SCREENSHOTS=1` | Also saves screenshots to `docs/evidence/` |

The precheck reads the control center and stops before any turn if a credential is missing, a
limit is 0, above its ceiling or without room for the plan, new turns are paused, someone else's
turn is running, or a configured fallback leads to a provider left out. The run then drives the
web application itself, in Chromium.

To be able to stop early, run it in groups, cheapest first, and read each result before the next:

1. `provider-test-anthropic` (no turn)
2. `opencode-anthropic` (2 turns)
3. `hmr` (2 turns)
4. `image-anthropic,question-claude-code,question-opencode` (3 turns)
5. `switch-agent,fallback-presend` (3 turns)
6. `playground-effort,reasoning,skill` (3 turns)
7. If wanted, the extras: `attach-text,refresh,stop,emergency-stop,model-off-on` (4 turns)

The first group writes a record; name it in `LIVE_RECORD_INTO` for the others. Ctrl+C is the
last resort: it may cut the clean-up below short, so prefer to let a group finish.

The run works as a new regular user that the administrator account creates. At the end it deletes
the chats it made, switches that user off, and puts back what it changed in the control center
(the route of playground turns, a switched-off model). If something could not be put back, it
prints `RESTORE FAILED` with the screen to look at.

## What is checked

Their live results are under the two "Results of 22 December 2026". The run of 21 December used an
earlier checklist, which is under its own results.

| Id | Scenario | Anthropic turns | OpenAI turns |
|---|---|---|---|
| `provider-test-anthropic`, `provider-test-openai` | Connection test and model discovery on the Providers screen (a request for the list of models, no prompt) | 0 | 0 |
| `hmr` | Claude Code installs and starts a hot-reloading dev server; the preview, through the gateway, changes after an edit without loading the page again | 2 | 0 |
| `opencode-anthropic` | OpenCode: a tool call, then a follow-up answered from the same agent session | 2 | 0 |
| `opencode-openai` | OpenCode with an OpenAI model: a tool call and its file in the tree | 0 | 1 |
| `codex-openai` | Codex: a tool call and a follow-up in the same session | 0 | 2 |
| `image-anthropic`, `image-openai` | A picture drawn for the run; the answer must contain the number in it | 1 | 1 |
| `playground-effort` | The same prompt at effort low and high, set on the Model Routing screen | 2 | 0 |
| `reasoning` | Reasoning is shown where the model sends it; reuses the run at effort high | 0 (1 on its own) | 0 |
| `question-claude-code`, `question-opencode` | The agent asks, the question is answered in the page, the turn goes on | 1 each | 0 |
| `question-codex` | UNSUPPORTED: the pinned Codex adapter has no question tool. No turn | 0 | 0 |
| `switch-agent` | Claude Code to OpenCode inside one chat: files and conversation are kept | 2 | 0 |
| `switch-provider` | Anthropic to OpenAI inside one chat | 0 (1 on its own) | 1 |
| `fallback-presend` | The requested pair is switched off, and the route's fallback answers before anything was sent to the first | 1, or 0 with OpenAI | 1 with OpenAI |
| `fallback-after-outage` | A fallback after an outage: dry only, as an outage of a real provider cannot be staged | 0 | 0 |
| `skill` | A turn that matches the rule of a skill in use. NOT RUN if the application has none in use | 1 | 0 |
| `attach-text`, `refresh`, `stop`, `emergency-stop` | Extras: a text file, a refresh and a stop while the answer streams, the emergency stop | 1 each | 0 |
| `model-off-on` | Extra: a model switched off for new chats and on again | 0 | 0 |
| `restart` | Extra, by hand: the API is stopped and started between two turns | 2 | 0 |
| `usage-lines`, `totals` | Every turn has its usage line; the control center's own count of the run | 0 | 0 |

The run writes a sanitized record (status per scenario, timings, token counts and the three
money figures as the application shows them; no keys, cookies, e-mail addresses or long
message text) to `docs/evidence/`.

## Results of 22 December 2026: a change of provider inside one chat

Four turns in two chats, sent by a script through the running application's API, after the
startup fix below. Record:
[live-provider-switch-2026-12-22.json](evidence/live-provider-switch-2026-12-22.json).

| Chat | Turn | Live status | What decided it |
|---|---|---|---|
| 1 | Claude Code, **Claude Sonnet 5.5** | PASS | Asked a multiple-choice question, was answered, and wrote the chosen colour with a random word to a file. The answer is stored with the conversation |
| 1 | switched to OpenCode, GPT-5.6 Sol | **FAIL**, a defect of this application | Ended before any model request. See below |
| 2 | OpenCode, **GPT-5.6 Sol** | PASS | The same question and file |
| 2 | switched to Claude Code, Claude Haiku 5.5 | PASS, after the fix | Named the colour from the conversation and printed the file with its random word: both came along to a new sandbox and the other provider |

**The defect.** A change of provider takes a waiting sandbox from the pool and moves the files into
it before the chat is pointed at it. The pool's own clean-up looked for sandboxes that no chat
names, and judged by their age since creation; one that had waited longer than 90 seconds was
removed while the files were still being moved. The scripted tests had always used a fresh
sandbox. The same applied to a chat whose files are restored after an idle stop. The clean-up now
counts from the moment a sandbox was handed out (`sandbox-pool.backend.test.ts`, seen failing
before the change). The sandbox used in the passing run had waited 22 minutes.

| | First output | Tokens: input, output, cache read, cache write | Estimate |
|---|---|---|---|
| Claude Code, Claude Sonnet 5.5, first turn | 3.7 s (the question), 6.5 s (first text) | 6, 243, 37,681, 19,052 | USD 0.054 |
| OpenCode, GPT-5.6 Sol, first turn | 6.6 s (the question), 10.4 s (first text) | 9, 180, 12,721, 6,539 | USD 0.053 |
| Claude Code, Claude Haiku 5.5, first turn after the switch, files moved first | 5.3 s | 4, 336, 19,837, 20,197 | USD 0.014, an upper bound; Claude Code reported 0.003 |

These are single turns, not a series. Claude Code took 20.2 to 35.5 s before the startup fix, so
the wait is gone; **the target of two seconds is not met**. Sandbox ready: 0.08 to 0.09 s from the
pool, 2.1 s with the files moved. The application's count is now USD 2.80 of 3.00 for Anthropic
and USD 1.50 of 2.00 for OpenAI, the failed turn's reservation included.

## Results of 22 December 2026: OpenAI

Gates, read before the first paid turn: the key is in the local `.env` and no stored key takes
its place; the dedicated project "Incorta-Test" showed "Limit enforced", USD 0.00 of 2.00, in
OpenAI's console; the application's own limit is USD 2. Record:
[live-validation-live-2026-12-22T09-59-48.354Z.json](evidence/live-validation-live-2026-12-22T09-59-48.354Z.json).

| Scenario | Live status | What decided it |
|---|---|---|
| `provider-test-openai` | PASS | The key was accepted; GPT-5.4 mini is listed for it. No prompt was sent |
| `opencode-openai` | PASS | A tool call shown as done, and its file in the tree with the value the command printed |
| `codex-openai` | PASS on the third attempt | The follow-up gave back a value that only the first turn's tool result held, without a tool: the same agent session answered. See below for the two attempts before |
| `image-openai` | PASS | The answer named the number and the colour in the picture (OpenCode) |
| `playground-effort` | PASS | Codex at effort low, then high: 64 and 73 output tokens, both correct. One pair of runs |
| `reasoning` | PASS | A reasoning part above the answer, from the run at effort high |
| `question-opencode` | PASS | Shown as a form, answered in the page, and the turn went on |
| `fallback-presend` | PASS, **across providers** | Claude Code with Claude Sonnet 5.5 was switched off; OpenCode with GPT-5.4 mini answered; nothing was sent to Anthropic |
| Codex with `gpt-5.6-sol` (one turn, sent by a script through the API, not in the browser) | PASS | Wrote a random value to a file, printed it with its shell tool and answered with it. The API's log has no model-metadata warning for this turn. [Record](evidence/live-codex-gpt-5.6-sol-2026-12-22.json) |
| `switch-provider` | Not in this run | Run later the same day, above |

**The two failed attempts of `codex-openai`.** The first turn said not to repeat what the command
prints, and the follow-up then asked for it; the model answered "I can't provide the exact value
from the previous command." The check had not recorded the answer, so the scenario was run again
to read it. The follow-up question now says the output may be repeated. The fault was in the
question: the tokens of the follow-up already showed the session's history being sent.

| | |
|---|---|
| Turns | 13: 12 with GPT-5.4 mini (4 of them in the two failed attempts), 1 with GPT-5.6 Sol |
| Counted by the application against the limit | USD 1.30 of 2.00, the reservation of USD 0.10 a turn |
| Estimated from token counts and list prices | USD 0.125: 0.056 for the 12 turns, 0.069 for the one with GPT-5.6 Sol |
| Sandbox ready | 0.06 to 0.10 s from the pool; 6.6 s when none was waiting |
| First output, Codex | GPT-5.4 mini: 2.1 to 3.6 s on a first turn, 1.0 to 1.1 s on a follow-up. GPT-5.6 Sol: 2.4 s (one turn) |
| First output, OpenCode | GPT-5.4 mini: 4.8 to 5.0 s from the pool, 14.4 s with a sandbox made for the turn |
| Models listed for the key | `gpt-5.6-sol` and `gpt-5.4-mini`, both in the catalog. The alias `gpt-5.6` is not listed, which is why the catalog no longer uses it |

Tests ran on the same machine during these turns, so the times are not a clean measurement.

### What the providers' consoles show

Read on 22 December 2026 at about 12:20 local time, after the last live turn. Rounded to a cent
by the consoles; they can lag, and neither is an invoice.

| | Console, this month | The application's estimate | Counted against the limit |
|---|---|---|---|
| OpenAI, project Incorta-Test (13 turns) | USD 0.13 of 2.00 | USD 0.125 | USD 1.30 |
| Anthropic, workspace Incorta-Test (26 turns, 21 and 22 December) | USD 0.02 of 3.00 | USD 0.113, an upper bound | USD 2.60 |

The Anthropic estimate is about five times the console's figure. That is consistent with the
catalog pricing Claude Haiku 5.5 at its tier for prompts above 100,000 tokens, five times the
lower tier: a fifth of the estimate is USD 0.023. It was not checked request by request.

Read again at about 13:30, after the change-of-provider turns:

| | Console, this month | The application's estimate | Counted against the limit |
|---|---|---|---|
| OpenAI, project Incorta-Test | USD 0.18 of 2.00 | USD 0.178 | USD 1.50 |
| Anthropic, workspace Incorta-Test | USD 0.08 of 3.00 | USD 0.181, an upper bound | USD 2.80 |

## Results of 22 December 2026: Anthropic

Anthropic only, Claude Haiku 5.5, through the web application in Chromium, in six groups. One
record: [live-validation-live-2026-12-22T09-10-29.222Z.json](evidence/live-validation-live-2026-12-22T09-10-29.222Z.json).

| Scenario | Live status | What decided it |
|---|---|---|
| `provider-test-anthropic` | PASS | The key was accepted; both catalog models are listed for it. No prompt was sent |
| `opencode-anthropic` | PASS | The follow-up gave back a value that only the first turn's tool result held, so the same agent session answered |
| `hmr` | PASS | Claude Code installed and started Vite 8.4.4. After a follow-up edit the heading changed in the same document, through the authenticated gateway, with no navigation |
| `image-anthropic` | PASS | The answer named the number and the colour in a picture drawn for the run |
| `question-claude-code`, `question-opencode` | PASS | Shown as a form, answered in the page, and the turn went on |
| `question-codex` | UNSUPPORTED | The pinned Codex adapter has no question tool |
| `skill` | PASS | UI UX Pro Max version 1 was chosen by its rule, provisioned, and seen in use in a tool call |
| `switch-agent` | PASS | Claude Code to OpenCode: same file, and an answer only the conversation held |
| `fallback-presend` | PASS, inside Anthropic | Claude Sonnet 5.5 was switched off; Claude Haiku 5.5 answered; nothing was sent for the first pair |
| `playground-effort` | PASS | Effort low, then high, on the same prompt: 80 and 186 output tokens, both correct. One pair of runs, not a comparison of quality |
| `reasoning` | BUDGET-STOP | Not started: the application's count had passed 80 % of the ceiling. Reasoning **was** seen in this run all the same: one reasoning part in each `playground-effort` run, and its text in the [screenshot of `hmr`](evidence/live-hmr-preview.png) |
| `usage-lines`, `totals` | PASS | 13 turns, 13 usage lines |
| `provider-test-openai`, `opencode-openai`, `codex-openai`, `image-openai`, `switch-provider` | Not in this run | OpenAI was run later the same day, above |
| `fallback-after-outage` | NOT RUN live | An outage of a real provider cannot be staged. Shown with the stand-in |
| `attach-text`, `refresh`, `stop`, `emergency-stop`, `model-off-on`, `restart` | NOT RUN again | They passed live on 21 December |

| | |
|---|---|
| Turns | 13 (9 Claude Code, 4 OpenCode), all completed |
| Tokens as the agents reported them | 54 input, 2,653 output, 353,313 cache read, 56,554 cache write |
| Estimated cost, upper bound | USD 0.060. The price table uses the rate for prompts above 100K tokens |
| Reported by Claude Code for its 9 turns | USD 0.010, a fifth of the estimate for them: the rate for shorter prompts, which these were |
| Counted against the application's limit | USD 1.30, now 2.60 of 3.00. Reservations, not money |
| Provider-reported charge | Not read after this run |
| Sandbox ready, pooled | 0.07 to 0.10 s in 9 turns, 1.99 s in one (cause not established) |
| First output, OpenCode | 6.0 to 6.8 s on a new session, 1.8 s on a follow-up |
| First output, Claude Code | **20.2 to 35.5 s, follow-ups included** |

### What the timings showed

Claude Code took about 20 s to its first word in **every** turn. It asks
`api.anthropic.com/api/claude_code/settings` for organisation settings each time it starts and
waits for the answer. The sidecar dropped that request, as it drops everything but the model
request, and Claude Code asked again five times over about 17 s. The scripted suites never
showed this, because Claude Code asks only when it talks to Anthropic's own address.

The sidecar now answers that question, and the one about policy limits, with an empty 404
itself. Nothing more reaches the provider than before. Measured in a sandbox with a synthetic
key: from the start of Claude Code to its model request, 18 to 21 s before and 1.0 s after. Two paid
turns since then gave their first output after 3.7 and 5.3 s (above).

## Results of 21 December 2026

Anthropic only, model Claude Haiku 5.5, through the web application in Chromium. Three
records in `docs/evidence/` (`live-validation-live-2026-12-21T10-37…`, `…10-38…`, `…10-41…`):
the full run, the repeat of scenario 3, and the restart scenario.

| | |
|---|---|
| Turns started | 13 (11 Claude Code, 2 OpenCode): 10 completed, 2 stopped on purpose, 1 failed |
| Tokens as the agents reported them | 30 input, 2,099 output, 220,995 cache read, 58,883 cache write |
| Estimated cost (price table × reported tokens) | USD 0.053 in all; USD 0.001 to 0.012 a turn, USD 0.005 on average |
| Charged against the application's limit (reservations) | USD 1.30 of 3.00. Accounting only, not money |
| **Provider-reported charges** | Not read at the time. Read on 22 December for both days together: see "What the providers' consoles show" |
| Sandbox ready, new sandbox | 5.9 to 8.5 s (4 turns) |
| Sandbox ready, existing sandbox | 0.06 to 0.08 s (7 turns) |
| First output, first turn of a chat | 19.2 to 35.6 s Claude Code (3), 22.9 s OpenCode (1) |
| First output, later turns | 3.5 to 5.7 s, median 4.6 s (6 turns, Claude Code) |

Times are on the API's clock, from the start of the turn. The first turn of a chat includes
creating the sandbox and starting the agent in it.

### The checklist of 21 December

| # | Scenario | Live status |
|---|---|---|
| 1 | Create a chat, choose an allowed agent and model, streamed answer (Claude Code + Anthropic) | PASS |
| 2 | The same with OpenCode + OpenAI | BLOCKED: OpenAI was left out of this run by the owner |
| 3 | The same with OpenCode + Anthropic | PASS on the second attempt; the first FAILED (see "What went wrong") |
| 4 | Reasoning shown where the model sends it | NOT OBSERVED: the model (Claude Haiku 5.5) sent no reasoning in this run; shown with the stand-in |
| 5 | Tool calls; the agent writes files in its workspace | PASS |
| 6 | File tree and read-only viewer show those files | PASS |
| 7 | A small application built and served in the sandbox; live preview on port 8080 | PASS |
| 8 | A package installed through the restricted npm mirror | PASS (`is-number` installed with npm through the mirror) |
| 9 | A follow-up that depends on the earlier turn, in the same agent session and sandbox | PASS |
| 10 | Browser refresh during streaming; no repeated text | PASS (600 numbers, none repeated or out of order) |
| 11 | Stop; the partial answer is kept | PASS |
| 12 | A question from the agent, answered inline | PASS |
| 13 | A file and an image attached | PASS |
| 14 | API restart, then the chat continues (manual: stop and start `pnpm dev`, send a follow-up) | PASS (the application was stopped and started between two turns; same sandbox) |
| 15 | A provider failure is shown as a failed turn, with no fallback and no second execution | NOT RUN with a live provider; covered with the stand-in |
| 16 | Administrator switches a model off and on; emergency stop and resume | PASS |

### What went wrong

The first OpenCode turn failed after 89 s with no output, and nothing reached the provider.
Cause, reproduced without a key: **antivirus software on this machine (Kaspersky) intercepts
about half of the outgoing HTTPS connections from Docker** and presents its own certificate
for `api.anthropic.com`. The sidecar does not trust that certificate and refused each such
connection (HTTP 502 to the agent), which is what it is for: the key was never sent over an
intercepted connection. Claude Code retried and got through; OpenCode used up its retries.
The repeat of the scenario passed. Nothing in the product was changed, and the antivirus
certificate was **not** added to the sidecar. On this machine the remedy is the owner's:
exclude Docker from the antivirus's encrypted-connection scanning. Until then any turn here
can fail this way.

## Afterwards

1. Compare the application's figures with the provider's usage page for the test workspace and
   project. Only the provider's page is evidence of actual cost.
2. Disable or delete both keys at the provider.
3. Remove them from `.env` and set both limits back to 0.
