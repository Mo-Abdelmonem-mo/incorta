# Decisions

One page. Each entry: what was chosen, why, and what it costs.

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

1. **Harness 1.0.x, not 2.0.x.** In 1.0.x the agent bridge runs inside the sandbox and the API
   connects to it over an authenticated WebSocket, which is the shape the brief draws. 2.0.x
   (released 16 Dec 2026) needs a process stdin channel that the OpenSandbox JavaScript SDK does
   not offer. Cost: we are one major behind; the adapter is ~300 lines and isolated in one folder.
2. **Claude Code on Anthropic; OpenCode on OpenAI or Anthropic.** One typed catalog
   (`apps/api/src/agents/catalog.ts`) is the only place that says which agent runs which model,
   what the broker may do for each provider, and what each model costs. A chat stores its choice
   and the backend rejects anything not in the catalog. No automatic provider switching or retry.
   Codex is left for later.
3. **Agent bridges baked into the sandbox image.** Chat start needs no package-registry egress
   and the agent versions are fixed by a lockfile. Cost: a ~1.5 GB image and a rebuild to upgrade.
4. **Default-deny egress, allowlist per sandbox, set once at creation.** The adapter does not
   expose `setNetworkPolicy`, so nothing in a turn can widen the allowlist.
5. **Credentials stay outside the sandbox.** The sandbox sees a per-session placeholder; the
   egress sidecar swaps it for the key only on `POST` to one path of one host over HTTPS, and
   only in a request that carries the placeholder. The rule exists only while a turn runs. The
   harness adapters ask for a wider rule (any method, any path); the API narrows it and refuses
   what it cannot map. Limit: code in the sandbox can spend the key through the rule during a
   turn, though it cannot read it.
6. **The container is the isolation boundary; uid 1000 is defence in depth.** The in-sandbox
   control daemon listens on loopback without a token, so code in the sandbox can ask it to run
   commands. Verified that this yields no root, no capabilities and no way to change the egress
   policy or read the credential. We therefore do not rely on user separation inside a sandbox.
7. **One turn lifecycle, owned by the server** (`TurnsService`). A turn outlives the browser
   connection; its events go to a Redis stream that any tab replays from the start, and
   PostgreSQL is the record. If Redis is lost the agent is stopped. The sandbox keeps running
   between turns and is destroyed with its chat. Cost: one API process only.
8. **File access is pinned to uid 1000 and fails closed** if the SDK cannot apply that identity.
   The adapter does not restrict paths to `/workspace` because the harness keeps its own state
   under `$HOME`. The user-facing file API enforces the workspace root itself: the path is
   checked in the API, passed to the sandbox as data (never as command text), and resolved again
   there through symlinks before anything is read. Files are returned as JSON, never as a page.
9. **Local-only ports.** Every published port, including sandbox previews, binds to `127.0.0.1`.
10. **`ws` forced to 8.23.4** through a pnpm override, because the OpenCode adapter pins a version
    with a known memory-exhaustion advisory (GHSA-37g9-w4hg-h9qr). Remove when upstream updates.
11. **Images pinned by tag and digest, dependencies exact, lockfile committed.** One exception
    is built locally: the egress sidecar is the pinned upstream image with Brotli and h11 moved
    to fixed releases, pinned by hash (`egress/Dockerfile`), because it holds the credential and
    upstream has no fixed release. Cost: we carry a patch until upstream does.
12. **Git author uses the GitHub no-reply address.**
13. **Spending is limited by reservation, not by estimate.** A fixed amount is reserved against
    the provider's limit, under a lock, before a turn starts; the default limit is 0. Every turn
    that reached the agent is charged at least its reservation, and more if its priced usage is
    higher, so an agent that under-reports cannot stretch the limit. Reported usage is stored
    separately and shown as such. Limit: this is accounting inside the application, not actual
    cost and not a provider cap. Only a hard cap at the provider is beyond a sandbox's reach.
14. **Anonymous browser identity.** An HttpOnly, SameSite=Strict cookie whose hash is stored;
    every query is scoped to the owner. A role column is ready for an admin surface. No login yet.
15. **Plain SQL migrations and `pg`, no ORM.** Six tables do not need one.
16. **Previews load straight from the sandbox, on another site than the app.** The app is served
    on `localhost` and accepts no other origin; previews are on `127.0.0.1`. The session cookie
    is host-only, so a page an agent wrote is never sent it, and the preview frame is sandboxed
    without same-origin rights. Previews are never proxied through the API. Cost: the app must
    be opened as `localhost`, and anything on this machine can open a preview port.
17. **Attachments live in PostgreSQL** (5 MB each, four per message), are copied into
    `/workspace/.attachments` when the turn starts and named in the prompt. This works for every
    agent and file type; images are not also sent to the model as image input yet.
18. **A sandbox lives 60 minutes after its last turn began.** Each turn restarts the clock. When
    it has expired the next turn gets a new, empty sandbox: the conversation is kept, files and
    the agent's own memory are not.
19. **Sandboxes have no package-registry access.** An agent can build with what the image holds
    (Node.js 24, npm, pnpm, git) but `npm install` fails. Opening a registry would also open a
    way out for data, so it waits for a filtered mirror.
20. **OpenCode's session-title request is switched off;** its five automatic retries cannot be
    (hard-coded in OpenCode 1.19.6). The deadline and the reservation bound what they can cost.

## Known limits

Open findings and what is not verified are kept in one place: [CURRENT_STATE.md](CURRENT_STATE.md).
Platform limits: verified only on Docker Desktop for Windows; sandbox cold start is about 20 s;
OpenSandbox's Docker runtime has no `secureAccess` tokens, so previews are protected only by
binding to loopback; the session cookie is not marked `Secure` because local development is HTTP.
