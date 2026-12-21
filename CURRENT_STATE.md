# Current state

Updated 21 December 2026, Milestone 05. **One live validation run was made with a real
Anthropic key**: 13 turns with Claude Code and OpenCode on Claude Haiku 5.5, estimated at
USD 0.053 from reported tokens. The provider's own charge is not known here. OpenAI has not
been run live. Every automated suite still uses a scripted local stand-in, and figures from
it are labelled as such.

## How to read the test names

| Suite | What is real | What is scripted |
|---|---|---|
| `pnpm test` (66 API, 79 web) | Pure logic and component logic | n/a |
| `pnpm test:backend` (55) | API, PostgreSQL, Redis | The agent |
| `pnpm test:integration` (51) | API, PostgreSQL, Redis, OpenSandbox, sandbox image, Claude Code and OpenCode CLIs, the AI SDK harness, the package mirror and public npm | The provider (plain HTTP on the host) |
| `pnpm test:tls` (9) | OpenSandbox and its egress sidecar over HTTPS, and both agent CLIs through it | The provider; the sidecar additionally trusts one throwaway test authority |
| `pnpm test:browser` (19) | The web app in Chromium, API, PostgreSQL, Redis, OpenSandbox, the Claude Code and OpenCode CLIs | The provider |

All five pass locally on the final tree. CI runs lint, typecheck, build, the first two suites,
a dependency audit and the secret scan; it does not run sandboxes or a browser.

## Live provider validation: RUN with Anthropic, OpenAI BLOCKED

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
  `gpt-5.6`, `gpt-5.4-mini`. That they are accepted with the owner's key is not verified.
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

The stretch goal of a first token in under 2 s is not met. Cost is the price table times the
tokens the agent reported; it was not compared with a provider bill.

**Scripted provider** on the same host (no model latency), this machine (Docker Desktop for
Windows, 24 cores), real sandboxes and real agent CLIs. API clock.

| | Runs | Before | Now |
|---|---|---|---|
| New sandbox ready (create call alone) | 1 before, 3 now | 21.9 s | 6.0 – 6.3 s |
| New sandbox ready, inside a turn | 4 each | 20.1 – 21.2 s | 6.1 – 6.4 s |
| First output, first turn of a chat | 4 | 29.6 – 33.7 s | 15.3 – 16.8 s (3 runs) |
| Existing sandbox ready | 6 each | about 0.05 s | 0.06 – 0.08 s |
| First output, later turns | 6 each | 1.2 – 2.0 s | 1.2 – 2.6 s |

Setup, as far as it was timed on this machine: installing dependencies from a warm package
cache 11 s; building the sidecar image from nothing 27 s (95 s before its packages came from
the snapshot archive) and the mirror image 2 s; the 1.5 GB sandbox image 279 s. Together
about five and a half minutes, to which the first download of the
base images (not timed) is added. A whole first run on a second machine was not timed.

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
| Sandbox (`node:24-trixie-slim` + agents) | 18 | 172 | Unchanged; it holds no secret |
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
upstream does not publish (it would mean building OpenSandbox's egress from source); the Perl
matches have no fix in any release and would be recorded as not affected.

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
11. **Cookies ignore ports.** The preview frame gets no session cookie (tested). A preview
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

## Independent QA access (this machine)

| Service | Project id | What it may do |
|---|---|---|
| NewMirac Browser QA | `incorta-local` (development) | Origins `http://localhost:5173` and `http://127.0.0.1:3001`. Contexts `default` (anonymous visitor) and `admin`. Stored credential `admin` (encrypted for this Windows user; used with the service's sign-in tool, never shown). Read only: every POST, PUT, PATCH and DELETE is refused except `POST /api/session`, `/api/session/sign-in` and `/api/session/sign-out`. It can therefore open the workspace and all four control-center screens, and cannot create a chat, send a message, start a paid model request or change a limit |
| NewMirac Security QA | `incorta-local` (development), registered **disabled** | Target: the local API only, through the service's scope gateway. Quick mode, at most USD 2, 40 turns, 30 minutes; authorization recorded until 28 Dec 2026. The owner enables it and starts any scan; the service has no model configured yet. Before a scan the provider key must be out of `.env` or the limits at 0, or a scan that starts a turn would spend |

Checked through Browser QA after the change: the workspace loads, the administrator signs in
with the stored credential, the overview shows the live run's figures, no request was blocked.
The web app listens on IPv6 loopback only, so the security service cannot reach it; the API is
the registered target. No other project in either service was changed (compared before and after).

## Not verified

- **OpenAI with a real key**, and the Sonnet and GPT models; only Claude Haiku 5.5 was run.
- **Provider billing** for the live run, and that the provider-side limit blocks (owner's
  account). Restricted key scopes and key revocation.
- Firefox, Safari and installed Chrome. A screen reader. 200% zoom.
- Native Linux Docker. More than one API process.
- A full application build (for example a Vite project) inside a sandbox; a two-package
  install through the mirror was tested.
- `pnpm admin:create` typed by a person. The script was run once through a pseudo-terminal
  against the test database: it showed both hidden prompts, echoed nothing, and created an
  administrator, which was then deleted. A person at a real terminal has not done it; it is
  the owner's first step in docs/LIVE_VALIDATION.md.
- A full start from a fresh clone. Partly checked: a fresh clone on this machine installs,
  lints, typechecks, passes the unit tests and builds in under a minute with a warm package
  cache. Its containers were not started, because they would collide with the running
  project's ports, and no second machine was used. The first image build was not timed again.
- The registered browser QA service lists this project as read-only since this milestone. It
  was not used: the application was not left running for it, and it may not send the requests
  the workspace needs.

## Not built

- Self-service accounts, password reset, more than the two roles.
- A warm sandbox pool; stopping idle sandboxes and restoring them from storage.
- A list of sandboxes with delete in the control center (stop and emergency stop are built).
- Cache tokens and a running total per chat in the user's view (they are in the control center).
- Charts; the overview is tables and figures.
- Codex. A cloud deployment document. The five-minute video.

## Next

1. Owner: keys, blocking provider limits and the risk decisions in docs/LIVE_VALIDATION.md.
2. Owner: read the workspace's usage page and record the charge; revoke the test key when done.
3. Owner: exclude Docker from the antivirus's encrypted-connection scanning (risk 16).
4. Record the video; final check from a clean clone on 22 December.
