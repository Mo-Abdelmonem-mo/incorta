# Live provider validation

Status on 21 December 2026: **NOT RUN.** No request has been made with a real provider key.
This page is what has to be true before one is made, how to run the check, and where the
results go. Everything else in the repository was tested against a scripted stand-in.

## What a run costs and what bounds it

Approved by the owner on 21 December 2026 for one run: at most USD 3 at Anthropic and USD 2 at
OpenAI, USD 5 in all. A provider is run only if its own limit blocks at or below that amount;
a prepaid balance of USD 5 is not a USD 3 limit. Otherwise its scenarios are recorded as
BLOCKED. A full run is planned at 11
model turns (10 at Anthropic, 1 at OpenAI), all on the cheapest model of each provider. A turn is
several provider requests, and OpenCode retries a failed one up to five times, so that is a
plan, not a bound:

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
the environment by the run and never printed):

```powershell
$env:LIVE_PROVIDER_TESTS = "I-approve-paid-requests"
$env:LIVE_ADMIN_EMAIL = "you@example.com"
$env:LIVE_ADMIN_PASSWORD = [Net.NetworkCredential]::new("", (Read-Host -AsSecureString "Admin password")).Password
pnpm test:live
```

Without the first variable set to exactly that text, `pnpm test:live` runs the same steps
against the scripted stand-in and spends nothing (it then needs `pnpm infra:up` and free host
ports 80, 3901 and 5273, like `pnpm test:browser`).

To leave one provider out (its limit cannot be made to block at its ceiling), also set
`$env:LIVE_SKIP_PROVIDER = "openai"` (or `"anthropic"`). No turn is then sent to it and its
scenarios are recorded as BLOCKED. A missing key without this setting still stops the run.

In live mode the run first reads the control center: it stops before any turn if a credential
is missing or a limit is 0. It then drives the web application itself, in Chromium.

## What is checked

| # | Scenario | Live status |
|---|---|---|
| 1 | Create a chat, choose an allowed agent and model, streamed answer (Claude Code + Anthropic) | NOT RUN |
| 2 | The same with OpenCode + OpenAI | NOT RUN |
| 3 | The same with OpenCode + Anthropic | NOT RUN |
| 4 | Reasoning shown where the model sends it | NOT RUN |
| 5 | Tool calls; the agent writes files in its workspace | NOT RUN |
| 6 | File tree and read-only viewer show those files | NOT RUN |
| 7 | A small application built and served in the sandbox; live preview on port 8080 | NOT RUN |
| 8 | A package installed through the restricted npm mirror | NOT RUN |
| 9 | A follow-up that depends on the earlier turn, in the same agent session and sandbox | NOT RUN |
| 10 | Browser refresh during streaming; no repeated text | NOT RUN |
| 11 | Stop; the partial answer is kept | NOT RUN |
| 12 | A question from the agent, answered inline | NOT RUN |
| 13 | A file and an image attached | NOT RUN |
| 14 | API restart, then the chat continues (manual: stop and start `pnpm dev`, send a follow-up) | NOT RUN |
| 15 | A provider failure is shown as a failed turn, with no fallback and no second execution | NOT RUN with a live provider; covered with the stand-in |
| 16 | Administrator switches a model off and on; emergency stop and resume | NOT RUN |

The run writes a sanitized record (status per scenario, timings, token counts and the three
money figures as the application shows them; no keys, cookies, e-mail addresses or long
message text) to `docs/evidence/`.

## Afterwards

1. Compare the application's figures with the provider's usage page for the test workspace and
   project. Only the provider's page is evidence of actual cost.
2. Disable or delete both keys at the provider.
3. Remove them from `.env` and set both limits back to 0.
