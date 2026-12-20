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
   egress sidecar swaps it for the real key only on `POST` to one path of one host
   (`/v1/messages` or `/v1/responses`) over HTTPS, and only in a request that carries that
   placeholder. One provider per sandbox. The rule is created when a turn starts and deleted when
   it ends, and again at API start for turns that were cut off. The harness adapters ask for a
   wider rule (any method, any path); the API narrows it and refuses anything it cannot map.
   Limit: code in the sandbox can read the placeholder and so make model requests *through* the
   rule while a turn is running. It can spend the key; it cannot read it.
6. **The container is the isolation boundary; uid 1000 is defence in depth.** The in-sandbox
   control daemon listens on loopback without a token, so code in the sandbox can ask it to run
   commands. Verified that this yields no root, no capabilities and no way to change the egress
   policy or read the credential. We therefore do not rely on user separation inside a sandbox.
7. **One turn lifecycle, owned by the server** (`TurnsService`). A turn keeps running when the
   browser disconnects. Its events go to a Redis stream that any tab replays from the start;
   PostgreSQL is the record. If Redis is lost the agent is stopped, because nobody can see it.
   Between turns the sandbox keeps running with the agent detached; deleting the chat destroys it.
   Cost: one API process only, and an idle sandbox holds memory until it expires.
8. **File access is pinned to uid 1000 and fails closed** if the SDK cannot apply that identity.
   The adapter does not restrict paths to `/workspace` because the harness keeps its own state
   under `$HOME`. The user-facing file API must enforce the workspace root itself (not built yet).
9. **Local-only ports.** Every published port, including sandbox previews, binds to `127.0.0.1`.
10. **`ws` forced to 8.23.4** through a pnpm override, because the OpenCode adapter pins a version
    with a known memory-exhaustion advisory (GHSA-37g9-w4hg-h9qr). Remove when upstream updates.
11. **Images pinned by tag and digest, dependencies exact, lockfile committed.**
12. **Git author uses the GitHub no-reply address**, so commits link to the account without
    publishing a personal email.
13. **Spending is limited by reservation, not by estimate.** Before a turn starts, a fixed amount
    is reserved against the provider's limit under a lock; the turn is refused if it does not fit.
    The default limit is 0. Afterwards the turn is charged its priced token usage, or the whole
    reservation when usage is unknown, and never less than the reservation when it did not complete. One turn per chat, a cap on
    concurrent turns and a wall-clock deadline bound what one reservation can cover. Limit: usage
    is reported by the agent inside the sandbox, so this is accounting, not proof. The only limit
    a hostile sandbox cannot get around is a cap set on the key at the provider.
14. **Anonymous browser identity.** The first visit creates a user and an HttpOnly,
    SameSite=Strict cookie; only its hash is stored. Every query is scoped to the owner, and
    state-changing requests must come from the app's origin. The schema has a role column for a
    later admin surface. Cost: clearing cookies loses the chats; there is no login yet.
15. **Plain SQL migrations and `pg`, no ORM.** Five tables do not need one.

## Known limits

- Sandbox cold start is about 20 s with the egress sidecar. No warm pool yet.
- Verified only on Docker Desktop for Windows. The native Linux network path is untested.
- OpenSandbox's Docker runtime does not support its `secureAccess` endpoint tokens; previews are
  protected only by binding to loopback.
- No login and no rate limit on creating anonymous users. The API must stay on localhost.
- The session cookie is not marked `Secure`, because local development is plain HTTP.
- OpenCode retries a failed model request up to five times by itself and makes a second, small
  request to name the session. Both spend money against the same per-turn reservation.
- The sandbox's `/opt/opensandbox` volume (control daemon and the sidecar's public certificate)
  is writable by the sandbox user. It holds no secret.
