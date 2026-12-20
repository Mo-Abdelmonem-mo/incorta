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

1. **Harness 1.0.x, not 2.0.x.** In 1.0.x the agent bridge runs in the sandbox and the API
   connects over an authenticated WebSocket. 2.0.x (16 Dec 2026) needs a process stdin channel
   the OpenSandbox JavaScript SDK lacks. Cost: one major behind; the adapter is ~300 lines.
2. **Claude Code on Anthropic; OpenCode on OpenAI or Anthropic.** One typed catalog
   (`apps/api/src/agents/catalog.ts`) says which agent runs which model, what the broker may do
   and what a model costs. No automatic provider switching or retry. Codex is left for later.
3. **Agent bridges baked into the sandbox image.** A chat needs no registry at start and agent
   versions are locked. Cost: a ~1.5 GB image and a rebuild to upgrade.
4. **Default-deny egress, allowlist per sandbox, set once at creation;** nothing in a turn can
   widen it. So there is also no package registry: `npm install` fails in a sandbox, and the
   agent is told so. Opening one would open a way out for data; it waits for a filtered mirror.
5. **Credentials stay outside the sandbox.** The sandbox sees a placeholder; the egress sidecar
   swaps it for the key only on `POST` to one path of one host over HTTPS, only while a turn
   runs. Limit: code in the sandbox can spend the key during a turn, though it cannot read it.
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
    egress sidecar rebuilt from the pinned image with Brotli and h11 at fixed releases, pinned
    by hash (`egress/Dockerfile`), because it holds the credential.
11. **Spending is limited by reservation, not by estimate.** A fixed amount is reserved against
    the provider's limit, under a lock, before a turn starts; the default limit is 0. A turn
    that reached the agent is charged at least its reservation, more if its priced usage is
    higher, so under-reported usage cannot stretch the limit. Reported usage is stored apart.
    Limit: this is accounting inside the application, not actual cost and not a provider cap.
12. **Anonymous browser identity.** An HttpOnly, SameSite=Strict cookie whose hash is stored;
    every query is scoped to the owner. A role column is ready for an admin surface. No login.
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

## Known limits

Open findings and what is not verified are kept in one place: [CURRENT_STATE.md](CURRENT_STATE.md).
Platform limits: verified only on Docker Desktop for Windows; sandbox cold start is about 20 s;
OpenSandbox's Docker runtime has no `secureAccess` tokens, so previews are protected only by
binding to loopback; the session cookie is not marked `Secure` because local development is HTTP.
