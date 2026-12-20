# Current state

Updated 20 December 2026, end of Milestone 03 (control center, usage and timing, package
mirror, sidecar hardening). **No turn has been run against a real model provider and nothing
has been charged.** Every agent turn so far ran against a scripted local stand-in. Nothing below
is a claim about live model behaviour. During testing, requests carrying only a synthetic key did reach a real provider endpoint by
mistake and were rejected; see "Incident" below.

## How to read the test names

| Suite | What is real | What is scripted |
|---|---|---|
| `pnpm test` (52 API, 79 web) | Pure logic and component logic | n/a |
| `pnpm test:backend` (48) | API, PostgreSQL, Redis | The agent |
| `pnpm test:integration` (50) | API, PostgreSQL, Redis, OpenSandbox, sandbox image, Claude Code and OpenCode CLIs, the AI SDK harness, the package mirror and public npm | The provider (plain HTTP on the host) |
| `pnpm test:tls` (5) | OpenSandbox and its egress sidecar, over HTTPS | The provider; the sidecar additionally trusts one throwaway test authority |
| `pnpm test:browser` (19) | The web app in Chromium, API, PostgreSQL, Redis, OpenSandbox, the Claude Code and OpenCode CLIs | The provider |

All five pass locally. CI runs lint, typecheck, build, the first two suites, a dependency audit
and the secret scan; it does not run sandboxes or a browser.

## Live provider validation: NOT RUN

Blocked on the owner, by design. Nothing in this list has been attempted: Claude Code with
Anthropic, OpenCode with OpenAI, OpenCode with Anthropic, real tool execution driven by a real
model, session continuity, cancellation, stream recovery and preview with a live model, actual
token usage, latency and cost. What is needed:

1. **Explicit approval to spend**, up to USD 3 at Anthropic and USD 2 at OpenAI.
2. **A dedicated test key per provider, created by the owner**, in its own Anthropic workspace
   and its own OpenAI project, each with a provider-side limit, placed in `.env` as the README
   describes. Keys are never to be pasted into a chat.
3. **The owner's own confirmation that each provider-side limit blocks requests.** This cannot
   be verified from here. What the providers' pages say (read 20 Dec 2026, not tried):
   Anthropic workspace limits are monthly and block, but limits on the default workspace may not
   count or stop all usage, hence a dedicated workspace; OpenAI project budgets only alert
   unless the hard limit is switched on; both say enforcement is not instantaneous.
4. **A decision on each open risk below.** No blanket acceptance is assumed.

The application's own limit (reservation accounting, default 0) is a second line, not a
provider cap, and is not actual cost.

## Verified in Milestone 03

**Sign-in, roles and rate limits** (backend tests against PostgreSQL and Redis). An
administrator exists only after `pnpm admin:create` on the host; the password is hashed with
scrypt and never logged. Signing in issues a new session; signing out ends it. Every
`/api/admin/*` route answers 401 without a session and 403 for a visitor, including the
playground and stop routes; the role is read from the database on each request, so removing it
takes effect at once. A visitor cannot start a turn on an agent and model pair the administrator
switched off (409), cannot open another user's chat, turn list or stream (404), and never sees
playground chats. Sign-in attempts, new anonymous sessions, turn starts and admin requests are
rate-limited (429). The limits are counted in the one API process and reset when it restarts.

**Control center API.** Allowed pairs, the four profiles (Fast, Balanced, Quality, Economy),
immutable prompt versions with restore, limits that can only be tightened below the host
configuration (422 otherwise), pause (503 for new turns), stop one turn, emergency stop (pause
plus stop every running turn; recorded as `stopped_by_admin`), and an audit record for each of
these with the actor. Provider credentials appear as "present" or "missing" and by the name of
their environment variable; no route returns a value. Overview and audit return turn records
and counts, never message content.

**Usage and timing.** Each turn records input, output, cache-read and cache-write tokens as the
agent reported them, and three separate money figures: estimated from the price table, reported
by the agent, and charged against the limit (never less than the reservation). None is a
provider invoice. Each turn also records when its sandbox was ready, whether that sandbox was
new, when the first output arrived, and how long it waited for the user; active time is total
minus waiting. The turn deadline counts working time only, a turn may wait 15 minutes in all for
answers, and the sandbox holds no credential while it waits (asserted with the real CLI).

Measured on this machine (Docker Desktop for Windows), real sandboxes and real agent CLIs,
**scripted provider on the same host**, API clock, from the start of the turn:

| | Runs | Sandbox ready | First output |
|---|---|---|---|
| New sandbox, Claude Code | 2 | 20.1 – 21.2 s | 29.6 – 33.7 s |
| New sandbox, OpenCode | 2 | 20.9 s | 29.9 – 30.1 s |
| Existing sandbox, Claude Code | 6 | about 0.05 s | 1.2 – 2.0 s |

First output here contains no model latency: the stand-in answers at once. With a live model it
will be longer by the provider's time to first token. Samples are small; treat them as an order
of magnitude.

**Package installation.** A sandbox can reach one extra destination: a read-only npm mirror on
one port of the host. With a real sandbox: `npm install` of a small package and its dependency
succeeds through the mirror; the public registry, another website, the mirror's address on
other ports and a listener on the host's port 80 are not reachable. The mirror answers only GET
and HEAD for package metadata and tarballs, forwards no client headers or query, does not
follow redirects (an upstream redirect is answered 502), rewrites tarball links to itself, caps
sizes and limits requests (unit tests). Default-deny egress is unchanged.

**Credential-holding sidecar.** The derived image now blanks the key in response bodies on
injected requests, refuses compressed responses there, and stops injecting after 60 requests a
minute per sandbox; any error in that code drops the connection. Tested over HTTP and HTTPS
with a stand-in that echoes the key whole, split across chunks, and gzip-compressed. Unused
tools (curl, DNS tools, packet sniffer, sudo, libxml2 and others) are removed from the image.

**The control center and the remaining browser scenarios.** Playwright in Chromium against the
real API and real sandboxes; screenshots are in [docs/screenshots](docs/screenshots) (figures in
them, such as a USD 500 limit, belong to the test server).

- `/admin` shows only a sign-in form to a visitor and the page asks for no admin data; a wrong
  password shows an error at the field; after sign-in the four screens show the turns that
  were just run, and a tighter limit is saved.
- Switching a model off removes it from new chats and switching it on brings it back. A prompt
  version is saved, made active and withdrawn again.
- Emergency stop ends a running turn, a user then sees that new turns are paused, and resuming
  lets turns start again. One turn is stopped from the overview.
- An image attachment is shown with its message and in the workspace. The sandbox pill shows
  "starting" while a real sandbox is created, then "ready". A turn the provider refuses is shown
  as a failed turn. A turn runs with OpenCode (Anthropic stand-in) and shows its usage line.
  Profile shortcuts set agent and model and say why one is unavailable.
- **Stubbed in the browser:** the sandbox "error" and "expired" states are shown from fabricated
  status responses; no real sandbox failure was provoked. OpenCode with the OpenAI stand-in is
  covered by integration tests only, not in the browser.
- The sign-in form and the four screens fit a 390 px screen. axe-core reports no WCAG 2.x A or
  AA violation on the sign-in form, each admin screen and tab, the emergency-stop dialog and
  the stubbed sandbox states. Automated rules cover only part of WCAG.
- Not seen in the browser: the texts for a rate-limited request and for a model that was
  switched off after the chat was created (both are tested at the API).

Everything listed under "Verified" at the end of Milestone 02 still holds; the suites that
proved it are part of the counts above (chats, streaming, stop, refresh recovery, questions,
file tree, preview and its isolation, attachments, workspace isolation, sandbox confinement,
credential containment, turn lifecycle, spending reservation).

## Incident: requests with a synthetic key reached a real provider endpoint

While an integration run was in progress, a constructor in `apps/api/src` was changed before
the tests that call it were updated. For that run the stand-in address was not applied, so the
Claude Code CLI in a sandbox contacted `api.anthropic.com` with the **synthetic** test key: at least one request, probably
several, since four tests were affected (they were not counted).
The provider rejected it ("Invalid API key"); four tests failed. No real credential existed on
the machine, nothing was charged, and nothing beyond the scripted test prompt was sent. It was
still a request to a real provider that nobody had authorized. The callers were fixed and the
suite re-run clean. Source files are no longer edited while integration tests run.

## Security findings and their disposition

Image scans: grype 0.124.0, database of 20 Dec 2026. Counts are scanner matches, not confirmed
exploitable issues. No image is claimed to be free of vulnerabilities.

| Image | Critical | High | Assessment |
|---|---|---|---|
| Egress sidecar (holds the credential) | 5, was 22 | 151, was 225 | 17 Critical removed with the packages that carried them. Left: glibc (`libc6`, `libc-bin`), `libsqlite3-0` and two on `perl-base`. Debian 12 has no fixed version for any; the first three cannot be removed, and the two perl matches concern modules that are not in `perl-base`. |
| Package mirror (new) | 2 | 82 | Both Critical are the same `perl-base` matches from the Node base image. The mirror runs read-only, without capabilities, as an unprivileged user and holds no secret. |
| Sandbox (`node:24-trixie-slim` + agents) | 18 | 172 | Unchanged. 16 come with git (the curl library, perl); the process they could compromise is already run by the agent and holds no secret. 2 are `cross-spawn`, a Windows-only flaw in a Linux image. |
| OpenSandbox execd (upstream) | 0 | 25 | Unchanged: Go standard library and `x/net`, until an upstream release. |

The five remaining Critical matches in the sidecar:

| Finding | Package | Why it is judged not reachable |
|---|---|---|
| CVE-2026-5450 | `libc6` | One-byte heap overflow in `scanf` with one particular format. glibc is loaded by the proxy process that handles the key; no caller using that format on outside input was found. That was a text search, not a proof. |
| CVE-2026-5450 | `libc-bin` | The same flaw matched on glibc's utilities, which are not run on sandbox data. |
| CVE-2025-7458 | `libsqlite3-0` | Needs an attacker who can run arbitrary SQL. Nothing in the sidecar imports SQLite or exposes SQL. |
| CVE-2026-151128, CVE-2026-151129 | `perl-base` | Both concern the `Module::Load` module, which is not in this image; the scanner matched on the source package. |

These are assessments, not acceptances: **the five remaining Critical matches in the sidecar
are the owner's to accept or refuse before a real key is used.**

Open risks, each for an explicit decision:

1. **Code in a sandbox can spend the key during a turn.** It cannot read it, but it can send
   model requests through the broker: at most 60 a minute, only while a turn is working (10
   minutes by default), not while waiting for an answer. The counter lives in the sidecar's
   memory and starts again if that process restarts. Only the provider-side limit bounds cost.
2. **A masked or altered echo of a key is not blanked.** The sidecar blanks the exact key.
   OpenAI's documented 401 text shows a masked key; that reveals only what the provider chose
   to show. Anthropic's error text is not documented.
3. **OpenCode retries a failed model request up to five times** and this cannot be switched
   off in the pinned version. A provider error can mean six requests.
4. **Usage is self-reported** by the agent CLI. A turn can cost the provider more than is
   charged here. Prices in the catalog are from public price pages and unconfirmed by a bill.
5. **Revoking a key is the owner's action at the provider.** The application withdraws the
   credential from a sandbox at the end of each turn and on emergency stop; it cannot revoke a
   key at the provider.
6. **Install scripts of npm packages run in the sandbox.** That is untrusted code in a place
   built for untrusted code, with no secret and no other network destination; the names of
   requested packages reach the mirror's log and the public registry.
7. **The mirror was tested on Docker Desktop only.** On native Linux the host address a sandbox
   uses is different; `scripts/setup-env.mjs` detects it, but that path has not been run, and
   the mirror is published on loopback only, which a sandbox there probably cannot reach:
   installs would fail, not open up.
8. **In tests only**, stand-in sandboxes are allowed the host by name, which opens every port
   of the host to them. Product sandboxes get one address and one port.
9. **Rate limits are in memory** in the single API process. Signing in as administrator starts a
   new session; chats made as an anonymous visitor in that browser are no longer reachable.
10. **Cookies ignore ports** (unchanged from Milestone 02): a preview opened by hand as
    `localhost:<port>/api/...` would be sent the session cookie. Links to this machine in model
    output are not clickable for that reason.
11. Previews are open to anything on this machine and can show anything, including a fake
    sign-in page. Attachments removed from a draft stay in the database for 24 hours; replacing
    a whole draft can leave uploads behind for the same time.
12. **From the code review of this milestone, not fixed:** the mirror's request limit is shared
    by all sandboxes, so one sandbox can starve the others' installs, and it buffers package
    metadata in memory without a cap on parallel requests. Stored settings that no longer
    parse fall back to the host's values. The limit on turns running at once is checked per
    provider and can be exceeded by one. The sidecar blanks only the exact key, not an encoded
    form of it. The session cookie has no `Secure` flag, which a hosted deployment must add.
    An agent in a sandbox created before the mirror was configured is still told it can install.
    Fixed from the same review: a pause could miss a turn that was just starting; a turn could
    be kept open by repeated questions; another page could create accounts; successful sign-ins
    counted against the administrator's attempts.
13. A playground run keeps its sandbox until it expires (60 minutes after its last turn), like
    any chat. An administrator's stop of one turn has no confirmation step.
14. Image layers: secret-scanner pattern matches in published third-party package files were
    classified by location, not inspected one by one.

## Not verified

- **Any live model call**, and therefore real token counts, cost, model latency and the model
  identifiers in the catalog.
- Provider-side limits, restricted key scopes and key revocation (owner's accounts).
- Firefox, Safari and installed Chrome. A screen reader. 200% zoom.
- A start from a fresh clone on a second machine. Native Linux Docker.
- A full application build (for example a Vite project) inside a sandbox; a two-package install
  was tested.
- More than one API process.
- `pnpm admin:create` typed at a real terminal. The tests create the administrator through the
  same function; the script itself was only run without a terminal, where it refuses cleanly.

## Not built

- Self-service accounts, password reset, more than the two roles.
- Destroying a chat's sandbox from the control center (stop and emergency stop are built).
- Charts; the overview is tables and figures. 95th-percentile time for turns on an existing
  sandbox, and the agent-reported cost per turn in the user's view, are not shown.
- A user cannot tell an administrator's stop from their own; both read "Stopped".
- Codex.

## Next

1. Owner: approve the budget, create the two capped test keys, decide on the open risks.
2. One live turn per agent and provider, in the playground, then the full live checklist above.
3. Replace the scripted measurements in this file with live ones, with the method.
