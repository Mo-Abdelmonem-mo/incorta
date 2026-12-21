# Decisions

One page: what was chosen, why, and what it costs. Open findings are in [CURRENT_STATE.md](CURRENT_STATE.md).

**Trust.** Trusted: the API process (provider keys, database, Redis), the OpenSandbox server
(the only container with the Docker socket) and each sandbox's egress sidecar (network policy
and the injected key). Untrusted: the sandbox (agent CLI, model output, user code), the preview
it serves, and the browser. Whatever an agent produces is untrusted input to the API and the UI.

1. **Harness 1.0.x, not 2.0.x.** 2.0 needs a process stdin channel the OpenSandbox JavaScript
   SDK lacks. In 1.0 the bridge runs in the sandbox and the API connects over an authenticated
   WebSocket. Cost: one major behind; the adapter is about 300 lines.
2. **Claude Code on Anthropic; OpenCode on OpenAI or Anthropic.** One typed catalog says which
   agent runs which model and what it costs. No automatic provider switch or retry. No Codex.
3. **Agent bridges baked into the sandbox image.** No download at chat start, versions locked.
   Cost: a 1.5 GB image and a rebuild to upgrade.
4. **Default-deny egress, fixed when the sandbox is created.** Packages come through a
   read-only mirror we run: GET and HEAD, metadata and tarballs, one upstream, no redirects,
   one port on one address, and a path token the API signs per sandbox, by which request and
   concurrency limits are counted. Cost: package names reach the registry's logs.
5. **Keys never enter the sandbox.** It holds a placeholder; the sidecar swaps in the key only
   on `POST` to one path of one host over HTTPS, only while a turn is working. Our addon blanks
   the key (plain, hex, Base64) in responses, stops after 60 requests a minute, and stops by
   itself a turn's working time after a stored key is first used, so a rule left by an API
   that died expires without it. Limit: code in the sandbox can spend the key at that rate
   during a turn.
6. **Where model requests go is stated, never defaulted.** The application is wired to the
   providers, tests to a local stand-in; a synthetic key is refused for a provider and a real
   key for a stand-in. Tests never see provider keys and their sandboxes reach only this host.
7. **The container is the boundary; uid 1000 is defence in depth.** Code in a sandbox gets no
   root, no capabilities and no way to change the egress policy or read the key (tested).
8. **One turn lifecycle, owned by the server.** A turn outlives the browser; its events go to a
   bounded Redis stream any tab replays; PostgreSQL is the record. Cost: one API process.
9. **Workspace files are read through the sandbox and never trusted.** Paths are checked in
   the API, passed as data, resolved again inside; content is returned as JSON, never as a page.
10. **Previews load straight from the sandbox on another host name** (`127.0.0.1`, the app on
    `localhost`), in a frame without same-origin rights, never through the API. Every port
    binds to loopback. Cookies ignore ports, so this holds only on one machine: hosted, previews
    must be served from a separate registrable domain, which is not built.
11. **Images pinned by tag and digest, dependencies exact.** Exceptions, each stated: `ws`
    forced to a fixed release; the sidecar is derived from the pinned image with two Python
    packages replaced, unused tools removed and Debian's pending upgrades applied from a dated
    archive snapshot, so every build gets the same packages. Moving the date is a tested change.
12. **The application's spending limit is bookkeeping, not a cap.** A fixed amount is reserved
    under a lock before a turn starts and the default limit is 0, so the application stops
    *starting* turns once its own count reaches the limit. It does not bound what a provider
    charges: a turn can cost more than its reservation, and usage is what the agent reports.
    Only a blocking limit at the provider caps actual charges.
13. **Fail closed on doubt.** Turns are admitted one at a time under one lock. A stored limit
    that cannot be read blocks new turns. An emergency stop stops turns even if the pause
    cannot be saved, and a turn admitted while one runs. The host configuration is the outer
    bound: an administrator can only tighten.
14. **Anonymous users, signed-in administrators.** A visitor gets an HttpOnly, SameSite=Strict
    cookie (also `Secure` when `WEB_ORIGIN` is HTTPS); every query is scoped to its owner. An
    administrator exists only once created on the host. Cost: no self-service accounts.
15. **The control center is four screens in the same app** and shows turn records, never
    message content. Three money figures stay apart: estimated, agent-reported, charged.
16. **Attachments live in PostgreSQL** and are copied into the workspace at turn start. Works
    for every agent; images are not also sent to the model as image input.
17. **A sandbox lives 60 minutes after its last turn began;** then a new, empty one is made.
    The conversation is kept, files are not.
18. **Time is measured on the API's clock; waiting for the user is kept apart** and is not
    working time. No key is held while a turn waits.
19. **Cold start: one upstream wait removed, no warm pool.** A new sandbox waited 15 s for a
    certificate that cannot be stale on a new volume (22 s became 6 s). A pool would do
    better, but a sandbox's network rules are fixed when it is created.
20. **Plain SQL migrations and `pg`, no ORM.** OpenCode's title request is off; its five
    automatic retries cannot be switched off and are bounded by the deadline and reservation.

**Cut.** Codex; a warm pool; stopping idle sandboxes and restoring them from object storage;
more than one API process; self-service accounts; charts; a per-chat cost total and cache
tokens in the chat view; deleting a sandbox from the control center; a cloud deployment document.

**With another week.** A warm pool per provider; snapshot and restore of `/workspace`; running
turns and rate limits in Redis so the API can scale out; previews on their own domain; real
sandboxes in CI on native Linux; Codex.

**Platform.** Verified only on Docker Desktop for Windows. OpenSandbox's Docker runtime has no
access tokens for previews, so they are protected only by binding to loopback.
