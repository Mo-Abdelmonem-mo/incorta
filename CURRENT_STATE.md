# Current state

Updated 22 December 2026, Batch C+ (final closure, security and live validation) on top of
Batch C. Sections below are in the order the work was done; **where an earlier section says
something a later one changed, the later one is the current word**, and the Batch C+ section is
the current word over all of them. Live requests were made twice, both with the owner's
approval: 21 December (Anthropic, 13 turns) and 22 December (Anthropic 13 turns, OpenAI 13 turns). No paid request was
made in any other batch, and no security scan of the running application was ever started.

## How to read the test names

| Suite | What is real | What is scripted |
|---|---|---|
| `pnpm test` (308 API and 1 skipped, 193 web) | Pure logic and component logic | n/a |
| `pnpm test:backend` (221) | API, PostgreSQL, Redis | The agent |
| `pnpm test:integration` (146) | API, PostgreSQL, Redis, OpenSandbox, the object store, sandbox image, Claude Code, OpenCode and Codex CLIs, the AI SDK harness, the package mirror and public npm | The provider (plain HTTP on the host) |
| `pnpm test:tls` (13) | OpenSandbox and its egress sidecar over HTTPS, and both agent CLIs through it | The provider; the sidecar additionally trusts one throwaway test authority |
| `pnpm test:browser` (33) | The web app in Chromium, API, PostgreSQL, Redis, OpenSandbox, the three agent CLIs | The provider |

All five pass locally on the final tree. CI runs lint, typecheck, build, the first two suites,
a dependency audit and the secret scan; it does not run sandboxes or a browser.

## Live provider validation of 21 December (Milestone 05)

The second run, of 22 December, is in the Batch C+ section.

The owner approved USD 3 at Anthropic, set that as the monthly limit of a dedicated workspace,
placed a test key in `.env` and left OpenAI out. Scenario results, figures and the one
failure are in [docs/LIVE_VALIDATION.md](docs/LIVE_VALIDATION.md). In short:

- **Passed with a live model:** streamed answer, tool calls, files in the tree and viewer,
  a page built and shown in the live preview, a package installed through the mirror, a
  follow-up in the same agent session and sandbox, refresh during streaming, stop with the
  partial answer kept, a question answered inline, a file and an image attached, model switch
  off and on, emergency stop and resume, and a restart of the application between two turns.
  With Claude Code for all of these; with OpenCode for a first turn.
- **Not observed:** reasoning (the model sent none). **Not run live:** a provider refusal
  (covered with the stand-in). **Blocked:** everything on OpenAI.
- **One failure, not a product defect:** antivirus software on this machine (Kaspersky)
  intercepts about half of Docker's outgoing HTTPS connections. The sidecar refused each
  intercepted connection, so the key never went over one; OpenCode's first turn ran out of
  retries and failed, and passed when repeated. See risk 16.
- **Spending:** estimated USD 0.053; USD 1.30 counted against the application's own limit
  (reservations). The provider-reported charge is NOT AVAILABLE here; the owner reads it in
  the Console. That the provider's limit really blocks at USD 3 was not tested (it would
  take spending USD 3); it rests on Anthropic's documentation and the owner's setting.
- No key appears in the application's logs, the run's logs or the evidence files (searched).

Prepared without a provider call, from the providers' public pages on 21 Dec 2026:

- Model identifiers in the catalog exist as written: `claude-sonnet-5-5`, `claude-haiku-5-5`,
  `gpt-5.6`, `gpt-5.4-mini`. That they are accepted with the owner's key was not verified then; Batch C+ lists them for the key.
- Prices: three matched. `gpt-5.6` was wrong in the catalog and is corrected (USD 5 in, 30 out,
  0.50 cached, 6.25 cache write, per million tokens). Claude Haiku 5.5 has two price tiers; the
  catalog uses the higher one, so estimates for it are an upper bound.
- What each agent CLI sends to its provider, recorded over HTTPS with the stand-in: Claude Code
  `HEAD /api/hello` and `POST /v1/messages?beta=true`; OpenCode `POST /v1/responses` (OpenAI)
  and `POST /v1/messages` (Anthropic). No WebSocket was attempted. The credential is added to
  the model `POST` only.
- Spending controls: Anthropic workspace spend limits block (monthly); OpenAI budgets block
  only with "Enforce a hard limit"; both say enforcement is delayed. Not tried.
- `pnpm test:live` drives the checklist through the web app. Run without the approval switch it uses the
  scripted stand-in: 14 steps passed and 3 were not run by design (package install, OpenAI,
  API restart); the record is in [docs/evidence](docs/evidence). Its live prompts have never
  been sent. Of its live-only branches one was run, with the approval phrase and no key in
  place: it signed in, reported both credentials missing and stopped before any turn.

## Changed and verified in Milestone 04

**Tests cannot reach a real provider** (the Milestone 03 incident). Where model requests go is
now stated when the application is assembled and never defaulted: the application is wired to
the real providers, tests to the local stand-in. A missing or unknown setting, a missing
stand-in for a provider, a stand-in that is not a plain origin, and a stand-in under a
provider's domain (trailing dot included) each refuse the turn before a sandbox exists. A
synthetic test key is refused for a real provider and a real key is refused for a stand-in.
The test environment removes `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` before any code reads
them, and test sandboxes can be given no destination except the local host (unit and backend
tests for each case). Not done at network level on the host: nothing stops the API process
itself from resolving a provider; the control is that no test sandbox is allowed one.

**From the Milestone 03 review, now fixed, each with a test:**

| Finding | What changed |
|---|---|
| The limit on turns running at once could be exceeded by one | Turns are admitted under one lock; 12 simultaneous starts across two providers admit exactly the limit |
| One sandbox could use up the mirror's request limit; metadata was buffered | Each sandbox gets its own address, signed by the API; requests without a valid one get 403. Rate (1200 a minute) and concurrency (8, queue 256) are counted per sandbox; metadata is rewritten as a stream; the container has memory and process limits |
| Stored settings that no longer parse fell back to host values | Such a setting blocks new turns (503) and is named in the control center until saved again; an unreadable list of switched-off models counts as all of them |
| The sidecar blanked only the exact key | Hex and Base64 forms (standard and URL-safe, all three alignments) are blanked as well |
| The session cookie had no `Secure` flag | Set when `WEB_ORIGIN` names an HTTPS origin, which then is the only origin the API accepts |
| Emergency stop depended on saving the pause | It stops every running turn even if the pause cannot be saved, and then reports the failure |

**From this milestone's review** (a separate read-only review agent): a download slot in the
mirror was never freed when a sandbox dropped the connection; the stand-in address check missed
a trailing dot; an unreadable list of switched-off models could be replaced by a looser one.
All three are fixed with tests. Open from the same review: risk 12 below. A second review, of
what was changed afterwards and of the live checklist script, found no way to make a paid
request without the approval phrase, and three weaknesses in that script's safety net, now
fixed: its emergency-stop step could have ended another account's turn (it now refuses to
start, or skips the step, when any other turn is running); a timeout could have skipped
putting the application back and writing the record (both now run in a hook that is always
awaited); a failed restore was silent (it is now reported as a failure). It also noted that a
sandbox holding a mirror download open without reading kept its own slot; such a download is
now closed after 60 s.

**Cold start.** A new sandbox took about 22 s. Timing each phase showed 7 s creating the two
containers and 15 s in the sandbox's own start script, which waits that long before trusting a
sidecar certificate that already exists, in case it is left over from an earlier sidecar. A
new sandbox has a new volume, so that wait is now switched off (one environment variable the
script documents). A wrong certificate could only make TLS fail; the HTTPS tests with both
agent CLIs pass with the change.

## Changed and verified in Milestone 05

| Risk named for this milestone | What changed | Evidence |
|---|---|---|
| A stored credential outlived an API that died | Each stored credential carries a lifetime in its name (a turn's maximum working time plus 30 s). The sidecar itself refuses to use it after that, counted from the first request it was used for, and refuses a credential without a lifetime. The time is kept in a file in the sidecar, so a restart of its proxy process does not start it again | Unit test of the names; a sandbox over plain HTTP and one over HTTPS where nothing removes the credential and requests stop reaching the stand-in after the time; a self-check in the image that reloads the sidecar's module to stand for a restart (the proxy process itself was not killed) |
| Emergency stop could miss a turn being admitted | A turn admitted while an emergency stop ran is ended before an agent is started, and a stop is checked once more immediately before the agent call | Backend test that runs the stop in the middle of an admission |
| The sidecar's package upgrade followed the archive of the day | It now installs from Debian's snapshot archive of a fixed date, over HTTPS with signatures checked | Image rebuilt from nothing (27 s) and rescanned: 5 Critical, 118 High, the same packages as before |
| Critical matches in the sidecar | No newer upstream sidecar base exists (the release candidate of 20 Dec is the same Debian 12). No essential package was removed. Unchanged: see the table below | Rescan |
| Preview isolation when hosted | Not built. Stated as a deployment requirement: previews on a separate registrable domain (risk 11) | n/a |

An independent read-only review of these three changes found the restart case and the missing
last check before the agent call (both fixed above) and asked for HTTPS on the snapshot
(done). What it found and is left open is in risks 2 and 12, and two more that hold only
because of how the API uses the sidecar today: the time check runs for requests the credential
was put into a header of (the only kind the API stores), and the sidecar remembers one
credential name at a time (the API removes the old one before storing a new one).

## Changed and verified in Milestone 06

**Where the time went.** Each turn now records, on a monotonic clock, when its sandbox was
ready, when the agent session existed, when the prompt was handed over and when the first
output arrived (`turns.phase_ms`; times only, no content). A second tool lists every call the
harness makes to the sandbox while an agent starts. With the scripted provider, a chat's first
turn took 16.2 s, of which:

| Step | Time | Cause | What was done |
|---|---|---|---|
| Create the sandbox | 6.3 s | Two containers and the sidecar's start | Warm pool: 0.08 s when one is waiting |
| Reinstall the agent's dependencies | 7.2 s Claude Code, 3.7 s OpenCode | The image had the files but not the harness's "already prepared" marker, so every first turn ran `pnpm install` again | The image is now prepared by the harness's own template API, markers included |
| Ten short commands | 2.0 s first turn, 0.8 s every later turn | OpenSandbox's command daemon holds each finished command's stream open for 200 ms | Its documented setting, 20 ms. A test runs 260 commands with up to 1 MB of output, 20 at once, and checks nothing is lost |
| The agent's own start | 0.5 s Claude Code, 3 s OpenCode | Bridge and CLI start; OpenCode starts a local server | Not changed (below) |

**Warm sandbox pool** (`apps/api/src/sandbox/sandbox-pool.ts`, `WARM_SANDBOXES`, 0 to 4,
default 2 for each provider that has a key; 0 switches it off and removes what waits).

| Requirement | How it is met | Test |
|---|---|---|
| Nothing sensitive in an idle sandbox | Created like any sandbox, for one destination, with no credential rule; nothing is written or started in it | Real sandboxes: no credential or binding in the sidecar, key not found in environment, processes or files, empty workspace, no agent process, other sites refused |
| One sandbox to exactly one chat | The claim deletes the row in the statement that selects it (`for update skip locked`) | 12 simultaneous claims on 2 sandboxes get 2; three chats at once with real sandboxes get three different ones |
| Never back into the pool | No code path inserts a sandbox that was handed out | Refill after claims contains none of them |
| Bounded, in the background | One creation at a time, stops at the first failure, never above the configured number | Ten fills at once create exactly the number; a failed creation leaves no row and is retried on the next pass |
| Health check before use | A claimed sandbox must answer within 5 s, else it is removed and the next is tried, at most twice | Dead sandbox removed and the next handed out; all dead: nothing, the turn creates its own |
| Expiry | Replaced after half its lifetime (30 minutes), so none is handed out about to expire | Rows made old are replaced |
| Restart and orphans | Rows are in PostgreSQL. Every pass compares them with the server: rows without a sandbox are dropped; labelled sandboxes that neither wait nor belong to a chat are removed once 90 s old. Nothing is handed out before the first comparison | Fake and real: restart keeps what waits, a chat's sandbox survives, an unrecorded one is removed, a recent one is left alone |
| Limits and isolation unchanged | Same image, user, CPU, memory, process limit and default-deny egress | Container settings read from Docker; a file written in one chat's sandbox is absent from another's |
| Emergency stop | Removes every idle sandbox, including one being created at that moment; none is made until an administrator allows turns again; a pause alone stops refilling | Fake and real sandboxes, and through the control center's endpoints |
| Fallback | Any failure or doubt in the pool returns nothing and the turn creates its own sandbox | Empty pool, other destination, dead sandboxes |
| Visible to administrators | Limits & Security shows size, ready count per destination, whether it refills and the last problem; the overview separates pooled from created sandboxes | Endpoint test |

Measured cost of an idle sandbox: about 6 MB for the container and 67 MB for its sidecar,
0.1 % of one core together. Two per provider is 146 MB. Filling two from empty takes 12 s;
replacing one that was taken, 6 s, one at a time.

**Not done, and why.** The agent is not started ahead of time. Starting it stores the
provider credential in the sidecar and binds a session to one chat's working directory; doing
that in an idle sandbox would put a credential where the brief forbids one. The harness's only
supported preparation ahead of time is the template step now built into the image. OpenCode's
3 s start is its own. Streaming was reviewed and left alone: each event goes to Redis as it
arrives and is read with a blocking read, not polled; the partial answer is saved at most
every 2 s, after the event that triggers it has been sent, which holds the next event back by
one database write. Removing that would save milliseconds and risk the ordering that refresh
and recovery depend on. The browser client received the first text within a few tens of
milliseconds of the server producing it. Time for the browser to draw it was not measured.

**From this milestone's review** (a separate read-only review agent), all three fixed with
tests: the orphan check at start-up could remove a sandbox a turn had just taken (now: age
limit, and nothing handed out before the first check); a dead pooled sandbox could hold a turn
for two minutes (now 5 s, twice at most); the image-preparation script could have skipped a
future recipe step that happened to look like one of the harness's probes (now any step in a
working directory is recorded, and an unknown command stops the build). Left open: with two
API processes on one database the pool could be filled to twice its size; one process is the
supported arrangement (risk 10).

## Changed and verified in Milestone 07

Sign-in is now required for everything. There is no anonymous use and no registration.

| Requirement | What was built | Verified by |
|---|---|---|
| One sign-in for users and administrators | One page for every address of the app. After signing in an administrator lands in the control center, a user in the workspace; a user who asks for `/admin` gets the workspace. Empty form, wrong password, show-password button, Enter to submit, focus back on the password after a refusal | Browser test "keeps everything behind one sign-in", with accessibility checks, also at 390 px |
| Log out, session expiry, protected routes | Sessions last 12 hours and are not renewed. Sign-out from the workspace's account menu and the control center. When any request finds the session gone, the app shows the sign-in page with "Your session has ended", and sends nothing twice | Backend "ends a session when it expires and when its owner signs out"; browser test of the Users screen; web unit test of the transport |
| No unauthenticated access to workspace resources or agent execution | `POST /api/session` no longer creates an account: it answers 401 without one. The one place a cookie becomes an identity requires an e-mail address and an enabled account, on every request. Every route except the health check and sign-in needs a session | Backend "answers 401 on every route when no session is sent, and creates no account": 26 routes, among them chats, turns, streams, files, attachments, sandbox status and every control-center route |
| Create users (administrators only) | Users screen and `POST /api/admin/users`. The role is always `user`; the server makes a 20-character password and returns it once. Extra `role` or `password` fields are ignored; a duplicate address is 409 | Backend (3 tests); browser test |
| Status, creation date, activity, usage | Per account: status, created, last sign-in, open sessions, chats, turns, charge (reservation accounting, from existing turn records) | Backend; browser test |
| Enable and disable | Disabling ends the account's sessions, stops its running turn (kept as cancelled, `stopped_by_admin`) and refuses sign-in with the same words as a wrong password. Enabling restores it with its chats | Backend "disables an account at once" and "checks the account on every request"; browser test from the user's own browser |
| Reset a password | A new server-made password, shown once; the old one stops working and every session of the account ends. Never in the audit log, the list or the application log (asserted) | Backend; browser test |
| Revoke sessions | Ends every session of that account and no other | Backend; browser test |
| Own password | A user replaces the password they were handed (current one required, 12 characters minimum, rate-limited); their other sessions end | Backend; browser test |
| No privilege escalation, no role change, no administrator lockout | No route takes or changes a role. Disable, reset and revoke are refused (403) for every administrator account, one's own included: administrators are created and reset only on the host with `pnpm admin:create`, which also re-enables. A regular user gets 403 on all 6 user-management routes | Backend "keeps every user-management route for administrators", "leaves administrator accounts alone" and "keeps an existing administrator working" |
| Ownership on the backend | Unchanged rule, now tested across accounts: 13 routes of another user's chat (read, rename, send, usage, stream, stop, answer, sandbox, files, file content, attachment read and delete, delete) answer 404 to another user **and to an administrator** | Backend "keeps each user's chats, turns, streams and attachments from every other account" |
| Existing administrator credentials | Unchanged: same table, same hash format, same command | The dev administrator signed in after the migration (below) |

**Migration policy for anonymous chats.** Migration `0006` only adds `users.disabled_at`.
Nothing is deleted or reassigned. Accounts from before this change have no e-mail address;
they and their chats and turns stay in the database and in the usage figures, shown in the
Users screen as one "Before accounts" summary. No session of theirs is accepted any more, they
cannot be given a password or enabled, and **their chats are never handed to another account**.
(Backend "keeps chats from before sign-in was required".) In the development database this
concerns 16 accounts and the 13 turn records of the live run; it held no chats. A copy of that
database from before the change is in the ignored local folder.

**Limits of this milestone, stated plainly.**

- **The preview is not behind the sign-in.** It is served by the sandbox on another origin
  (`127.0.0.1:<port>`), which the session cookie never reaches. Its address is given only to
  the chat's owner, but anyone who can reach that port on the machine can load it. This is the
  existing limitation of risk 11 and choice 10, not closed here.
- Revoking sessions did not stop a turn the user had already started. **Changed in Batch A:**
  revoking, and resetting a password, now stop the account's running turns (below).
- No self-service password reset, no e-mail, no single sign-on, no second factor, no password
  expiry and no forced change of a handed-out password.
- An administrator who knows a handed-out password could sign in as that user until the user
  changes it. Each reset and creation is in the audit log.
- Rate limits are per API process and start again when it restarts (unchanged).
- The Users screen is a fifth control-center screen. The reference names four; the owner's
  brief for this milestone asked for it. (Batch A added two more: seven in all.)

## Changed and verified in Batch A (skills, model routing, effort, fallback)

Everything in this section was verified with the **scripted provider**. No request went to
Anthropic or OpenAI, so nothing here says what a live provider does with these settings.

**Inventory of AI operations, taken before any route was made.** This application starts a
model request in exactly two places, and both are agent turns: a user's chat turn and an
administrator's playground turn. Those are the two routed operations. Everything else is
either not a model request or not ours to route:

| Activity | Who makes the request | Routed? |
|---|---|---|
| Chat turn, playground turn | This application, through the agent | Yes: the two operations |
| Planning, coding, tool use, debugging inside a turn | The agent, on the turn's one model | No. The pinned adapters take one model per turn |
| Claude Code's session title (one extra request on a session's first turn, same model; observed) | The agent | No. It cannot be switched off or given another model through the adapter |
| OpenCode's title request | Switched off (Milestone 06) | n/a |
| Chat title in the sidebar | Nobody: cut from the first message | n/a, deterministic |
| Choosing skills for a turn | Nobody: keyword rules | n/a, deterministic |

No classification, summarisation or other auxiliary model call was added.

**What each adapter can really be told** (observed in the provider request, pinned versions):

| Setting | Claude Code 1.0.215 | OpenCode 1.0.214 |
|---|---|---|
| Skills | Harness `skills` → `~/.claude/skills/<name>/` | Harness `skills` → `~/.agents/skills/<name>/` |
| Effort low, medium, high | `effort` → `output_config.effort` | `reasoningVariant` → `reasoning.effort` (OpenAI), `output_config.effort` (Anthropic) |
| Largest answer | `CLAUDE_CODE_MAX_OUTPUT_TOKENS` → `max_tokens` | No setting: **refused**, not dropped |
| The agent's own repeats of a failed request | `CLAUDE_CODE_MAX_RETRIES` | No setting: **refused**. It repeats about 5 times over about 85 s |
| A second model inside one turn | No | No |

| Requirement | What was built | Verified by |
|---|---|---|
| Versioned skills registry, administrators only | Tables `skills`, `skill_versions`, `skill_categories` (migration `0007`). Import, list, view a version and its files, enable, disable, compatible agents, rules, categories. A version is never edited; the same content again is refused | Backend `skills` (18 tests): 401 and 403 on every route, nothing stored for either |
| Import validation | `SKILL.md` front matter (name, description), at most 64 files, 256 KiB each, 1 MiB in all, a fixed list of text file types, UTF-8 only, relative paths without `..`, drive letters, hidden characters or duplicates that differ only in case or encoding, SHA-256 per file and per package, a declared hash that does not match is refused. The host command refuses symlinks and junctions | 115 unit tests; backend "refuses a package that breaks a rule"; an HTTP body beyond the limit is cut off with 413 |
| Version history and rollback | "Use this version" puts any stored version in use; going back is choosing an older one | Backend; integration (below); browser |
| Activation rules, no user choice | Per skill: every turn, or the categories whose keywords appear in the message as whole words; a skill given once stays for the chat. No model is asked. An administrator can try the rules on a sample message | Unit; backend; browser "Try the rules" |
| Real provisioning in the sandbox | The harness's `skills` setting writes the active versions into the sandbox as the sandbox user before the agent starts | Integration: file content read back from inside real sandboxes for Claude Code and OpenCode; a newer version replaces the files, a rollback puts the old ones back, disabling removes the folder, an agent the skill is not approved for never gets it |
| Recorded versions and outcome | Each turn records the skills it was given (name, version, hash, reason) and whether the adapter reached the point where they are written | Backend; integration (`provisioned`); shown under the answer |
| Tampered content | A stored version whose content no longer has its hash is held back and reported, never handed to an agent | Backend "holds back a version" |
| Central routing configuration | Per operation: on or off, the pair a new chat starts with, ordered fallbacks, allowed providers and agents, effort, largest answer, the agent's repeats, longest turn (never above the host limit), a budget, an instructions version. Every change is audited | Backend `model routing and fallback` (16 tests); browser |
| The user's choice is kept | The chat keeps the agent and model its user chose. What the route does not allow is not offered for new chats; an older chat on a pair no longer allowed gets no turn (409) rather than another model | Backend "limits what a user may choose" |
| Profiles with real parameters | Fast: Haiku, low effort. Balanced: Sonnet, medium. Quality: GPT-5.6 Sol, high. Economy: GPT-5.4 mini, low. A chat started from a profile runs with its effort and, for Claude Code, its answer size, while the profile still names that pair | Backend; integration: `output_config.effort`, `reasoning.effort` and `max_tokens` read from the provider request for Claude Code, OpenCode with OpenAI and OpenCode with Anthropic |
| Unsupported parameters | Refused with 422 when a route or profile is saved, and with 409 when a turn would start with a stored setting its agent cannot pass on | Unit; backend (two tests); integration; browser (saving is switched off and says why) |
| Effective settings in the turn record | Operation, profile, effort, answer size, repeats, longest turn, instructions version, skills, every attempt with its reason. No credential and no message text (asserted) | Backend |
| Fallback before execution | Requested model switched off, or set aside by the breaker: the first usable fallback of the same agent and provider runs the turn | Backend |
| Fallback during an outage | The provider answers 408, 429, 500, 502, 503, 504 or 529 and the turn has produced nothing: the same model again (0 to 2 times) or the next fallback (0 to 3), in the same sandbox | Backend; integration with the real Claude Code CLI; browser through the Playground |
| Never after side effects | After the first piece of output, a stop, a refused request (4xx) or a failure of unknown cause the turn ends, keeps its partial reply, and nothing is run again | Backend "never runs a turn again after…"; integration "does not treat a refused request as an outage", both agents |
| Budget across attempts | Each attempt holds its own reservation; an attempt that the provider limit or the operation's own budget has no room for is not made; an operation's budget counts that operation only | Backend "holds a reservation for every attempt" |
| Circuit breaker with recovery | Per model, in memory: open after N outage answers in a row, one turn let through after the cooldown, closed when it works, open again when it does not. Manual reset, audited | Unit (6); backend "sets a model aside…" |
| No bypass | A fallback is checked like the requested model: switched off, not allowed for the operation, without a credential or with an open breaker means it is skipped. Another agent or another provider is never used | Backend "never crosses to another provider or agent" |
| Requested versus effective model | In the turn record, the audit log (`turn_routed`) and under the answer | Backend; browser |
| Session revocation stops running turns | Revoking an account's sessions, and resetting its password, now also stop that account's running turns (kept as cancelled, `stopped_by_admin`, partial reply kept); other accounts' turns go on | Backend "revokes a user's sessions and resets a password…": two users with running turns, only the revoked one's turn is stopped. The same call after a password reset is not separately tested |
| Screenshot without a password | The Users screenshot is retaken with the issued password covered | `docs/screenshots/27-admin-users.png`. The earlier picture, which showed a disposable password of the test database, is still in Git history: history was not rewritten |
| Existing defect fixed | A first turn that failed left the agent's bridge on its port, so the chat's next turn could not start. The turn now keeps the handle to rejoin it | Integration "leaves the chat able to take the next message" |

**UI UX Pro Max.** Imported into the development database as the first approved skill, enabled
for Claude Code under the category "Interface and design". Its licence is MIT (© 2024 Next
Level Builder). Only its `SKILL.md` is imported: the full package is 68 files and 3.6 MB,
beyond the registry's limits, and its search scripts need Python, which the sandbox image
does not have (the text itself says to work from its rule list in that case). It is not in
this repository. Its paths assume `~/.claude/skills`, so it is not offered to OpenCode.

**Limits of this batch, stated plainly.**

- **Nothing here was run against a live provider.** That a real model honours `effort` or a
  smaller `max_tokens`, and how a real outage looks to each agent, is not verified.
- Fallback never crosses providers or agents, so it does not help when a whole provider is down.
- Outage detection reads the status out of what the two pinned adapters throw. A new adapter
  version that words its error differently would be treated as an unknown failure: no fallback,
  which is the safe side.
- **The fallback model sees the user's message twice.** The agent's session keeps the message
  of the attempt that failed, and the next attempt sends it again in the same session. No tool
  ran and no file changed in between (that is the condition for a fallback), but the request
  to the second model is slightly larger and the conversation holds the message twice. Observed
  with Claude Code and pinned in the integration test; a later turn that follows a failed one
  behaves the same way.
- An OpenCode turn meets an outage only after its own retries, about 85 seconds in the test.
- The attempt that is given up is charged its full reservation; the provider may have charged
  nothing for it. The accounting errs high.
- The breaker and its counts are per API process and forgotten on restart.
- Skills are text. No binary assets, and nothing checks what a skill's instructions tell an
  agent to do: approving a skill is an administrator's judgement. Skill scripts, if an agent
  runs them, run inside the sandbox with the sandbox's limits.
- A skill's files are written on every turn that gets it; a turn that fails before the agent
  starts records `not_reached`.
- **The preview is still not behind the sign-in** (risk 11). Release blocker for the
  infrastructure batch. No temporary proxy was added.

## Changed and verified in Batch B (providers, cross-agent fallback, Codex, snapshots, preview gateway, full skills, operations)

Everything in this section was verified with the **scripted provider**. No request went to
Anthropic or OpenAI, no security scan was started, and nothing here says what a live provider
does. Codex and every OpenAI path have never run against the real service.

**Requirement by requirement**

| Area | State | Evidence |
|---|---|---|
| Providers & API Keys screen: add, enable, disable, remove, store, replace, revoke | Done | `providers.backend.test.ts` (17); screen logic unit-tested; browser `providers.e2e.ts`: a key is stored, only its fingerprint is shown, it is revoked |
| Keys encrypted at rest, master key on the host | Done: AES-256-GCM, provider id and key version as associated data, 32-byte `CREDENTIAL_MASTER_KEY` in `.env` | A row copied to another provider, a flipped byte in ciphertext, nonce or tag, and a different master key each give "undecryptable"; no master key: storing is refused (503) and the environment key still works |
| Keys never returned | Done | The three stored values searched (plain, hex, Base64, prefix, suffix) in every response, the logs, the audit log, the tables and Redis: absent. A malformed request body is not echoed |
| Environment keys as bootstrap | Done | A provider with no row uses the environment key, as before |
| Integration with broker, catalog, budgets, routing | Done | Turn admission, the warm pool, the agents list and the routing view read the same registry; disabling or removing a provider stops its turns (`disabled`, `provider_not_configured`); spending limits unchanged, still from `.env` |
| Connection test, model discovery | Done for Anthropic and OpenAI (`GET` model list). Discovery never changes the catalog | Against the stand-in: the right header per provider, 401/500/garbage/2 MB mapped to names. **The real request shapes were not run** |
| SSRF, arbitrary destinations, redirects | Done by construction: there is no destination field. `baseUrl`, `url`, `host`, `headers`, `path` are refused on every route (422); redirects are errors | A 302 to a second local server: that server receives nothing |
| Google, OpenRouter | **Not built.** The provider list is a typed table; nothing claims them | n/a |
| Fallback across agents and providers | Done | Claude Code on Anthropic → Codex on OpenAI on real sandboxes: new sandbox, files there, old sandbox gone, each provider saw only its own key, the message sent once, the earlier conversation present (`continuity.integration.test.ts`) |
| Selected agent and model preserved | Done | The chat keeps its pair; the next turn returns to it (same test, and `routing.backend.test.ts`) |
| Skip unavailable providers | Done | A link with no credential, switched off or with an open breaker is passed over and named in the turn record |
| Breaker state in Redis | Done: decided in memory, written through, loaded at start | `availability.backend.test.ts` (3): a second instance on the same Redis, which is what a restarted API is, finds the breaker open, keeps it for the rest of the cool-down, then lets one attempt through. The API process itself was not killed and started again |
| Duplicated user message on fallback | Fixed | The fallback model's request holds the message once (was twice; the old test pinned the defect) |
| Sessions never assumed portable | Done: a new session every time the agent, model or provider differs | Follow-ups on the same pair still continue the same session and sandbox |
| Old credential revoked before the new one is active | Done, in that order, in the runner | The order is in the code; **not asserted by a test of its own** |
| Fallback only when provably safe | Done: outage status **and** silent stream **and** unchanged workspace fingerprint | Scripted runner: a changed workspace, and one that could not be compared, both end the turn with one run. Real sandbox: no second model after a tool ran |
| Shared deadline, bounded attempts, cumulative reservations | Kept from Batch A | `routing.backend.test.ts` (17) |
| Requested and effective agent, provider, model, reason | Done | Turn record, audit row and the line under the answer |
| Codex through the pinned adapter, in OpenSandbox | Done: `@ai-sdk/harness-codex` 1.0.213 (Codex CLI 0.172.0) | `codex.integration.test.ts` (5): a turn, a follow-up in the same session, a shell command as uid 1000, effort in the request, an outage classified, stop |
| Switching agent and model in a chat | Done, between turns | Claude Code → OpenCode → Codex in one chat on real sandboxes, files and conversation kept; refused during a turn (409) |
| Concurrent workspace changes | Prevented: one turn per chat; a save and a turn exclude each other on the chat's row lock | A turn sent while saving: 409 `workspace_busy`; both at once: one goes first, nothing lost |
| Object storage, idle stop, restore | Done: MinIO in Compose; default 15 minutes idle | Idle sweep on a real sandbox: saved, read back, hash matched, sandbox removed; next message restores files and a link into a new sandbox |
| Snapshot metadata | Owner, version, SHA-256, bytes, entries, archive format, sandbox image, reason | `workspace_snapshots` table |
| No credential in a snapshot | Done: only `/workspace` is packed | The stored object searched for both canary keys, the agent's directory and the prompt text: absent |
| Archive validation | Paths, entry kinds, hard links, nothing beneath a symbolic link, sizes, entry count, decompression bound | `workspace-archive.test.ts` (8), without unpacking anything on the host |
| Interrupted upload, corrupted snapshot, failed restore | Done | A failed upload and a copy that reads back differently both keep the sandbox running; a damaged newest copy falls back to the one before; with none usable the turn fails as `workspace_unavailable`, nothing half-restored, and only the owner can choose to start empty |
| Last workspace never destroyed unverified | Done | The sandbox is removed only after the stored copy matched its hash |
| Lifecycle in the UI and the warm pool | Status pill and a line under the chat header ("stopped, files saved", "saving"), the Files and Preview panes, the sandbox list in the control center; a restore takes a pooled sandbox | Wording unit-tested; **the stopped state was not looked at in a browser** |
| Preview: authenticated, owner-only, HTTP, WebSocket, assets | Done | `preview.backend.test.ts` (18): owner's page, asset, a 200 KB POST and a WebSocket echo pass; another user 404, no session 401, foreign Origin 403 |
| Short-lived, scoped, revocable | 160-bit capability in the host name, 10 minutes, renewed while the pane is open | Stops serving after sign-out, session deletion, a disabled account, a deleted chat and expiry; an open WebSocket is closed. **Cut-off takes up to about 3 s, not instant** |
| Open proxy, SSRF, token leakage | The target comes from the chat's sandbox on the server; absolute URLs, `//host`, `CONNECT` refused; cookies, authorization and forwarding headers never reach the sandbox | Same file |
| Direct access to sandbox ports | **Not closed locally** (see blockers) | The browser is never told the address; the status response no longer carries it |
| Live reload and interactive previews | WebSocket proxying is tested with an echo server | **A real dev server's hot reload through the gateway was not run** |
| Full UI UX Pro Max skill | Done: `SKILL.md`, data and scripts (45 files, 3.3 MB); the package's own tests and Python cache folders (26 files) are left out by the import. In the development database it is version 2, **stored and not in use**: version 1 (`SKILL.md` alone) stays active until the owner activates the package | Real sandbox, Claude Code, scripted provider: the agent's shell tool ran the package's own `scripts/search.py "form error validation" --domain ux -n 2` against its data files, exit 0, with results; the turn records the skill as used. **Whether a real model chooses to run it is not known** |
| Pinned Python | Python 3.13 from the image's Debian release, asserted at build | `python3 --version` in a real sandbox |
| Bounded, validated bundles | 64 files, 1 MiB each, 4 MiB in all, text extensions only | `skills.backend.test.ts` (22), `skill-package.test.ts` |
| Scripts only in the sandbox, no extra network, key or privilege | Done | A skill's script run by the agent's shell tool as `node`; from that sandbox Python cannot reach the internet and the environment holds no key |
| Provisioned versus used | Done | A turn that did not touch the skill records `skillsUsed: []`; one that ran its script records it |
| Sandbox inventory with owner, state, age, resources; stop, snapshot, delete | Done, audited, administrators only | `operations.backend.test.ts` (7) against a stand-in lifecycle; **the three actions were not run from the screen against a real sandbox** |
| Per-chat usage, cache tokens, estimated cost | Done: in the control center and a total in the chat | Same file; unit tests |
| Charts, provider and model health | Four small charts with the numbers in a table; health from the registry and the breaker | Unit-tested helpers |
| Password-reset cancellation test | Added | `accounts.backend.test.ts` |

**Adapter and provider compatibility, as observed** (pinned versions, scripted provider):

| | Claude Code | OpenCode | Codex |
|---|---|---|---|
| Providers | Anthropic | Anthropic, OpenAI | OpenAI |
| Endpoint | `POST /v1/messages` | per provider | `POST /v1/responses` |
| Streaming text, tool calls | Yes | Yes | Yes |
| Follow-up in the same session | Yes | Yes | Yes |
| Stop | Yes | Yes | Yes |
| Questions to the user | Yes (tested) | **Not verified**: no test drives one | **Not verified**: Codex offers `request_user_input`; no test drove it |
| Effort | low to max | yes | low, medium, high |
| Largest answer, own repeats | Yes | No | No (refused, not dropped) |
| Skills directory | `~/.claude/skills` | `~/.agents/skills` | `~/.agents/skills` |
| Own sandbox | n/a | n/a | Switched off by the adapter: the container is the boundary |
| Attachments | Copied into the workspace | Same | Same; **not tested with Codex** |
| Reported cost | Yes | No | No; tokens are reported |

**Security findings and release blockers of this batch**

1. **Sandbox preview ports are still published on loopback without a token** (was risk 11,
   narrowed). The browser no longer learns or uses them and nothing off the machine can reach
   them, but any local process can. OpenSandbox's Docker runtime has no per-port access token.
   **Release blocker for a shared or hosted machine** until sandbox ports are firewalled to the
   gateway only.
2. **The preview frame has no same-origin rights**, so a dev server that needs CORS for module
   scripts or hot reload may not work through it. Not run with a real dev server. Giving the
   frame same-origin rights on its own preview origin is an owner decision.
3. **Preview revocation is polled** (session, account and ownership re-read at most every 2 s;
   open sockets swept every second), so access ends within about 3 s of sign-out, not at once.
4. **An undecryptable stored key, or a missing master key, falls back to the environment key**
   and says so in the status. One line changes this to "no key at all". Owner decision.
5. **The object store image is `cgr.dev/chainguard/minio:latest` pinned by digest**: MinIO's own
   images are no longer published on Docker Hub or Quay. A digest pins the bytes, but there is
   no version tag to read. MinIO is AGPLv3; it runs unmodified as a separate service.
6. **The import route buffers up to 8 MiB before the sign-in is checked** (2 MiB before).
7. **UI UX Pro Max's licence is not established from the copy on disk** (no licence file,
   version or origin in it). Its publisher's repository states MIT; that was not matched to this copy.
8. **Found by the browser suite and closed: the Vite development server answered any
   `*.localhost` page with permissive cross-origin headers**, so a preview page could read the
   body of an API answer it asked for. No cookie went with such a request (it got 401
   `not_signed_in`), so nothing of a user's was readable; the development server's cross-origin
   answers are now off (`server.cors: false`) and the test expects the request to be refused.
   The production build is served without that server.
9. Unchanged from before: local infrastructure secrets must be rotated before any hosted
   deployment (risk 17); the sidecar's remaining scanner matches; no security scan has been run.

**Cost of this batch**

- Sandbox image 1.52 GB → 2.19 GB (Codex bridge and CLI, Python).
- One more container (object store, 512 MB memory limit) and a volume.
- A fallback, a switch or a restore costs one sandbox start (about 6 s cold, well under 1 s
  from the pool) plus packing and unpacking the workspace; a turn with a fallback chain takes two
  extra commands in the sandbox for the fingerprints. Not benchmarked.
- A workspace over `WORKSPACE_SNAPSHOT_MAX_MB` (256 MB) cannot be saved or moved: its sandbox
  is kept until it expires, and a fallback or switch for it fails as `workspace_unavailable`.

## Changed and verified in Batch C (security audit, release blockers, acceptance evidence)

No paid request was made in this batch and no scan of the running application was started. Every
test below used synthetic keys and the local stand-in provider. The requirement-by-requirement
record is [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md); the unexecuted hosting runbook is
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). Words used: FIXED means changed and shown by a named
test; NARROWED means part is closed and part is open; OPEN means not changed.

**The Batch B release blockers**

| Blocker | Now | Evidence |
|---|---|---|
| An unreadable stored key fell back to the environment key | FIXED. The provider has no key until the stored one is revoked or replaced | `providers.backend.test.ts` › "without the host key, or with another one..." |
| Revoking or replacing a key did not touch turns already running on it | FIXED. Their turns are stopped first; while they stop no key is in effect; then the new state applies. If the stored state cannot be read every key is withdrawn and the read is retried | same file › "stops the turns running on a key before the key that replaces it takes effect..." and "withdraws every key when the stored state cannot be read..." |
| No way to change the master key | FIXED. `pnpm --filter @incorta/api credentials:rekey`, all rows or none | same file › "moves stored credentials to a new host key, all or none..." |
| Direct sandbox ports | NARROWED. The command service (port 44772, also through the server's `/proxy` route, which asks for no server key) now demands a per-sandbox token of which the sandbox holds only a hash. **Still open:** the preview port 8080 is published on loopback and is also reachable through the server's `/proxy/8080` route, so a local process can read a preview without the gateway. The pinned runtime offers no setting for it | `sandbox-access.integration.test.ts` (9 tests) |
| Preview frame without an origin; hot reload unproven | FIXED. The frame has its own origin; start-up refuses a preview domain on the application's site; a real Vite project's page, modules, socket, `js-update` and `full-reload` pass through the gateway | `preview-hmr.integration.test.ts`; `workspace.e2e.ts` (parent, cookie and service-worker probes) |
| Sign-out and previews | Shown: the open socket closes and requests turn 404 within about 3 s | `preview.backend.test.ts` |
| Skill import read 8 MiB before the sign-in check | FIXED, and the same for attachment uploads | `skills.backend.test.ts`, `workspace.backend.test.ts` |
| Fallback on a silent stream and unchanged files only | FIXED. It now also needs proof that the model produced nothing in a stream that was watched; otherwise the turn ends as `continuation_required` and nothing is run again | `routing.backend.test.ts` › "does not move on, and asks the user to continue..."; `routing.test.ts` |
| Snapshot cleanup | FIXED: removals drain with idle stop off, one failing delete no longer blocks the rest, objects no row refers to are removed after an hour | `continuity.integration.test.ts` › "stored copies that nothing refers to" |
| Object store image and licence | Reviewed: Chainguard build of MinIO `RELEASE.2026-12-21T00-09-29Z`, runs as uid 65532, AGPLv3, unmodified, reached only over its S3 API by the API process. One High match (glibc, not reachable here). Publishing the source offer is the distributor's duty if this is ever offered to others as a service: owner decision |
| Codex "model metadata not found" | Documented, not silenced (changed for GPT-5.6 in Batch C+, below). The pinned Codex CLI 0.172.0 ships no metadata for `gpt-5.4-mini` nor for `gpt-5.6`, so both run on its generic profile: no default reasoning effort, no `apply_patch` or tool-search tool, a generic base prompt. Turns complete. The only supported way to silence it is a hand-written model catalog, which would assert metadata nobody validated | probe scripts, not a test |

**Findings of the audit and what was done**

| # | Severity | Finding | Now |
|---|---|---|---|
| C1 | Medium | A sandbox holding a provider credential could send that provider any request under a key of its own (data out to somebody else's account), on any path, and on any port or protocol | FIXED. The sidecar delivers to a credentialed host only the request the credential was put into, closes TLS it cannot read, and lets nothing but TCP 80/443 and the mirror leave. `https-injection.tls.test.ts` (12), `credential-containment.integration.test.ts` |
| C2 | Medium | A crafted workspace archive could make the host's check and `tar` disagree (bad header checksum, a "file" named like a directory, non-octal size) and so carry an unchecked entry | FIXED, each with a unit test in `workspace-archive.test.ts` |
| C3 | Medium | One account could take every running-turn place; chats, attachment storage and open streams were unlimited | FIXED: `MAX_ACTIVE_TURNS_PER_USER` and four more limits. `turns.backend.test.ts`, `hardening.backend.test.ts`. **Open:** no per-account spending limit |
| C4 | Medium | Sign-in limits were one shared bucket; a third party could lock an account | NARROWED: counted per address, per account and address, and per account at ten times the limit. **Open, by choice of design:** someone with ten addresses can still keep an owner out for 15 minutes |
| C5 | Medium | `/api/health` opened new database and Redis connections on every call | FIXED: shared connections, one check at a time, short cache |
| C6 | Low | Requests that change something relied on the Origin header alone | FIXED: `Sec-Fetch-Site` and a JSON content type are required as well; API answers carry no-frame, no-sniff and a closed content policy; the app refuses to be framed |
| C7 | Low | The earlier conversation handed to a new session could close its own marker | FIXED: a random marker per hand-over |
| C8 | Low | Expired sessions were never deleted | FIXED |
| C9 | Info | PostgreSQL was pinned at 18.1 (68 High matches in the server, fixed in 18.7) | NARROWED: 18.7 by digest; the development database was backed up first and kept its data. Rescanned: 1 Critical (krb5-libs) and 9 High (busybox), all in the image's Alpine packages with fixes published; before, 10 and 184 |
| C10 | High by scanner, on the key's path | The sidecar's TLS used OpenSSL 3.4.1 bundled in a Python wheel | NARROWED: cryptography 48.0.1 and pyOpenSSL 26.2.0, hash-pinned; OpenSSL 4.0.1. Rescanned: the image is at 5 Critical and 115 High (118 before); **cryptography 48.0.1 itself still matches four High advisories, fixed in 49.0.0 and 50.0.0, which were not tried**; mitmproxy, tornado and msgpack matches are unchanged. **This build has never carried a connection to a real provider** |
| C11 | Critical by scanner | OpenSandbox server image 1.3.1: 19 Critical matches; it runs as root with the Docker socket | OPEN. 16 are libcurl, used by no Python module in it; one is CPython's certificate denylist. Only a newer upstream image changes this: owner decision |
| C12 | Low | A preview setting meant for `co.uk`-style endings could place previews on the application's own site | FIXED in the final review |

Not exploited does not mean absent. No dynamic scanner was run; the route-by-route authorization
review found nothing above Medium, and that is a review, not a proof.

**Scanners run** (raw output kept outside the repository): Gitleaks 8.30.1, 0 findings in 90 of
the 92 commits it reported scanning and 0 in the working tree; `pnpm audit`, 0 advisories in 581
packages; Grype 0.124.0 on eight images and the lockfile (lockfile 0; sandbox image 22 Critical
and 189 High, all inside the sandbox boundary or Windows-only; sidecar 5 Critical, the four
recorded CVEs; none flagged as known-exploited; the sidecar and PostgreSQL were scanned again
after their changes, figures in C9 and C10; the other six were not changed); Semgrep 1.189.0 Community with metrics off, 6
findings, none a defect. Semgrep's community rule packs are thin: this is not an OWASP audit.

**Runtime skills.** The UI UX Pro Max package in the registry was compared with its publisher's
repository: tag `v2.15.0`, MIT licence file present there. 44 of the 45 imported files are
byte-identical to that tag; the 45th (`SKILL.md`) is not a committed file but equals what the
publisher's installer renders from its templates at that tag. Its scripts open no network
connection and start no process; one option writes files under a directory it is given.
Verdict: PARTIALLY VERIFIED. **Version 2 stays imported and not in use**; version 1 (one
file) is still the active one. That ordinary users cannot choose, change or override skills,
that selection is by rule, that a script runs only in the sandbox, and rollback, are shown by
the existing `skills.backend.test.ts` and `routing-skills.integration.test.ts`.

**Image understanding.** A picture attached to a message is now sent to the model as an image
part, by all three agents, as well as being copied into the workspace
(`image-input.integration.test.ts`: the request body the stand-in received carries the image).
**No real model has been shown a picture.**

**Live provider validation: BLOCKED in this batch.** The owner's authorization is a total of
USD 3 at Anthropic and USD 2 at OpenAI including what was spent before. What the provider has
charged so far, what is left, and whether a dedicated OpenAI project with an enforced limit
exists, can only be read in the providers' consoles. Nothing was sent.

**Independent QA.** Browser QA: the `incorta-local` entry is unchanged (read-only, sign-in
only, contexts `default`, `admin`, `user`); it does not list the preview gateway's origin, so
it cannot load a preview frame. Security QA: `incorta-local` is registered and **disabled**,
its engine has no model configured, and no run exists; its target is the separate
`security-qa-server` with its own database, no provider key, zero budgets and no object store.

**An answered question was shown as unanswered: FIXED.** After the user answered an agent's
question the turn went on correctly, but the conversation then said "This question was not
answered before the turn ended", because the harness does not repeat the answer in its stream
and the backend tests' stand-in did. The live runs had checked that the turn went on, not what
the card said. The answer is now kept in the conversation and survives a reload; what is typed
into a field the agent marked secret is replaced before it is stored. Shown by
`agent-turn.integration.test.ts` (it failed before the fix) and `workspace.e2e.ts`, both with
Claude Code and the scripted provider; the corrected card was not seen live or with OpenCode.

**Test results.** Not one single run: the full integration, browser and TLS runs came first, and
two changes followed. After the catalog entry `gpt-5.6` was renamed, the integration files that
involve it or Codex (15 tests) ran again. After the answered-question fix, unit, backend, the two
integration files that ask a question (13 tests) and `workspace.e2e.ts` (14 tests) ran again.

| Suite | Result |
|---|---|
| Typecheck (API, web), lint | clean |
| Web unit | 186 passed (14 files) |
| API unit and backend | 500 passed, 1 skipped (the skill reader's symbolic-link case: this Windows host may not create a link; CI's Linux runner runs it); 29 files: 298 unit, 202 backend |
| The same as CI runs it (no sandbox server, no object store) | 500 passed, 1 skipped |
| Integration (real sandboxes, real agent CLIs, stand-in provider) | 105 passed (15 files) |
| TLS | 12 passed |
| Browser | 27 passed (Chromium, 9.7 minutes). A second run, made to rewrite the screenshots, failed once in `switching.e2e.ts`: a narrow-screen overflow check, probably read in the instant after the resize (it failed 2 runs of 5 before the change). The check now waits for the layout; the file then passed 5 runs of 5. The full suite was not run a third time. |
| Builds | API and web: exit 0 |

**Release blockers that remain**

1. The preview port of each sandbox is reachable on the machine without the gateway (above).
2. The OpenSandbox server image's scanner matches, with the Docker socket (C11).
3. The local infrastructure secrets (risk 17): a rotation procedure is written in
   docs/DEPLOYMENT.md and has not been performed, as the owner asked.
4. No live run on this tree: the new sidecar TLS build, image input, Codex and every OpenAI
   path have never met a real provider.
5. Linux, a clean second machine, and any browser but Chromium are unverified.

## Changed and verified in Batch C+ (final closure, security, live validation)

Requirement by requirement: [docs/ACCEPTANCE.md](docs/ACCEPTANCE.md). FIXED means changed and
shown by a named test; NARROWED means part is closed and part is open; OPEN means not changed.

**Security**

| Item | Now | Evidence |
|---|---|---|
| Preview port reachable on the machine without the gateway | FIXED. The port is still published on loopback, but a guard in the sidecar joins a connection only for a caller that signs its challenge with the sandbox's preview key, which only the API can derive. The server's `/proxy` route gets nothing either | `sandbox-access.integration.test.ts` (19), `preview-guard.test.ts` |
| Sign-in lockout by many addresses (C4) | NARROWED. A browser that signed in to the account before has its own strict limit, untouched by strangers; all are forgotten when the password changes, sessions are revoked or the account is disabled. **Left:** on a browser the account never used, ten or more attacking addresses still keep the owner out for 15 minutes. Five stolen device cookies raise the worst case from 50 to 75 guesses a window. No administrator action clears a limit | `hardening.backend.test.ts` |
| No per-account spending limit (C3) | FIXED. An administrator sets it; it is checked under the same lock as the provider limits, fails closed when unreadable, and can only tighten | `account-limits.backend.test.ts`, `users.e2e.ts` |
| OpenSandbox server image and the Docker socket (C11) | NARROWED. The container has no capabilities, no privilege gain, 1 GB and 512 processes. **Left:** it still holds the Docker socket, which is control of the host, and its image still has 19 Critical and 168 High matches. No newer stable version exists; the 1.3.2 release candidate scans the same. A socket proxy would narrow the socket, not remove it: owner decision | full integration suite on the hardened server |
| Sidecar libraries (C10) | NARROWED: 5 Critical and 99 High matches (115 before). The five Critical ones have no fix in Debian 12 | image rescan |
| Fallback replaying work | Shown again: nothing is run a second time unless there is evidence that nothing was done | `continuity.integration.test.ts` › "does not fall back after the agent changed a file..." |
| Key replacement, revocation, encryption, master key | Shown again. A replaced or revoked key stops its turns first | `providers.backend.test.ts` |
| Infrastructure secrets (risk 17) | Rotation rehearsed on a throwaway stack with its data kept (PostgreSQL, Redis, object store, OpenSandbox key). **The existing secrets were not rotated**: that needs the owner's authorization | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), section 10 |

**Defects found by the new tests and fixed**

- **Claude Code waited about 17 s in every live turn.** It asks Anthropic for organisation
  settings at each start; the sidecar dropped the request and Claude Code repeated it five
  times. The sidecar answers it with an empty 404 itself, and the key still goes nowhere new
  (`credential-containment.integration.test.ts`, `https-injection.tls.test.ts`).
- Agent sessions now run in `/workspace` itself. OpenCode's uncached input was counted twice.
  Claude Code's own title request is switched off, as its tokens were not reported. The cost
  an agent reports for a session is now split per turn (`acceptance-usage-cost.integration.test.ts`).
- Charges of abandoned attempts were missing from the overview's "charged" figure.
- The Files and Preview tabs said files were lost when a saved copy would bring them back.
- **A backend test, not the product**: "keeps the turn running when the browser disconnects, and
  replays it in order on reconnect" timed out once under load. The test opened its gate as soon
  as the turn was recorded as running, sometimes before the scripted agent had reached the
  gate, which then never opened. It now waits for the agent. Shown by delaying the agent by
  half a second: the old test times out every time, the new one passes. The time limit was not changed.

**Acceptance gaps closed**, on real sandboxes: the idle timer stopping a sandbox by itself and
the restore after it; a sandbox lost between turns and in the middle of one; the API process
killed and started again with an open circuit breaker; OpenCode continuing its own session;
waiting for the user kept out of the active time and the deadline; an administrator's snapshot,
stop and delete; every file compared after switching and restoring; Codex and the OpenAI models
chosen in the browser. By hand: the PostgreSQL container restarted, then replaced, with the same
row counts and content hash, and the API answering again after 2 s.

**Known behaviour.** A sandbox lost in the middle of a turn is noticed after about 30 s, and
that turn is charged its full reservation.

**Live validation.** Anthropic (Claude Haiku 5.5, 13 turns, at most USD 0.060 by estimate) and OpenAI
(13 turns, USD 0.13 by estimate), each under a blocking limit read in the provider's console
first. Shown live: Claude Code, OpenCode with both providers, and Codex; tool calls; a page built
and hot-reloaded through the gateway; pictures read by a Claude and a GPT model; reasoning; a
question from Claude Code and from OpenCode; effort; a skill in use; a change of agent; a fallback
from Anthropic to OpenAI before anything was sent; connection test and model discovery. Results and figures:
[docs/LIVE_VALIDATION.md](docs/LIVE_VALIDATION.md).

**Runtime skills.** All 45 files of UI UX Pro Max version 2 are now accounted for: they are the
files of the npm package `ui-ux-pro-max-cli` 2.15.0. That package names two licences (MIT in
`package.json` and `LICENSE`, CC-BY-NC-4.0 in its README; corrected upstream only in an
unreleased commit), so **version 2 stays out of use**: owner decision. Version 1 is in use and
was seen in use by a live turn.

**Codex model warning.** RESOLVED for GPT-5.6, open for GPT-5.4 mini. The catalog used the alias
`gpt-5.6`, which OpenAI routes to `gpt-5.6-sol` but does not list for a key, and for which the
pinned Codex CLI has no metadata. It has metadata for `gpt-5.6-sol`, so the catalog now names
that model itself; the price is the same. For `gpt-5.4-mini` the CLI has none and offers no
supported way to supply validated metadata; its turns complete. One live turn with
`gpt-5.6-sol` completed and logged no such warning.

**Clean start.** A fresh clone in its own folder with its own volumes: `pnpm install` 11 s,
typecheck 10 s, build 11 s, `pnpm dev` to a healthy API 49 s, 11 migrations. The images were
already on the machine. No WSL distribution or Linux host was available: native Linux is unverified.

**Independent QA.** Browser QA still cannot load previews: it accepts exact origins only, and a
preview's host name is random. That needs a small change in the shared service, which other
projects use; a proposal is written and not applied. Security QA is registered, **disabled**,
has no model configured and no run.

**An answered question was shown as unanswered: FIXED.** After the user answered an agent's
question the turn went on correctly, but the conversation then said "This question was not
answered before the turn ended", because the harness does not repeat the answer in its stream
and the backend tests' stand-in did. The live runs had checked that the turn went on, not what
the card said. The answer is now kept in the conversation and survives a reload; what is typed
into a field the agent marked secret is replaced before it is stored. Shown by
`agent-turn.integration.test.ts` (it failed before the fix) and `workspace.e2e.ts`, both with
Claude Code and the scripted provider; the corrected card was not seen live or with OpenCode.

**Test results.** Not one single run: the full integration, browser and TLS runs came first, and
two changes followed. After the catalog entry `gpt-5.6` was renamed, the integration files that
involve it or Codex (15 tests) ran again. After the answered-question fix, unit, backend, the two
integration files that ask a question (13 tests) and `workspace.e2e.ts` (14 tests) ran again.

| Suite | Result |
|---|---|
| Typecheck (API, web), lint, builds | clean |
| Web unit | 193 passed |
| API unit | 308 passed, 1 skipped (a symbolic link this Windows host may not create) |
| Backend | 221 passed |
| Integration (real sandboxes and agent CLIs, stand-in provider) | 146 passed (23 files) |
| TLS | 13 passed |
| Browser (Chromium) | 33 passed |

**Release blockers that remain**

1. The sandbox server holds the Docker socket, with unfixed image matches (above).
2. The local infrastructure secrets must be newly generated before any hosted deployment.
3. Native Linux, a second machine, and any browser but Chromium are unverified.
4. The UI UX Pro Max version 2 licence.

## Measurements

**Live model** (Anthropic, Claude Haiku 5.5, 13 turns on 21 Dec 2026, API clock from the start
of the turn):

| | Runs | Result |
|---|---|---|
| New sandbox ready, inside a turn | 4 | 5.9 – 8.5 s |
| Existing sandbox ready | 7 | 0.06 – 0.08 s |
| First output, first turn of a chat | 4 | 19.2 – 35.6 s (Claude Code), 22.9 s (OpenCode) |
| First output, later turns | 6 | 3.5 – 5.7 s, median 4.6 s |
| Estimated cost of a turn | 10 | USD 0.001 – 0.012, average 0.005 |
| Tokens reported, all turns | | 30 in, 2,099 out, 220,995 cache read, 58,883 cache write |

These live figures predate Milestone 06 and were **not repeated** after its changes: no paid
request was authorised. The stretch goal of a first token in under 2 s is therefore **not
shown to be met** with a real model. Cost is the price table times the tokens the agent
reported; it was not compared with a provider bill.

**Scripted provider, Milestone 06** (`pnpm bench`): real sandboxes, real harness, real agent
CLIs, on this machine (Docker Desktop for Windows, 24 cores). The provider is a local script
that answers at once, so "first text" is everything except the model. Client clock, from
sending the request to receiving the first text; median / 95th percentile (nearest rank), 5
runs each, 6 for the concurrent row. Records: [before](docs/evidence/benchmark-scripted-before-2026-12-21T11-38-32-170Z.json),
[after](docs/evidence/benchmark-scripted-2026-12-21T11-55-32-613Z.json).

| | Before | After, no pool | After, with the pool |
|---|---|---|---|
| Sandbox ready, first turn | 6.3 / 6.6 s | 6.3 / 6.4 s | **0.08 / 0.08 s** |
| First text, first turn, Claude Code | 16.2 / 16.5 s | 7.1 / 7.2 s | **0.98 / 1.03 s** |
| First text, first turn, OpenCode | 16.4 / 16.8 s | 9.6 / 10.8 s | 3.4 / 3.5 s |
| First text, later turn, Claude Code | 1.29 / 1.31 s | 0.49 / 0.53 s | same |
| First text, later turn, OpenCode | 1.04 / 1.08 s | 0.28 / 0.38 s | same |
| Two first turns at once, Claude Code | n/a | n/a | 1.05 / 1.18 s |

Against the brief's targets: sandbox ready under 1 s is **met** when a pooled sandbox is
waiting (it does not depend on the provider), and not met when the pool is empty or off
(6 s). First model token under 2 s: the product's own share of a Claude Code first turn is
now about 1 s, which leaves about 1 s for a real model's first token; whether a real model
answers within that was not measured. In the live run before these changes, later turns
(which had no sandbox or install cost) took 3.5 to 5.7 s to first output, of which about
1.3 s was the overhead now reduced to 0.5 s: the rest was the model and the agent's own
requests. So the target is **probably not met with a live model even now**, and is reported
as not met until measured.

Setup, as far as it was timed on this machine: installing dependencies from a warm package
cache 11 s; building the sidecar image from nothing 27 s (95 s before its packages came from
the snapshot archive) and the mirror image 2 s; the 1.5 GB sandbox image 279 s. Together
about five and a half minutes, to which the first download of the
base images (not timed) is added. A whole first run on a second machine was not timed.

**Scripted provider, Batch C** (`pnpm bench`, same method, 5 runs each, on the final tree with
the per-sandbox access token, the sidecar's port filter and its newer TLS library; record:
[benchmark](docs/evidence/benchmark-scripted-2026-12-21T20-57-57-090Z.json)). Median / 95th
percentile. **Not a measurement of any real model.**

| | No pool | With the pool |
|---|---|---|
| Sandbox ready, first turn, Claude Code | 5.9 / 6.7 s | 0.08 / 0.08 s |
| First text, first turn, Claude Code | 6.7 / 7.6 s | 1.00 / 1.03 s |
| First text, first turn, OpenCode | 9.0 / 10.0 s | 3.3 / 3.5 s |
| First text, later turn, Claude Code | 0.49 / 0.54 s | same |
| First text, later turn, OpenCode | 0.30 / 0.34 s | same |
| Two first turns at once, Claude Code | n/a | 1.00 / 1.04 s |
| Pool of two filled from empty | n/a | 11.9 s (one run) |
| Pool full again after one is taken | n/a | 6.1 / 6.3 s |
| Idle pooled sandbox | n/a | about 6 MiB and 0.1 % CPU; its sidecar about 68 MiB |

The Batch C security changes did not move these figures beyond run-to-run variation. Not
measured in this batch: restore from a snapshot and an agent switch as separate timings (both
cost a sandbox start plus the copy; the integration tests exercise them without timing them),
storage per chat, and Codex. No live figure was taken.

**Scripted provider, Batch C+** (`pnpm bench`, 5 runs each, final tree; record:
[benchmark](docs/evidence/benchmark-scripted-2026-12-22-final.json)). Median / 95th percentile,
seconds. **Not a measurement of any real model.**

| | Claude Code | OpenCode | Codex |
|---|---|---|---|
| Sandbox ready, first turn, no pool | 6.6 / 7.3 | 6.6 / 6.7 | 6.0 / 6.7 |
| Sandbox ready, first turn, pooled | 0.09 / 0.19 | 0.09 / 0.10 | 0.09 / 0.09 |
| First text, first turn, no pool | 7.6 / 8.3 | 10.3 / 10.7 | 6.9 / 7.4 |
| First text, first turn, pooled | 1.28 / 1.37 | 3.7 / 3.9 | 0.91 / 1.01 |
| First text, later turn | 0.58 / 0.61 | 0.34 / 0.39 | 0.31 / 0.34 |

| Changing sandbox (first text of the next message) | Small workspace | About 20 MB |
|---|---|---|
| OpenCode to Claude Code, pooled | 3.0 / 3.0 | 4.2 / 4.6 |
| OpenCode to Claude Code, no pool | 9.2 / 10.0 | 10.6 / 11.5 |
| Claude Code to OpenCode, pooled | 5.5 / 6.0 | |
| Claude Code to Codex, pooled | 2.7 / 2.7 | |
| Model only, Claude Code, pooled | 2.9 / 3.1 | |
| Idle stop: pack, store, read back, remove | 1.7 / 1.8 | 2.4 / 2.5 |
| After a restore, pooled | 1.2 / 1.7 | 1.7 / 1.8 |

Four first turns at once with a pool of two: 1.3 / 1.9 s for the two that found a sandbox, 6.9 /
8.2 s for the two that did not. The pool fills from empty in 12.7 s and replaces one in 6.7 s.

| Memory, MiB | Idle after a turn | While a reply streams | While a command runs |
|---|---|---|---|
| Claude Code sandbox | 56 | 185 | 194 |
| OpenCode sandbox | 511 | 558 | 583 |
| Codex sandbox | 47 | not measured | 51 |

Each sandbox's sidecar holds about 82 MiB more; an unused pooled sandbox itself about 6. Not
measured: a restore without the pool (that part of the run was cut off by its own time limit;
it costs a sandbox creation on top). First text on a pooled sandbox was 1.00 s in Batch C and is
1.28 s here; why was not established.

Not measured: any comparison with provider billing, and anything on OpenAI. The application records per
turn: sandbox ready, first output, waiting for the user, active time, input, output, cache-read
and cache-write tokens as the agent reports them, and three separate money figures (estimated
from the price table, reported by the agent, charged against the limit). None is an invoice.

## Incident (Milestone 03) and its closure

During an integration run a constructor was changed before its callers; the stand-in address
was not applied and the Claude Code CLI contacted `api.anthropic.com` with the **synthetic**
key. The provider rejected it; no real credential existed; nothing was charged. Closed by the
first item above: that mistake now stops the turn before a sandbox is created, and source files
are not edited while sandbox tests run.

## Security findings and their disposition

Image scans: grype 0.124.0, vulnerability database built 20 Dec 2026 (no newer one was
published on the 21st). Counts are scanner matches, not confirmed exploitable issues. No image
is claimed to be free of vulnerabilities.

| Image | Critical | High | Change in this milestone |
|---|---|---|---|
| Egress sidecar (holds the credential) | 5 | 118, was 151 | Debian's pending package upgrades applied (expat, glibc, zlib, util-linux, PAM) |
| Package mirror | 2 | 60, was 82 | The base image's unused package managers removed |
| Egress sidecar, Debian 13 candidate (`egress/trixie`, **not the default**) | 2 | 102 | New in Milestone 06, see below |
| Sandbox (`node:24-trixie-slim` + agents) | 18 | 172 | Same counts after the Milestone 06 rebuild; it holds no secret |
| OpenSandbox execd (upstream) | 0 | 25 | Unchanged |

The five Critical matches left in the sidecar, re-checked against Debian's tracker on 21 Dec:

| Finding | Package | Fix available | Assessment |
|---|---|---|---|
| CVE-2026-5450 | `libc6`, `libc-bin` | No (Debian 12: no advisory planned; fixed in Debian 13) | One-byte overflow in `scanf` with one format. glibc is loaded by the proxy that handles the key. A byte search of the image found no such format string; formats built at run time cannot be searched. |
| CVE-2025-7458 | `libsqlite3-0` | No (same) | Needs arbitrary SQL. Only Python's `_sqlite3` links it, nothing imports it, and it is not loaded in an idle proxy. |
| CVE-2026-151128, CVE-2026-151129 | `perl-base` | No, in any Debian release | Concern `Module::Load`, which is not in the image. A source-package match. The same two are the mirror's Criticals. |

Evidence added on 21 Dec (static checks in the final image): `Module::Load` is not in the image
at all (no `Module/Load.pm`), so the two Perl matches cannot be triggered; nothing in mitmproxy
or in the two addons imports `sqlite3`, and the only file linking the library is Python's
unused `_sqlite3` module; no file contains a `scanf` format of the affected kind (`%mc` with a
width over 1024), although 145 binaries use the `scanf` family, so glibc is the one match
that cannot be excluded by search alone. Remediation available: none from Debian 12 for any
of the five. The glibc and SQLite matches end only with a sidecar built on Debian 13, which
upstream does not publish; one was built and tested in Milestone 06 (next paragraph). The Perl
matches have no fix in any release and would be recorded as not affected.

**Debian 13 sidecar, tested in Milestone 06 and not adopted.** `egress/trixie/Dockerfile`
rebuilds the sidecar from OpenSandbox's source at the commit the release binaries name
(`32f4a2d`; there is no 1.3.x tag) on `python:3.11-slim-trixie`, pinned by digest, with the
same hardening and every Python package pinned by hash. Checked here: its three Go binaries
are byte-identical to those in the pinned upstream image; glibc is 2.41-12+deb13u6 and SQLite
3.46.1-7+deb13u2 (read from the image, not assumed); the full real-sandbox suite (58) and
the HTTPS credential suite (9) pass with it in place of the default, scripted provider only.

| | Critical | High | Medium | Low |
|---|---|---|---|---|
| Default sidecar (Debian 12) | 5 | 118 | 233 | 47 |
| Candidate (Debian 13) | 2 | 102 | 114 | 22 |

Gone: the glibc match (two packages) and the SQLite match. Left: the two `perl-base` matches,
unfixed in every Debian release. New: 39 High matches Debian marks as not to be fixed in 13
(36 in util-linux, 2 in gcc's base package, 1 in SQLite); 55 other High matches are gone.
The comparison is not like for like: Python is no longer a Debian package, and the scanner
sees less of an interpreter built from source.

It is **not the default**, for reasons that are not about the scan: its package lock has
hashes for x86-64 only, so it does not build on an Apple Silicon machine as it stands (the
default does); it downloads upstream source and a Go toolchain during setup, which the
default does not; its Python is patched by moving an image digest, not by Debian; and it has
never carried a real provider request, which could not be tried without a paid call. To use
it: `pnpm egress:build:trixie`, then `OPENSANDBOX_EGRESS_IMAGE=incorta-egress:trixie` in
`.env`. Making it the default, and what to do about the two Perl matches, are owner decisions.

Tried on throwaway copies and **not applied**, because they force-remove packages Debian marks
essential or break its package tooling: purging `perl-base` and `libsqlite3-0` from the sidecar
would leave 2 Critical matches (glibc only); the sidecar still started. That is an owner
decision, as is using a real key with these five present. They are assessments, not acceptances.

Open risks, each for an explicit decision:

1. **Code in a sandbox can spend the key during a turn.** It cannot read it, but it can send
   model requests through the broker: at most 60 a minute, only while a turn is working (10
   minutes by default), not while waiting for an answer. Only the provider-side limit bounds cost.
2. **The stored credential expires by itself, with limits.** If the API process is killed
   mid-turn, the sidecar stops using the credential a turn's maximum working time plus 30 s
   after its first use (about 10.5 minutes by default), at 60 requests a minute until then.
   The time starts at first use, not at storing: a credential stored and never used stays
   usable for that long once code in the sandbox first uses it, until the sandbox expires
   (60 minutes). A request admitted just before the end may finish. The time is kept in the
   sidecar's own file system; it is not protected against the sidecar container itself.
3. **A partial, masked or differently encoded echo of a key is not blanked.** The exact key
   and its hex and Base64 forms are. OpenAI's documented 401 text shows a masked key.
4. **OpenCode retries a failed model request up to five times**; this cannot be switched off
   in the pinned version.
5. **Usage is self-reported** by the agent CLI. A turn can cost the provider more than is
   charged here. Prices are from public pages and unconfirmed by a bill.
6. **Revoking a key is the owner's action at the provider.**
7. **Install scripts of npm packages run in the sandbox**: untrusted code in a place built for
   it, with no secret and no other destination. Package names reach the mirror's log and the
   public registry.
8. **Docker Desktop on Windows is the only verified platform.** On native Linux the mirror is
   probably unreachable from a sandbox: installs would fail, not open up.
9. **In tests only**, stand-in sandboxes are allowed the host by name, which opens every port
   of the host to them. Product sandboxes get one address and one port.
10. **Rate limits and the list of running turns are in the memory of one API process.**
11. **Narrowed in Batch B**: previews are now served only through the authenticated gateway on
    names under `preview.localhost`, another site, and the browser never learns a sandbox
    address. What is left is that the sandbox's own port is still open on loopback (Batch B,
    finding 1). The earlier text follows. **Cookies ignore ports.** The preview frame gets no session cookie (tested). A preview
    opened in its own tab is a page on `127.0.0.1` that could send the browser on to
    `localhost:<port>/api/...`, where the cookie would be sent; reasoned, not tested. The agent
    cannot receive anything from such a page except through the sandbox, which reaches only its
    provider and the mirror. A hosted deployment needs previews on a separate domain. Previews
    are open to anything on this machine and can show anything, including a fake sign-in page.
12. **Emergency stop and a turn admitted at the same instant.** Such a turn is now ended
    before an agent starts (tested). Left: the stop can return and report its count before
    that turn's record is closed, so the count can be one short; and the turn is charged its
    reservation in the application's accounting although nothing ran.
13. Attachments removed from a draft stay in the database for 24 hours. A playground run keeps
    its sandbox until it expires. An administrator's stop of one turn has no confirmation step.
    An agent in a sandbox created before the mirror was configured is still told it can install.
14. **The sidecar's package upgrade is pinned to a date** (Debian's snapshot archive, 21 Dec
    2026). Later Debian fixes arrive only when the date is moved and the image is rebuilt and
    tested. The build depends on that archive being reachable.
15. Image layers: secret-scanner pattern matches in published third-party package files were
    classified by location, not inspected one by one.
16. **This machine's antivirus intercepts HTTPS from Docker** (found in the live run). About
    half of the connections to the provider arrive with an antivirus certificate; the sidecar
    refuses them, so turns fail at random here until Docker is excluded from that scanning
    (the owner's setting). It also means the sidecar's certificate check is the only thing
    between the key and that software, and it held.
17. **Release blocker for any hosted deployment: this machine's local secrets.** The local
    `.env` (database, Redis, OpenSandbox and mirror secrets, the Anthropic test key) and the
    administrator's password have been used throughout development and are kept as they
    are at the owner's request. None is in Git or in an image. All of them must be newly
    generated, and the test key revoked, before anything is hosted.
18. **The warm pool holds resources nobody is using.** Two idle sandboxes per provider with a
    key (146 MB here), replaced every 30 minutes. If the API is stopped they stay until the
    server's 60-minute limit removes them; if it is killed between creating one and recording
    it, the next start removes it after 90 s. With two API processes on one database the pool
    could reach twice its size. A pooled sandbox keeps the pool's label after a chat takes it.
19. **Two upstream waits are shortened by their own settings**: the certificate wait in a new
    sandbox (Milestone 04) and the command daemon's 200 ms wait after each command (20 ms
    now). Upstream keeps the second so that a network-policy change made by a command reaches
    the sidecar first; here the policy never changes after creation. If that stops being
    true, the setting must go back.

## Independent QA access (this machine)

| Service | Project id | What it may do |
|---|---|---|
| NewMirac Browser QA | `incorta-local` (development) | Origins `http://localhost:5173` and `http://127.0.0.1:3001`. Contexts `default` (not signed in since Milestone 07: it sees only the sign-in page), `admin` and `user`. Stored credentials `admin` (the development administrator) and `user` (a regular user made for QA, `qa-user@incorta.test`), both encrypted for this Windows user, used with the service's sign-in tool and never shown. Read only: every POST, PUT, PATCH and DELETE is refused except `POST /api/session`, `/api/session/sign-in` and `/api/session/sign-out`. It can therefore open the workspace and all five control-center screens, and cannot create a chat, send a message, start a paid model request or change a limit |
| NewMirac Security QA | `incorta-local` (development), registered **disabled** | Target since Milestone 06: the isolated security-testing API on port 3101 only (`pnpm --filter @incorta/api security-qa-server`), through the service's scope gateway; the development API on port 3001 is out of scope. Quick mode, at most USD 2, 40 turns, 30 minutes; authorization recorded until 28 Dec 2026. The owner enables it and starts any scan; the service has no model configured yet |

Checked through Browser QA after the change: the workspace loads, the administrator signs in
with the stored credential, the overview shows the live run's figures, no request was blocked.
The web app listens on IPv6 loopback only, so the security service cannot reach it; the API is
the registered target. No other project in either service was changed (compared before and after).

Milestone 07 (after the migration ran on the development database, development app on the pushed code):

- Without a session the API answers 401 (`POST /api/session`, `GET /api/chats`); the health check answers 200.
- Browser QA, context `user`: the start address showed the sign-in page; the stored credential signed in and
  the workspace opened with an empty chat list. Context `admin`: the stored credential signed in and the Users
  screen listed the administrator as "Managed on the host", the QA user, and the "Before accounts" summary
  (16 accounts, 0 chats kept, 13 turns).
- The write restriction still holds: "Create user" pressed with a synthetic address was refused by the service
  (`POST /api/admin/users`, "mutations disabled for incorta-local") before it reached the API. No message was sent.
- Only the `incorta-local` entry of the Browser QA registration changed (context `user`, its credential, notes);
  the other 15 entries compare equal before and after. Security QA was not touched and no scan was started.

Milestone 06:

- **Browser QA write restriction: checked with a request that costs nothing.** Signed in as
  the administrator through the service, opened Limits & Security and pressed "Save limits"
  with the values unchanged. The service refused the request (`PUT /api/admin/limits`,
  "mutations disabled for incorta-local") before it reached the API, and no turn was
  started (13 turns before and after). No message was sent. Its configuration was not changed.
- **Security QA target: started once and checked, then stopped.** It answered the health
  check on port 3101, offered every model as unavailable (no provider key), refused a turn with
  `provider_not_configured`, created no sandbox and no warm sandbox, and wrote only to its
  own database `incorta_secqa`. Its administrator's generated password is in an ignored
  local file and was not printed. The registration now points at this target; it is still
  disabled, **no scan was started**, and the other registered project is unchanged
  (compared before and after). The registration file is outside this repository
  (`E:\NewMirac\SecurityQA\config\projects.json`); only the INCORTA entry's target and
  scope note were edited, for the owner to review.
- **Security QA environment, item by item.** Synthetic data: PASS (new empty database). No
  real provider credential: PASS (the script refuses to start if one is configured). Spending
  limits at zero: configured, **not exercised**, because the turn was already refused for the
  missing key. No access to unrelated projects or production: by registration scope only.
  Explicitly scoped API access: PASS (one target, port 3101). **Network isolation: NOT RUN**;
  nothing went through the service's gateway, and the target uses the same PostgreSQL and
  Redis servers as development (its own database and key prefix, not its own servers).
- The development database holds the 39 turn records of the live runs and no chats: the live
  checklist deletes its chats when it ends, and turn records are kept by design.

## Not verified

- Codex or OpenCode with a page built and previewed live, and a change of provider inside a chat live.
- Claude Sonnet 5.5 live. The live time to Claude Code's first output since its startup wait was removed.
- **Provider billing**: only the month's totals were compared with the consoles (OpenAI USD 0.13
  against an estimate of 0.125; Anthropic USD 0.02 against an upper bound of 0.113), not an
  invoice. That a provider's limit really blocks was not tried (it would take spending it).
- Native Linux Docker, macOS, a second machine, a first start without cached images.
- Firefox, Safari, installed Chrome, a screen reader, 200% zoom.
- `pnpm admin:create` typed by a person at a real terminal.
- An outage of a real provider. It cannot be staged; fallback after one is shown with the stand-in.
- The Debian 13 sidecar candidate with a live request or on arm64; it does not have the port
  filter, the preview guard or the newer libraries.
- A security scan through Security QA (disabled, never run). More than one API process.
- A workspace near the 256 MB limit. The real UI UX Pro Max script on a machine without that
  package (the test is skipped there, CI included).

## Not built

- Google and OpenRouter as providers (the provider table is typed and nothing claims them).
  A destination field for a provider, by decision.
- Binary skill assets; an approval workflow for skills beyond "an administrator imports and
  activates". Saving or moving a native agent session: a moved or restored chat starts a new
  session with the conversation handed over as text.
- A network firewall around sandbox ports; the ports demand secrets instead.
- Self-service registration and password reset, e-mail, single sign-on, a second factor, more than the two roles.
- Starting an agent before the first message.
- A deployment that was ever carried out (docs/DEPLOYMENT.md is a runbook nobody has executed,
  with its own list of gaps: no production packaging, no backup commands). The five-minute video.
- An administrator action that clears a sign-in limit.

## Next

1. Owner: record the five-minute video. The application counts reservations, not money: see how
   many turns its limits still allow before recording (Limits & Security).
2. Owner: revoke the test keys when done.
3. Owner: decide on the open items above: the Docker socket, the licence of skill version 2, the
   Browser QA change, enabling Security QA, and rotating the local secrets.
4. Owner: exclude Docker from the antivirus's encrypted-connection scanning (risk 16).
