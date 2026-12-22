# Decisions

What was chosen, why, and what it costs. Trust boundaries and controls are in
[docs/SECURITY.md](docs/SECURITY.md).

1. **Three agents through the pinned harness adapters, version 1.0 and not 2.0.** Version 2.0 needs a process
   stdin channel that the OpenSandbox JavaScript SDK lacks. The agents' bridges are built into the sandbox image,
   so a chat installs nothing. *Cost:* one major version behind, and a 2.2 GB image.
2. **Keys never enter the sandbox.** It holds a placeholder. Its egress sidecar adds the key to one path of one
   fixed host, only while a turn works. Other egress is denied, except a read-only package mirror. *Cost:* code
   in a sandbox can still spend the key, at a bounded rate, during a turn.
3. **Provider keys are encrypted under a master key kept on the host.** Changing or revoking a key first stops
   the turns that run on it. *Cost:* the API process holds the keys in memory.
4. **One mechanism for switching, fallback and resume:** a new sandbox with the files copied in. After an idle
   stop the same agent and model go on with their own session; in every other case a new session is told the
   conversation. *Cost:* a sandbox start per change, which also loses the old tool history.
5. **Fallback needs evidence that nothing was done:** no model output and an unchanged workspace. Otherwise the
   turn ends and the user decides. *Cost:* some recoverable turns are not recovered.
6. **Idle sandboxes are saved, verified, then stopped.** The stored copy is read back and compared before the
   sandbox is removed; a failed save keeps it. *Cost:* another service, the object store.
7. **Two sandboxes per provider wait in a warm pool,** without key, file or agent. The agent is not started
   ahead, because that would put a credential in an idle sandbox. *Cost:* about 75 MB each.
8. **Previews come from an authenticated gateway on their own origin,** which hot reload needs. *Cost:* a wildcard
   certificate, and [a second domain](docs/SECURITY.md#previews-on-the-applications-domain) for full separation.
9. **The server owns a turn.** It outlives the browser; events go to a bounded Redis stream; PostgreSQL is the
   record. *Cost:* running turns live in one API process.
10. **The spending limit is accounting, not a cap.** A fixed amount is reserved before each attempt. Only the
    provider caps charges. *Cost:* the count errs high.
11. **Doubt fails closed.** An unreadable limit blocks turns, and an administrator can only tighten the host's
    bounds. Administrators are created on the host only, so no route can raise a role. *Cost:* no self-service.
12. **Skills are approved bundles picked by rules, not by a model.** Selection is predictable, versioned and
    free. *Cost:* keyword rules miss paraphrases.
13. **Exact dependency versions, images pinned by digest.** Builds repeat. *Cost:* security updates arrive only
    when a pin is moved.

**Cut.** More than one API process; self-service accounts (registration, password reset, e-mail, single sign-on, a
second factor); providers beyond Anthropic and OpenAI; starting an
agent before the first message; a deployment for more than a [private demonstration](docs/DEPLOYMENT.md) on one
server.

**With another week.** The sandbox server on a machine of its own; running turns and rate limits in Redis, so
that the API can scale out; real sandboxes in CI on every push; load tests.
