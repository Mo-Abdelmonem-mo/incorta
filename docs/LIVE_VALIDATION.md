# Live provider validation

Status on 21 December 2026: **RUN with Anthropic; OpenAI BLOCKED** (left out by the owner).
Results are under "Results of 21 December 2026" below.
This page is what has to be true before one is made, how to run the check, and where the
results go. Everything else in the repository was tested against a scripted stand-in.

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

Live results of these scenarios are not recorded yet; the checklist of 21 December is under its results.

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
| **Provider-reported charges** | **NOT AVAILABLE here.** Only the owner can read the workspace's usage page; nothing above is a bill |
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
