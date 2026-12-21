# Decisions: the earlier, longer record

This is DECISIONS.md as it stood before Batch B (commit ec4fbf7), kept word for word so that
nothing argued there is lost. Where Batch B changed a decision, the current one is in
[DECISIONS.md](../DECISIONS.md): items 2 (no Codex), 10 (previews straight from the sandbox),
17 (files lost after 60 minutes), 21 (fallback within one agent and provider, breaker in memory)
and the "Cut" list are superseded.

---


One page: what was chosen, why, and what it costs. Open findings are in [CURRENT_STATE.md](CURRENT_STATE.md).

**Trust.** Trusted: the API process (provider keys, database, Redis), the OpenSandbox server
(the only container with the Docker socket) and each sandbox's egress sidecar (network policy
and the injected key). Untrusted: the sandbox (agent CLI, model output, user code), the preview
it serves, and the browser. Whatever an agent produces is untrusted input to the API and the UI.

1. **Harness 1.0.x, not 2.0.x.** 2.0 needs a process stdin channel the OpenSandbox JavaScript
   SDK lacks. In 1.0 the bridge runs in the sandbox and the API connects over an authenticated
   WebSocket. Cost: one major behind; the adapter is about 300 lines.
2. **Claude Code on Anthropic; OpenCode on OpenAI or Anthropic.** One typed catalog says which
   agent runs which model and what it costs. The user picks both per chat. No Codex.
3. **Agent bridges baked into the sandbox image, by the harness's own template API.** Its
   files, commands and "already prepared" markers go into the image, so a first turn installs
   nothing (it reinstalled for 4 to 7 s before). Cost: a 1.5 GB image, a rebuild to upgrade.
4. **Default-deny egress, fixed when the sandbox is created.** Packages come through a
   read-only mirror we run: GET and HEAD, metadata and tarballs, one upstream, no redirects,
   one port on one address, and a path token the API signs per sandbox, by which request and
   concurrency limits are counted. Cost: package names reach the registry's logs.
5. **Keys never enter the sandbox.** It holds a placeholder; the sidecar swaps in the key only
   on `POST` to one path of one host over HTTPS, only while a turn is working. Our addon blanks
   the key (plain, hex, Base64) in responses, stops after 60 requests a minute, and stops by
   itself a turn's working time after a stored key is first used, even if the API has died.
   Limit: code in the sandbox can spend the key at that rate during a turn.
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
    binds to loopback. Cookies ignore ports: hosted, previews need their own domain (not built).
11. **Images pinned by tag and digest, dependencies exact.** Exceptions, each stated: `ws`
    forced to a fixed release; the sidecar is derived from the pinned image with two Python
    packages replaced, unused tools removed and Debian's upgrades from a dated archive snapshot.
12. **The application's spending limit is bookkeeping, not a cap.** A fixed amount is reserved
    under a lock before a turn starts (default limit 0), so the application stops *starting*
    turns at its limit. It does not bound what a provider charges: a turn can cost more than
    its reservation. Only a blocking limit at the provider caps actual charges.
13. **Fail closed on doubt.** Turns are admitted one at a time under one lock. A stored limit
    that cannot be read blocks new turns. An emergency stop stops turns even if the pause
    cannot be saved, and a turn admitted while one runs. The host configuration is the outer
    bound: an administrator can only tighten.
14. **Everyone signs in; nobody registers.** One sign-in page, one 12-hour HttpOnly,
    SameSite=Strict session (`Secure` on HTTPS); the account's status is read on every request,
    so disabling or revoking takes effect at once. An administrator creates regular users and
    the server makes each password, shown once. Administrators are created and reset on the
    host only: no route changes a role or touches an administrator, which rules out lockout
    and escalation with one rule. Chats from the anonymous period are kept, unreachable, and
    never given to another account. Cost: no self-service reset, no e-mail, no SSO.
15. **The control center is seven screens in the same app** (Users, Skills and Model Routing
    added by the owner's briefs to the four the reference names) and shows turn records, never
    message content. Three money figures stay apart: estimated, agent-reported, charged.
16. **Attachments live in PostgreSQL** and are copied into the workspace at turn start. Works
    for every agent; images are not also sent to the model as image input.
17. **A sandbox lives 60 minutes after its last turn began;** then a new, empty one is made.
    The conversation is kept, files are not.
18. **Time is measured on the API's clock; waiting for the user is kept apart** and is not
    working time. No key is held while a turn waits.
19. **A small warm pool, one per destination.** Two sandboxes (0 to 4) per provider with a
    key are made ahead of time, with that provider's egress rule and nothing else: no key, no
    file, no agent. A claim deletes its row in the statement that selects it (`for update skip
    locked`), so one sandbox goes to one chat and none comes back. Rows are in PostgreSQL, so
    a restart finds them; labelled sandboxes nothing records are removed after 90 s. Paused
    or emergency-stopped, it is emptied and not refilled. Any doubt falls back to creating one
    (6 s). Cost: 75 MB per idle sandbox. Not started ahead: the agent, which needs the
    chat's session and a stored key. Two upstream waits are shortened by their own settings.
20. **Plain SQL migrations and `pg`, no ORM.** OpenCode's title request is off; its five
    automatic retries cannot be switched off and are bounded by the deadline and reservation.

21. **Fallback is off until an administrator lists one, and never replays work** (replaces
    "no automatic switch"). Only another model of the same agent and provider qualifies: a
    sandbox reaches one provider and a session is not portable. It is used before anything is
    sent, or when the provider answers with an outage status and the turn has produced nothing.
    After any output, stop, refusal or unknown failure the turn ends with its partial reply.
    Each attempt holds its own reservation; requested and effective model are recorded. The
    per-model breaker is in memory. Cost: no cross-provider rescue.
22. **Two routed operations, because there are two:** a chat turn and a playground turn. What
    an agent does inside a turn uses that one model. Effort, answer size and the agent's own
    repeats are passed only where the adapter has a setting; elsewhere they are refused, never
    dropped (OpenCode: effort only).
23. **Skills are versioned, hashed text an administrator approves; rules pick them, not a
    model.** Activating an older version is the rollback. The harness's own `skills` setting
    writes them into the sandbox as its user; nothing of a skill runs on the host.

**Cut.** Codex; stopping idle sandboxes and restoring them from object storage;
more than one API process; self-service accounts; charts; a per-chat cost total and cache
tokens in the chat view; deleting a sandbox from the control center; a cloud deployment document.

**With another week.** Starting the agent before the first message; snapshot and restore of `/workspace`; running
turns and rate limits in Redis so the API can scale out; previews on their own domain; real
sandboxes in CI on native Linux; Codex.

**Platform.** Verified only on Docker Desktop for Windows. OpenSandbox's Docker runtime has no
access tokens for previews, so they are protected only by binding to loopback.
