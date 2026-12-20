# Current state

Updated 20 December 2026, end of Milestone 02 (workspace UI, workspace API, security follow-up).
**No request has been sent to a real model provider.** Every agent turn so far ran against a
scripted local stand-in. Nothing below is a claim about live model behaviour.

## How to read the test names

| Suite | What is real | What is scripted |
|---|---|---|
| `pnpm test` (47 API, 46 web) | Pure logic and component logic | n/a |
| `pnpm test:backend` (36) | API, PostgreSQL, Redis | The agent |
| `pnpm test:integration` (44) | API, PostgreSQL, Redis, OpenSandbox, sandbox image, Claude Code and OpenCode CLIs, the AI SDK harness | The provider (plain HTTP on the host) |
| `pnpm test:tls` (5) | OpenSandbox and its egress sidecar, over HTTPS | The provider; the sidecar additionally trusts one throwaway test authority |
| `pnpm test:browser` (7) | The web app in Chromium, API, PostgreSQL, Redis, OpenSandbox, the Claude Code CLI | The provider |

All five pass locally. CI runs lint, typecheck, build, the first two suites, a dependency audit
and the secret scan; it does not run sandboxes or a browser.

## Verified

**The workspace in a browser** (Playwright, Chromium, 1440 px unless stated). Screenshots are
in [docs/screenshots](docs/screenshots).

- A new chat with the agent and model pickers; the chat appears in the sidebar and opens by URL.
- A turn in which the real Claude Code CLI thinks, writes a file and starts a server: reasoning,
  two collapsible tool calls marked done, and the final text render in order. The sandbox pill
  reaches "Sandbox ready". Everything is still there after a reload.
- The file tree lists the file and the read-only viewer shows its content.
- The live preview shows the page the agent wrote.
- Stop ends a running turn; the partial answer is kept after a reload.
- A refresh in the middle of an answer rejoins the turn and the finished text has no repeats.
- An agent question is shown inline with its options, survives a refresh, and the answer
  continues the same turn.
- A text file attached to a message reaches the workspace and is listed with the message.
- Rename and delete from the sidebar. A second visitor gets "Chat not found" for the first
  visitor's chat and an empty list.
- At 390 px nothing is wider than the screen and the chat list opens on demand. The first Tab
  stop is a skip link and a message can be sent from the keyboard alone.
- The same seven tests pass in installed Microsoft Edge. Edge first failed one: after a refresh
  it held back the replayed stream of a turn that was waiting for an answer. The API now sends a
  keep-alive comment every second on turn streams, which cured it; the cause (something on
  this machine between the API and the browser) was not identified.
- axe-core reports no WCAG 2.x A or AA violation on the new-chat screen, a finished turn, the
  file viewer, an open question and the narrow chat list. Automated rules cover only part of
  WCAG; no screen reader was used and 200% zoom was not checked.

**Preview isolation.** The preview frame loads from `127.0.0.1:<port>`, sandboxed without
same-origin rights. The browser test reads the headers the browser really sent: the app's own
API requests carry the session cookie, no request to the preview does, and a credentialed
request from inside the agent's page to the app's API is refused and carries no cookie. The API
refuses any origin other than `http://localhost:<port>`.

**Workspace API** (backend and integration tests): another user gets 404 for sandbox status,
files and attachments. A path that leaves the workspace by `..` is refused as invalid; a symlink
pointing out of the workspace and a missing file both answer "not found". Files come back as JSON;
SVG and HTML are text, only PNG, JPEG, GIF and WebP (judged by content) are shown as images.
Uploads over 5 MB, empty uploads, a fifth file on one message and a ninth unsent file are
refused; hostile file names are reduced to a safe set; an attachment is never served as a page.

**Sandbox confinement** (asserted from the host with `docker inspect` and from inside):
uid 1000, not privileged, all capabilities dropped, no-new-privileges, 1 CPU, 2 GiB, 512
processes, no Docker socket, no host path mounted. Two sandboxes cannot see each other's files,
previews or network address. Outbound network is denied by default; the host's OpenSandbox API,
PostgreSQL and Redis ports are closed to a sandbox. Code in a sandbox cannot read or change its
egress policy or stored credential.

**Credential containment**, with synthetic credentials, per provider:

- The sandbox only ever holds a placeholder. The key is swapped in on `POST /v1/messages`
  (Anthropic) or `POST /v1/responses` (OpenAI) to the one allowed host, and only in a request
  carrying that sandbox's placeholder. Other methods, other paths, a guessed value and the other
  provider's sandbox get nothing.
- Proven over HTTP and over HTTPS. A server whose certificate the sidecar does not trust
  receives nothing. A request to the allowed address that names another site in its `Host`
  header is passed on without the key. Certificate verification was never turned off.
- A missing policy, a wrong host, a wrong header or more than one rule is refused and leaves
  nothing stored. Revoking stops injection. After a completed turn, a stopped turn and a turn
  ended by its deadline, the vault of that sandbox is empty (real CLI). Revocation at API start
  for a cut-off turn, and removal of the sandbox of an agent that ignores a stop, are tested
  with the scripted agent only.
- The broker has no expiry of its own. "Expiry" means: the turn deadline stops the turn and the
  rule is deleted when the turn ends.
- The synthetic key does not appear in sandbox files, environment, process arguments, the
  database, the Redis event log, API responses, the saved agent session, or the logs of the
  application, the egress sidecar and the OpenSandbox server.

**Turn lifecycle** (backend tests unless stated): ordered streaming; a repeated request runs
once; one turn per chat; a turn survives a closed browser and replays in two tabs; a reader that
connects before the turn's event log exists waits for it; a turn's log is capped at 50,000
events or 32 MB and the turn is then ended; a final state that fails to save is retried; an
agent that never returns is still ended and its sandbox destroyed; a turn cut off by a crash is
marked interrupted and never re-run; losing Redis stops the agent. With the real CLIs: follow-ups
continue the same agent session, also after an API restart; a chat whose sandbox no longer
exists gets a new one; each turn restarts the sandbox's 60-minute clock.

**Spending controls**: a turn is refused when its reservation does not fit the provider's limit;
the default limit is 0. A turn that reached the agent is charged the reservation or its priced
usage, whichever is higher; an agent reporting almost no usage is still charged the reservation;
exactly as many concurrent turns start as the limit has room for; an interrupted turn keeps its
reservation charged. OpenCode makes one model request per answer (its session-title request is
switched off).

## Security findings and their disposition

Image scans: grype 0.124.0, database of 20 Dec 2026. Counts are scanner matches, not confirmed
exploitable issues. No image is claimed to be free of vulnerabilities.

| Image | Critical | High | Disposition |
|---|---|---|---|
| Egress sidecar (holds the credential) | 22, was 24 | 225 | **Fixed:** Brotli 1.1.0 (a decoder flaw known to be exploited) and h11 0.14.0 replaced in a derived image; credential tests pass on it. **Accepted:** the other 22 are Debian 12 packages with no fix (curl, glibc, sqlite, libxml2, perl-base). None is on the path sandbox traffic takes as far as the code was read; that reading was not exhaustive. |
| Sandbox (`node:24-trixie-slim` + agents) | 18 | 172 | **Accepted:** 16 are Debian packages with no fix (the curl library and perl, both brought in by git). The process they could compromise is already run by the agent and holds no secret. 2 are `cross-spawn`, a Windows-only flaw in a Linux image. |
| OpenSandbox execd (upstream) | 0 | 25 | **Accepted** until an upstream release: Go standard library and `x/net`. |

No newer stable OpenSandbox release exists (1.3.1 is the latest; 1.3.2-rc.1 appeared today with
breaking changes and the same Python pins). Compensating controls: a sidecar is reachable only
from its own sandbox; sandboxes have default-deny egress; every port binds to loopback.

Still open:

- **A key echoed in a response body is visible to the sandbox.** The sidecar redacts it from
  response headers only. The broker therefore acts on one path per provider, chosen because it
  does not return the key. This rests on the provider's behaviour, which is not ours to test.
- **While a turn runs, code in the sandbox can make model requests through the broker.** It
  cannot read the key, but it can spend it, for at most the turn deadline (10 minutes by
  default). The broker has no expiry or request count of its own. Only a cap at the provider
  bounds this.
- **Usage is self-reported** and reservation accounting is not actual cost. A turn can cost the
  provider more than it is charged here.
- **OpenCode retries a failed model request up to five times.** This is fixed in OpenCode
  1.19.6 and the harness does not surface retries to the API, so it cannot be cut short. A real
  provider error can therefore mean six requests.
- **Provider-side hard caps were read about, not tried.** Both providers document limits that
  block requests, both monthly, neither exact under concurrency. The wording must be re-read on
  the provider's pages when the key is created.
- **Cookies ignore ports.** A preview is also reachable as `localhost:<port>`. If a user opens
  `http://localhost:<preview port>/api/...` by hand, the browser sends the session cookie to the
  agent's server. Links to this machine in model output are not clickable for that reason, but
  an agent can still ask the user to type one. The cookie alone is of no use from inside a
  sandbox (it cannot reach the API). Closing this needs previews on a separate registrable
  domain, or a session that is not a cookie.
- The preview port is open to anything on this machine. Previews are untrusted pages; the frame
  is sandboxed and holds no session, but a preview can show anything, including a fake login.
- Attachments uploaded and then removed from a draft stay in the database for 24 hours.
- Time spent waiting for the user's answer counts against the turn deadline.
- Creating anonymous users is not rate-limited; the API is for localhost only.
- Image layers: 145 secret-scanner pattern matches, all in published third-party package files.
  They were classified by location, not inspected one by one.

## Blockers for live provider execution

1. **Spending approval.** The proposed limits (Anthropic USD 3, OpenAI USD 2) are not approved
   for use, and the default limit is 0.
2. **A key per provider, created by the owner** with a provider-side cap, placed in `.env`.
3. **Acceptance of the open findings above**, in particular spending through the broker during
   a turn and the 22 unfixed Critical matches in the sidecar.
4. Then: one live turn per agent and provider, to confirm the model identifiers in the catalog,
   real streaming and tool events, and the price table.

## Not verified

- **Any live model call.**
- Sandbox states "starting" and "error" in the browser; an image attachment in the browser; a
  failed turn in the browser (each is covered at the API or in component tests only).
- OpenCode in the browser (covered by integration tests only).
- Firefox, Safari and installed Chrome. A screen reader. 200% zoom. 768 px and 1024 px widths.
- A start from a fresh clone on a second machine. Native Linux Docker.
- A real application build inside a sandbox: there is no package registry access (decision 4).

## Not built

Login and admin screens, usage and cost display, the AI Control Center. The turn records
(reserved, charged and reported amounts, tokens, status) are the integration point for them.

## Next

1. Approve a budget, create capped keys, run one live turn per agent and provider.
2. Show per-turn charge and usage in the UI, labelled as reservation accounting.
3. A filtered package mirror so an agent can install dependencies.
