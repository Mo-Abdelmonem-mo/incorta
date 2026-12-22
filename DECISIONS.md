# Decisions

What was chosen, why, and what it costs. Open findings are in [docs/SECURITY.md](docs/SECURITY.md).

**Trust.** Trusted: the API process (keys, database, Redis, object store), the OpenSandbox server and each
sandbox's egress sidecar. Untrusted: the sandbox (agent, model output, user code), the preview it serves,
skill files, saved workspaces and the browser.

1. **Three agents through the pinned harness adapters, version 1.0 and not 2.0.** Version 2.0 needs a process
   stdin channel that the OpenSandbox JavaScript SDK lacks. The agents' bridges are built into the sandbox image,
   so a chat installs nothing. One typed catalog says which agent runs which model with which settings; a
   setting an adapter lacks is refused, never dropped. *Cost:* one major version behind, and
   a 2.2 GB image.
2. **Keys never enter the sandbox.** It holds a placeholder. The sidecar adds the key only to a `POST` to
   one path of one fixed host, only while a turn works, and delivers nothing else to that host. Other
   egress is denied, except a read-only package mirror. *Cost:* code in a sandbox can still spend the key,
   at a bounded rate, during a turn.
3. **Provider keys are encrypted under a master key kept on the host.** A stored key wins over the
   environment's; one that cannot be read leaves the provider with no key. Changing or revoking a key first
   stops the turns that run on it. Destinations are fixed in code. *Cost:* one API process holds the keys in
   memory.
4. **One mechanism for switching, fallback and resume:** a new sandbox, the files copied in, and a new agent
   session that is told the conversation. Native sessions are not moved, because nothing shows that they are
   portable. `tar` runs only inside sandboxes; the host checks the archive's bytes. *Cost:* a sandbox start
   per change, and the new session does not know the old tool history.
5. **Fallback needs evidence that nothing was done.** It runs before anything is sent, or after an outage
   with a silent stream, no model output and an unchanged workspace. Otherwise the turn ends and the user
   decides. *Cost:* some recoverable turns are not recovered.
6. **Idle sandboxes are saved, verified, then stopped.** The stored copy is read back and compared with its
   hash before the sandbox is removed. A failed save keeps the sandbox. *Cost:* another service, the object
   store.
7. **Two sandboxes per provider wait in a warm pool,** without key, file or agent. Each goes to one chat and
   never returns. The agent is not started ahead, because that would put a credential in an idle sandbox.
   *Cost:* about 75 MB per waiting sandbox.
8. **Previews are served by an authenticated gateway on their own origin.** Each request and WebSocket
   re-checks the capability, session, account and chat owner. Hot reload needs a real origin. On the
   application's domain that is safe only with host-bound cookies and with cross-origin reads refused too.
   *Cost:* a wildcard certificate; [some risks remain](docs/SECURITY.md#open-risks) without a second domain.
9. **The server owns a turn.** It outlives the browser; events go to a bounded Redis stream; PostgreSQL is
   the record. *Cost:* running turns live in one API process.
10. **The spending limit is accounting, not a cap.** A fixed amount is reserved before each attempt, and no
    turn starts beyond the limit. Only the provider caps charges. *Cost:* the count errs high.
11. **Doubt fails closed.** Turns are admitted under one lock, an unreadable limit blocks them, an emergency
    stop works even when it cannot be saved, and an administrator can only tighten the host's bounds.
12. **Everyone signs in; nobody registers.** Administrators are created on the host only, so no route can
    raise a role. The control center shows records, never message content. *Cost:* no self-service.
13. **Skills are approved bundles picked by rules, not by a model.** Selection is predictable, versioned and
    free. Scripts run only in the sandbox. *Cost:* keyword rules miss paraphrases.
14. **Plain SQL migrations, exact dependency versions, images pinned by digest.** Builds repeat. *Cost:*
    security updates arrive only when a pin is moved.

**Cut.** More than one API process; self-service accounts; providers beyond Anthropic and OpenAI; moving an
agent's native session; starting an agent before the first message; an executed deployment (the
[runbook](docs/DEPLOYMENT.md) is untested on a server).

**With another week.** Something narrower than the Docker socket for the sandbox server; running turns and
rate limits in Redis, so that the API can scale out; real sandboxes in CI on every push; a dynamic security
scan and a rehearsed deployment.
