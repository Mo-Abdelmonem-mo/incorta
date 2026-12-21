# Decisions

Kept short. Each entry: what was chosen, why, and what it costs.

## Trust boundaries

| Zone | Trust | Holds |
|---|---|---|
| NestJS API process | Trusted | Provider credentials, database and Redis access, OpenSandbox API key |
| OpenSandbox lifecycle server | Trusted | Docker socket (the only container that has it) |
| Egress sidecar, one per sandbox | Trusted | Network policy and the injected provider credential |
| Agent sandbox | **Untrusted** | Agent CLI, model output, user code, `/workspace` |
| Generated preview (port 8080) | **Untrusted** | Anything the agent serves |
| Browser | Untrusted input | Never receives a credential |

Everything an agent produces (file names, file content, command output, preview pages) is
untrusted input to the API and the browser.

## Choices

1. **Harness 1.0.x, not 2.0.x.** In 1.0.x the agent bridge runs in the sandbox and the API
   connects over an authenticated WebSocket. 2.0.x (16 Dec 2026) needs a process stdin channel
   the OpenSandbox JavaScript SDK lacks. Cost: one major behind; the adapter is ~300 lines.
2. **Claude Code on Anthropic; OpenCode on OpenAI or Anthropic.** One typed catalog
   (`apps/api/src/agents/catalog.ts`) says which agent runs which model, what the broker may do
   and what a model costs. No automatic provider switching or retry. Codex is left for later.
3. **Agent bridges baked into the sandbox image.** A chat needs no registry at start and agent
   versions are locked. Cost: a ~1.5 GB image and a rebuild to upgrade.
4. **Default-deny egress, allowlist per sandbox, set once at creation;** nothing in a turn can
   widen it. Packages come through a read-only mirror we run (`registry/proxy.mjs`): GET and
   HEAD only, package metadata and tarballs only, one upstream, no redirects followed. A sandbox
   is allowed that one port on one address, and is served only under a path token the API signed
   for it, which is also what its request and concurrency limits are counted by (every sandbox
   arrives from the same address). Cost: package names reach the registry's logs (a slow leak,
   rate-limited), and installed packages are untrusted code like everything else there.
5. **Credentials stay outside the sandbox.** The sandbox sees a placeholder; the egress sidecar
   swaps it for the key only on `POST` to one path of one host over HTTPS, only while a turn
   runs and not while it waits for an answer. Our addon (`egress/incorta_guard.py`) blanks the
   key, and its hex and Base64 forms, in response bodies and stops injecting after 60 requests
   a minute. Limit: code in the sandbox can still spend the key at that rate during a turn,
   though it cannot read it; the broker rule has no expiry of its own, so an API that is killed
   leaves it in place until the API starts again or the sandbox expires.
6. **The container is the isolation boundary; uid 1000 is defence in depth.** Code in a sandbox
   can ask the in-sandbox control daemon to run commands. Verified that this yields no root, no
   capabilities and no way to change the egress policy or read the credential.
7. **One turn lifecycle, owned by the server** (`TurnsService`). A turn outlives the browser
   connection; its events go to a bounded Redis stream that any tab replays from the start, and
   PostgreSQL is the record. If Redis is lost the agent is stopped. Cost: one API process only.
8. **Workspace files are read through the sandbox, never trusted.** The path is checked in the
   API, passed to the sandbox as data (never as command text) and resolved again there through
   symlinks. Content is returned as JSON, never as a page.
9. **Every published port binds to `127.0.0.1`,** sandbox previews included.
10. **Images pinned by tag and digest, dependencies exact, lockfile committed.** Two patches are
    carried until upstream catches up: `ws` forced to 8.23.4 (GHSA-37g9-w4hg-h9qr), and the
    egress sidecar derived from the pinned image (`egress/Dockerfile`) with Brotli and h11 at
    fixed releases and its unused tools (curl, DNS tools, sniffer, sudo) removed.
11. **Spending is limited by reservation, not by estimate.** A fixed amount is reserved against
    the provider's limit, under a lock, before a turn starts; the default limit is 0. A turn
    that reached the agent is charged at least its reservation, more if its priced usage is
    higher, so under-reported usage cannot stretch the limit. Reported usage is stored apart.
    Limit: this is accounting inside the application, not actual cost and not a provider cap.
12. **Anonymous users, signed-in administrators.** A visitor gets an HttpOnly, SameSite=Strict
    cookie whose hash is stored; every query is scoped to the owner. An administrator exists
    only once created on the host (`pnpm admin:create`), signs in with a password (scrypt) and
    gets a new 12-hour session. The role is read from the database on every request. Request
    limits are counted in the one API process. Cost: no self-service accounts or reset.
13. **Previews load straight from the sandbox, on another host name than the app.** The app is
    served on `localhost` and the API accepts no other origin; previews are framed from
    `127.0.0.1`, sandboxed without same-origin rights, never proxied through the API. The frame
    and its requests get no session cookie (tested). Limit: cookies ignore ports, so a preview
    opened by hand as `localhost:<port>/api/...` would be sent it; links to this machine in
    model output are therefore not clickable.
14. **Attachments live in PostgreSQL** (5 MB each, four per message), are copied into
    `/workspace/.attachments` at turn start and named in the prompt. Works for every agent and
    file type; images are not also sent to the model as image input yet.
15. **A sandbox lives 60 minutes after its last turn began.** Then the next turn gets a new,
    empty one: the conversation is kept, files and the agent's own memory are not.
16. **OpenCode's session-title request is switched off;** its five automatic retries cannot be
    (fixed in OpenCode 1.19.6). The deadline and the reservation bound what they can cost.
17. **Plain SQL migrations and `pg`, no ORM. Git author uses the GitHub no-reply address.**
18. **The control center is four screens in the same app,** as agreed: Overview (usage, cost,
    latency, running turns), Agents & Models (providers and credential references, allowed
    pairs, profiles, prompt versions), Playground, Limits & Security (limits, pause, emergency
    stop, audit). It shows turn records only, never message content. A playground run is an
    ordinary charged turn in a chat the administrator owns.
19. **The host configuration is the outer bound.** An administrator can lower a spending limit,
    shorten turns, allow fewer at once or reserve more per turn, never the reverse; limits and
    the pause switch are read under the spending lock. Which requests get the credential is
    code, not a setting. Prompt versions are never edited: restoring is choosing an older one.
20. **Time is measured on the API's clock and waiting is kept apart.** A turn's deadline counts
    working time only; a turn may wait 15 minutes in all for answers, with the credential withdrawn meanwhile.
21. **Where model requests go is stated, never defaulted.** The application is wired to the
    real providers; tests are wired to a local stand-in. A synthetic test key is refused for a
    provider, a real key is refused for a stand-in, a stand-in may not be a provider address,
    and test sandboxes may reach only the local host. Tests never see the provider keys.
22. **Fail closed on doubt.** A stored limit that can no longer be read blocks new turns until
    an administrator saves it again; turns are admitted one at a time under one lock; an
    emergency stop stops turns even when the pause cannot be saved, and says so.
23. **Cold start: one upstream wait removed, no warm pool.** A new sandbox waited 15 s for a
    certificate that, on a new volume, cannot be stale (22 s became 6 s). A pool of ready
    sandboxes would do better but each sandbox's network rules are fixed when it is created.

## What was cut

Codex; a warm sandbox pool; stopping idle sandboxes and restoring them from object storage
(a sandbox is simply replaced after 60 minutes); more than one API process; self-service
accounts; charts; sending images to the model as image input; deleting a sandbox from the
control center; a cloud deployment document.

## With another week

A warm pool keyed by provider; snapshot and restore of `/workspace`; running turns and rate
limits moved to Redis so the API can scale out; previews on their own registrable domain;
native Linux verified in CI with real sandboxes; Codex as a third agent.

## Known limits

Open findings and what is not verified are kept in one place: [CURRENT_STATE.md](CURRENT_STATE.md).
Platform limits: verified only on Docker Desktop for Windows;
OpenSandbox's Docker runtime has no `secureAccess` tokens, so previews are protected only by
binding to loopback; the session cookie is `Secure` only when `WEB_ORIGIN` names an HTTPS origin
(a hosted deployment), since local development is HTTP.
