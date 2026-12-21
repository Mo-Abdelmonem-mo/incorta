# Decisions

One page: what was chosen, why, and what it costs. The longer record of earlier decisions is
in [docs/DECISIONS-HISTORY.md](docs/DECISIONS-HISTORY.md); open findings and evidence are in
[CURRENT_STATE.md](CURRENT_STATE.md).

**Trust.** Trusted: the API process (keys, database, Redis, object store), the OpenSandbox
server and each sandbox's egress sidecar. Untrusted: the sandbox (agent, model output, user
code), the preview it serves, skill files, saved workspaces, and the browser.

1. **Harness 1.0.x; three agents.** Claude Code (Anthropic), OpenCode (either provider) and
   Codex (OpenAI) run through the pinned AI SDK harness adapters, their bridges baked into the
   sandbox image. One typed catalog says which agent runs which model and which settings each
   adapter really has; a setting an adapter lacks is refused, never dropped.
2. **Keys never enter the sandbox.** It holds a placeholder; the sidecar adds the key only on
   `POST` to one path of one fixed host, only while a turn works, and delivers nothing else to
   that host: a request the key was not put into is dropped, so a sandbox cannot talk to the
   provider under a key of its own. Egress is default-deny. Limit: code in a sandbox can spend
   the key at a bounded rate during a turn.
3. **Provider keys are stored encrypted, or come from the environment.** AES-256-GCM, with
   the provider's id bound in, under a master key that lives on the host and not in the
   database. A stored key wins; the environment key is only the bootstrap. A stored key that
   cannot be read leaves the provider with no key: the environment's is never used in its place.
   Revoking, replacing or switching off a key stops the turns running on it before the next key
   takes effect. No API, log or audit row returns a key. Destinations are fixed in code, so
   there is nothing to point at an internal address. The master key is changed with one host
   command, all rows or none. Cost: one API process holds the keys in memory.
4. **One mechanism for fallback, switching and resume:** a new sandbox for the destination, the
   chat's files copied in, a new agent session told what was said. Native sessions are never
   moved or saved, because nothing shows they are portable. The archive is packed and unpacked
   by `tar` inside sandboxes; the host only checks bytes (size, entry kinds, paths, nothing
   stored beneath a link, hash). The old sandbox loses its credential first and is removed last.
   Cost: every change of agent, model or provider costs a sandbox start, and the new session
   knows the text of the conversation, not the old one's tool history.
5. **Fallback happens only on evidence.** An administrator lists the chain, across agents and
   providers. It is used before anything is sent, or after a provider outage when the stream
   was silent, the model produced nothing *and* the workspace has the same fingerprint as
   before. Otherwise the turn ends, says the agent may have acted, and runs nothing again
   until the user continues. Each attempt holds its own reservation inside one deadline.
   The breaker state is written through to Redis. With a chain, the agent's own repeats are off.
6. **Idle sandboxes are saved, verified, then stopped.** The workspace goes to S3-compatible
   object storage, is read back and compared with its hash, and only then is the sandbox
   removed. Two versions are kept; a failed save keeps the sandbox; a turn and a save exclude
   each other on the chat's row lock. A damaged copy fails the turn safely; only the owner can
   choose to start empty. Cost: without object storage, files are lost after 60 minutes.
7. **Previews come only through an authenticated gateway on their own origin.** A second
   listener serves `<160-bit capability>.<preview domain>`; every request and WebSocket
   re-checks the capability, the session it was issued to, the account and chat ownership; the
   target is derived on the server. The sandbox never sees the app's cookie. The frame has an
   origin of its own, which a development server's hot reload needs; that is safe only because
   the preview domain is another site than the app, which start-up enforces. A sandbox's command
   port demands a per-sandbox token the workload does not hold. Limit: the pinned runtime still
   publishes the preview port on loopback, so a local process can reach it past the gateway.
8. **Skills are versioned bundles an administrator approves; rules pick them, not a model.**
   Up to 64 text files and 4 MiB, so a full package with data and scripts fits. Scripts run
   only in the sandbox, with its Python 3.13, its network policy and no credential. A turn
   records what was provisioned and, separately, what a tool call was seen to use.
9. **One turn lifecycle, owned by the server.** A turn outlives the browser; events go to a
   bounded Redis stream; PostgreSQL is the record. Cost: one API process.
10. **The spending limit is bookkeeping, not a cap.** A fixed amount is reserved before each
    attempt; the application stops *starting* turns at its limit. Only the provider caps charges.
11. **Fail closed on doubt.** One admission lock; an unreadable limit blocks turns; an emergency
    stop works even if it cannot be saved; an administrator can only tighten the host's bounds;
    one account cannot hold every running-turn place, and chats, uploads and streams are capped.
12. **Everyone signs in; nobody registers.** Administrators are made on the host only. The
    control center shows records and actions, never message content or chat titles.
13. **Plain SQL migrations, exact dependency versions, images pinned by digest.**

**Not built.** More than one API process; self-service accounts; Google and OpenRouter (the
provider list is a typed table, nothing pretends to support them); moving an agent's native
session; a hosted deployment (the runbook in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) is unexecuted).

**With another week.** The preview port unreachable from the host except through the gateway;
running turns in Redis so the API can scale out; real sandboxes in CI; a live OpenAI run.

**Platform.** Verified only on Docker Desktop for Windows, with scripted providers; the live
run so far is Claude Code on Anthropic.
