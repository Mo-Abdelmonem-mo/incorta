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
2. **OpenCode as the second agent.** It runs on the same Anthropic key as Claude Code, so one
   credential exercises both adapters. Codex would need a second provider account.
3. **Agent bridges baked into the sandbox image.** Chat start needs no package-registry egress
   and the agent versions are fixed by a lockfile. Cost: a ~1.5 GB image and a rebuild to upgrade.
4. **Default-deny egress, allowlist per sandbox, set once at creation.** The adapter does not
   expose `setNetworkPolicy`, so nothing in a turn can widen the allowlist.
5. **Credentials stay outside the sandbox.** The sandbox sees a placeholder; the egress sidecar
   swaps in the real header only for the allowed host and path. Limit: any process in the sandbox
   can make requests *through* that rule, so a hostile agent can spend the key against the allowed
   API even though it cannot read it. Budgets and provider-side limits are the control for that.
6. **The container is the isolation boundary; uid 1000 is defence in depth.** The in-sandbox
   control daemon listens on loopback without a token, so code in the sandbox can ask it to run
   commands. Verified that this yields no root, no capabilities and no way to change the egress
   policy or read the credential. We therefore do not rely on user separation inside a sandbox.
7. **Stop means pause.** `stop()` pauses the container and keeps the workspace; `destroy()` is
   the only path that deletes it. Cost: paused sandboxes hold disk until a chat is deleted.
8. **File access is pinned to uid 1000 and fails closed** if the SDK cannot apply that identity.
   The adapter does not restrict paths to `/workspace` because the harness keeps its own state
   under `$HOME`. The user-facing file API must enforce the workspace root itself (not built yet).
9. **Local-only ports.** Every published port, including sandbox previews, binds to `127.0.0.1`.
10. **`ws` forced to 8.23.4** through a pnpm override, because the OpenCode adapter pins a version
    with a known memory-exhaustion advisory (GHSA-37g9-w4hg-h9qr). Remove when upstream updates.
11. **Images pinned by tag and digest, dependencies exact, lockfile committed.**
12. **Git author uses the GitHub no-reply address**, so commits link to the account without
    publishing a personal email.

## Known limits

- Sandbox cold start is about 20 s with the egress sidecar. No warm pool yet.
- Verified only on Docker Desktop for Windows. The native Linux network path is untested.
- OpenSandbox's Docker runtime does not support its `secureAccess` endpoint tokens; previews are
  protected only by binding to loopback.
- No authentication or per-user ownership yet. The API must not be exposed beyond localhost.
