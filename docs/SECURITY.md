# Security

Agents run code that nobody has reviewed, so the design treats every sandbox as hostile and keeps everything of value
outside it. This page describes the controls, the tests that exercise them, and the boundaries an operator should know.

Tests are in [apps/api/test](../apps/api/test) or beside the code in `apps/api/src`, and in
[apps/web/e2e](../apps/web/e2e).

## Security architecture

| Trusted | Untrusted |
|---|---|
| The API process: provider keys, database, Redis, object store | The sandbox: agent, model output, packages, user code |
| The Docker guard, which holds the Docker socket, and the OpenSandbox server, which can only ask it for sandboxes | The page a sandbox serves |
| Each sandbox's egress sidecar, which holds a credential during a turn | Skill files, attachments and saved workspaces |
| The package mirror | The browser, and every request from it |

Doubt fails closed: an unreadable key means no key, an unreadable limit blocks turns, and an unknown destination stops a
turn before a sandbox exists.

## Credential isolation

| Control | Shown by |
|---|---|
| The sandbox holds only a placeholder. The sidecar adds the key to one method, path and host, for the one provider of that sandbox | `credential-containment.integration.test.ts`, `https-injection.tls.test.ts` |
| Nothing else reaches the provider's host: no other path or port, no request under a key the sandbox brought, no UDP, no TLS without a server name | Same files |
| A key echoed by the provider is blanked, in plain, hex and Base64 forms. An untrusted certificate stops the request | Same files |
| The credential works only during a turn, at most 60 times a minute, and expires by itself if the API stops | Same files |
| Stored keys use AES-256-GCM under a host-side master key. No response, log, audit row or table holds a key in clear | `providers.backend.test.ts`, `credential-cipher.test.ts` |
| Replacing or revoking a key stops its turns first | `providers.backend.test.ts` |
| Provider addresses are fixed in code; redirects are errors | `providers.backend.test.ts`, `provider-destination.test.ts` |

**Boundaries.** Code in a sandbox cannot read the key, but its requests to the provider are made with it while a turn works.
A key echoed in part, or in another encoding, is not recognized. If the API is killed during a turn, the sidecar stops using the
credential after the longest turn time plus 30 s (about 10.5 minutes by default); one that was never used expires with its
sandbox, within 60 minutes. Only the provider can revoke a key. Software on the host that intercepts TLS makes turns fail,
because the sidecar refuses its certificate: exclude Docker from the interception.

## Sandbox isolation

| Control | Shown by |
|---|---|
| The sandbox server cannot ask Docker for anything but a sandbox, its sidecar and their volume. Everything not on the list is refused, and requests are written anew | `docker-guard.test.ts` |
| Unprivileged user, no root through the runtime daemon, memory, CPU and process limits | `sandbox-isolation.integration.test.ts` |
| The command service demands a per-sandbox token, the preview port a signed challenge that only the API can answer. The sandbox holds neither secret | `sandbox-access.integration.test.ts`, `preview-guard.test.ts` |
| A pooled sandbox holds no key, file or agent, and goes to exactly one chat | `sandbox-pool.integration.test.ts`, `sandbox-pool.backend.test.ts` |
| A saved workspace is checked for paths, links, entry kinds, sizes and hash, holds no credential, and is never unpacked on the host. A saved agent session is a separate object holding only that conversation's files | `workspace-archive.test.ts`, `continuity.integration.test.ts`, `agent-session-restore.integration.test.ts` |
| Skills are validated text, versioned and hashed, imported by administrators only; a version whose content changed is held back | `skill-package.test.ts`, `skills.backend.test.ts` |

**Boundaries.** Sandboxes are containers and share the host's kernel. The OpenSandbox server controls every sandbox, and the
guard in front of Docker holds its socket, so the recommended host is a dedicated machine. Package install scripts
run inside the sandbox. What a skill tells an agent to do is for the administrator who imports it to judge.

## Authentication and authorization

| Control | Shown by |
|---|---|
| Every route except the health check and sign-in needs a session. The account is checked on each request | `accounts.backend.test.ts` |
| Every route of the running server is checked for its session, role and owner | `route-authorization.backend.test.ts` |
| Another account's chats, turns, files and attachments answer 404, to administrators as well | `accounts.backend.test.ts` |
| No route creates an administrator or changes a role: administrators are made on the host | Same file |
| A password handed out by an administrator opens nothing until its owner replaces it | `issued-password.backend.test.ts` |
| Sign-in attempts are limited by address, by account and by known browser | `hardening.backend.test.ts` |
| Over HTTPS the session cookie has the `__Host-` prefix: no other host can set, replace or shadow it | `hardening.backend.test.ts`, `same-site-preview.https.ts` |
| Administrator actions are recorded, without secrets | `audit.backend.test.ts` |
| Errors answer with fixed text and quote nothing of the request; the log names class, code and place | `error-answers.backend.test.ts` |

**Boundaries.** Sign-in uses a password without a second factor. Attempts from ten or more addresses can keep an account locked
for 15 minutes on a browser it has not used before; an administrator's reset ends the lockout, and an administrator is
freed on the host with `pnpm admin:create`.

## Network access controls

| Control | Shown by |
|---|---|
| Outbound traffic from a sandbox is denied except to its provider and the package mirror. The host, the management plane and the web ports of the DNS server are closed | `sandbox-isolation.integration.test.ts` |
| The mirror is read-only and serves only sandboxes with a signed address, each with its own limits | `package-mirror.integration.test.ts`, `registry-proxy.test.ts` |
| Every request, reading included, is refused when a browser says it comes from another origin. One that changes something also needs a JSON body. Uploads are refused unread without a session | `hardening.backend.test.ts`, `workspace.backend.test.ts`, `skills.backend.test.ts` |
| Previews have their own origin and never receive the application's cookie. Each request re-checks session, account and chat owner | `preview.backend.test.ts`, `workspace.e2e.ts` |
| A hostile preview on the application's own domain cannot read from it, change anything in it, sign the user out with a request, frame it or join its origin | `same-site-preview.https.ts`, in Chromium over HTTPS |
| Hosted, the proxy asks for a password before any page, file or API call, and passes it on to nobody. Previews are not asked: each has an unguessable name, given out after sign-in | `pnpm test:proxy` |

### Previews on the application's domain

A preview address is a credential while it lasts: 10 minutes, renewed while the pane is open. Access ends within about 3 s
of signing out. A preview shows whatever the agent wrote, which can include a page that imitates a sign-in form.

When previews share the application's domain, a password manager may offer a saved password there, and a page can set enough
cookies for the domain to sign the user out or keep previews from opening until the cookies are deleted. A separate domain for
previews removes these effects and is the recommended set-up.

## Resource and spending controls

| Control | Shown by |
|---|---|
| Turns, chats, attachments, streams and spending are limited per account | `turns.backend.test.ts`, `hardening.backend.test.ts`, `account-limits.backend.test.ts` |
| A fixed amount is reserved before each attempt, so simultaneous starts cannot pass the limit | `account-limits.backend.test.ts` |
| An administrator can tighten the host's limits, never loosen them | `admin.backend.test.ts` |
| Emergency stop ends running turns and refuses new ones | Same file |
| Fallback never repeats work that may have been done | `routing.backend.test.ts`, `continuity.integration.test.ts` |
| Automated tests cannot reach a real provider | `test-isolation.backend.test.ts` |

**Boundaries.** The application's limit is accounting, based on the usage that the agents report: it decides whether a turn
may start. The cap on charges is the blocking limit at the provider; the
[README](../README.md#add-a-provider-key) says how to set one.

## Security validation

- **Automated tests** cover every control above, with synthetic keys. Results are in
  [VALIDATION.md](VALIDATION.md#automated-tests).
- **Secrets:** Gitleaks runs on each push and over the whole history.
- **Dependencies and code:** `pnpm audit` runs on each push and reports no known vulnerabilities. The results of
  Semgrep Community were reviewed; none was assessed as a defect.
- **Images:** scanned with Grype. Dependencies with available fixes were updated or rebuilt where the pinned upstream
  versions allow it. Matches remain in upstream packages of the sandbox, sidecar, server and deployment images, some rated
  critical. Images are pinned, so fixes arrive when a pin is moved: rebuild and rescan them before a wider deployment.

This validation was done within the project; it is not an external audit or a penetration test.
