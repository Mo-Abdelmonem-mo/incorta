# Security

What is trusted, which controls exist and which test shows each, what was found, and what remains open. The
system is not claimed to be free of vulnerabilities. A test shows the case it runs, with synthetic keys.

## Trust boundaries

| Trusted | Untrusted |
|---|---|
| The API process: provider keys, database, Redis, object store | The sandbox: agent, model output, packages, user code |
| The Docker guard, which holds the Docker socket, and the OpenSandbox server, which can only ask it for sandboxes | The page a sandbox serves |
| Each sandbox's egress sidecar, which holds a credential during a turn | Skill files, attachments and saved workspaces |
| The package mirror | The browser, and every request from it |

## Controls

Tests are in [apps/api/test](../apps/api/test) or beside the code in `apps/api/src`, and in
[apps/web/e2e](../apps/web/e2e).

### Provider credentials

| Control | Shown by |
|---|---|
| The sandbox holds only a placeholder. The sidecar adds the key to one method, path and host, for the one provider of that sandbox | `credential-containment.integration.test.ts`, `https-injection.tls.test.ts` |
| Nothing else reaches the provider's host: no other path or port, no request under a key the sandbox brought, no UDP, no TLS without a server name | Same files |
| A key echoed by the provider is blanked, in plain, hex and Base64 forms. An untrusted certificate stops the request | Same files |
| The credential works only during a turn, at most 60 times a minute, and expires by itself if the API dies | Same files |
| Stored keys use AES-256-GCM under a host-side master key. No response, log, audit row or table holds a key in clear | `providers.backend.test.ts`, `credential-cipher.test.ts` |
| Replacing or revoking a key stops its turns first. An unreadable key means no key, not the environment's | `providers.backend.test.ts` |
| Provider addresses are fixed in code; redirects are errors | `providers.backend.test.ts`, `provider-destination.test.ts` |
| Automated tests cannot reach a real provider | `test-isolation.backend.test.ts` |

### Sandbox

| Control | Shown by |
|---|---|
| The sandbox server cannot ask Docker for anything but a sandbox, its sidecar and their volume. Everything not on the list is refused, and requests are written anew | `docker-guard.test.ts` |
| Unprivileged user, no root through the runtime daemon, memory, CPU and process limits | `sandbox-isolation.integration.test.ts` |
| Outbound traffic is denied except to the sandbox's provider and the package mirror. The host, the management plane and the web ports of the DNS server are closed | Same file |
| The command service demands a per-sandbox token, the preview port a signed challenge that only the API can answer. The sandbox holds neither secret | `sandbox-access.integration.test.ts`, `preview-guard.test.ts` |
| A pooled sandbox holds no key, file or agent, and goes to exactly one chat | `sandbox-pool.integration.test.ts`, `sandbox-pool.backend.test.ts` |
| The mirror is read-only and serves only sandboxes with a signed address, each with its own limits | `package-mirror.integration.test.ts`, `registry-proxy.test.ts` |
| A saved workspace is checked for paths, links, entry kinds, sizes and hash, holds no credential, and is never unpacked on the host. A saved agent session is a separate object holding only that conversation's files | `workspace-archive.test.ts`, `continuity.integration.test.ts`, `agent-session-restore.integration.test.ts` |

### Application

| Control | Shown by |
|---|---|
| Every route except the health check and sign-in needs a session. The account is checked on each request | `accounts.backend.test.ts` |
| Another account's chats, turns, files and attachments answer 404, to administrators as well | Same file |
| No route creates an administrator or changes a role | Same file |
| Every route of the running server is checked for its session, role and owner | `route-authorization.backend.test.ts` |
| A password handed out by an administrator opens nothing until its owner replaces it | `issued-password.backend.test.ts` |
| Administrator actions are recorded, without secrets | `audit.backend.test.ts` |
| Errors answer with fixed text and quote nothing of the request; the log names class, code and place | `error-answers.backend.test.ts` |
| Sign-in attempts are limited by address, by account and by known browser | `hardening.backend.test.ts` |
| Every request, reading included, is refused when a browser says it comes from another origin. One that changes something also needs a JSON body. Uploads are refused unread without a session | `hardening.backend.test.ts`, `workspace.backend.test.ts`, `skills.backend.test.ts` |
| Previews have their own origin and never receive the application's cookie. Each request re-checks session, account and chat owner | `preview.backend.test.ts`, `workspace.e2e.ts` |
| Hosted, the proxy asks for a password before any page, file or API call, and passes it on to nobody. Previews are not asked: each has an unguessable name, given out after sign-in | `pnpm test:proxy` |
| Over HTTPS the session cookie has the `__Host-` prefix: no other host can set, replace or shadow it. The proxy passes on only the application's two cookies | `hardening.backend.test.ts`, `same-site-preview.https.ts` |
| A hostile preview on the application's own domain cannot read from it, change anything in it, sign the user out, frame it or join its origin | `same-site-preview.https.ts`, in Chromium over HTTPS |
| Turns, chats, attachments, streams and spending are limited per account | `turns.backend.test.ts`, `hardening.backend.test.ts`, `account-limits.backend.test.ts` |
| Skills are validated text, versioned and hashed, imported by administrators only; a version whose content changed is held back | `skill-package.test.ts`, `skills.backend.test.ts` |
| Fallback never repeats work that may have been done | `routing.backend.test.ts`, `continuity.integration.test.ts` |

## Findings fixed

Severities are this project's own assessment; "n/r" means not rated.

| Severity | Finding | Now |
|---|---|---|
| Medium | Sandbox code could send the provider requests under its own key, on any path or port | The sidecar delivers only the request the credential was put into |
| Medium | A sandbox could reach ports 80 and 443 of the machine's DNS server, often a router | Dropped in the sidecar's port filter |
| Medium | A crafted archive could be read differently by the host's check and by `tar` | Strict checks of checksum, type and size |
| Medium | A sign-in under way during an administrator's reset or disable still received a session; a password change under way overwrote the reset | Both are stored only over the password that was checked |
| Medium | One account could hold every running-turn place; storage, streams and spending were not limited per account | Per-account limits |
| Medium | A third party could lock an account, and nobody could end the lockout | Limits per address and known browser; an administrator's reset ends it. A repeat remains possible (risk 11) |
| Medium | Each health check opened new database and Redis connections | Shared connections and a short cache |
| Low | A turn could start on an account disabled while the turn waited for admission | Checked again under the lock |
| Low | A NUL or half a surrogate pair in text lost the agent's reply | Replaced before storing |
| Low | An administrator went on knowing a password they handed out; failed sign-ins kept whatever was typed as the address | The owner must replace it first; an address is kept only when it names an account |
| Low | An error's text could repeat the start of a request body in the answer or the log | Fixed texts, and a log without the message |
| Low | Changing requests relied on the Origin header alone; expired sessions stayed stored; a handed-over conversation could close its own marker; a setting could place previews on the application's site | Each closed |
| n/r | A sandbox's command and preview ports answered any process on the machine | Token and signed challenge |
| n/r | An unreadable stored key fell back to the environment's; a revoked key stayed in use by running turns | No key; the turns are stopped first |
| n/r | A credential outlived an API that died; emergency stop could miss a turn being admitted; the running-turn limit could be exceeded by one; an unreadable setting fell back to a looser one | Each closed |
| n/r | Uploads were read before the session check; the development web server allowed cross-origin reads | Each closed |
| Scanner | The sidecar's TLS and proxy libraries, PostgreSQL and the OpenSandbox server image were outdated | Updated or rebuilt, see below |

**Incident.** During an integration run a code change was half applied, and Claude Code contacted Anthropic
with a **synthetic** key. The key was rejected; no real key existed and nothing was charged. A missing or
unknown destination now stops a turn before a sandbox exists.

**Git history.** An early screenshot in the history shows the password of a disposable test account. The
current picture covers it; history was not rewritten.

## Image scans

Grype 0.124.0. Counts are scanner matches by package version, not confirmed exploitable issues.

| Image | Critical | High | Note |
|---|---|---|---|
| OpenSandbox server, from [server/Dockerfile](../server/Dockerfile) | 1 | 31 | Upstream image: 19 and 168. Left: CPython CVE-2026-115557, fixed only in Python 3.11.18 |
| Egress sidecar, holds the credential | 2 | 46 | glibc, see below. 6 High have fixes upstream does not take yet |
| Sandbox | 22 | 190 | Holds no secret, and code in it may run anything anyway. 2 Critical and 50 High have fixes: three packages inside npm, pnpm and the pinned agent runtimes |
| Package mirror | 0 | 10 | Node.js on a base without a shell |
| Docker guard | 0 | 10 | The same base |
| OpenSandbox execution daemon, upstream | 0 | 25 | |
| PostgreSQL 18.7, Redis 8.4 | 0 | 0 | The official images with Alpine's fixes |
| Object store | 0 | 1 | glibc |
| Deployment: API | 0 | 10 | Node.js on a base without a shell |
| Deployment: web | 0 | 8 | Internet-facing. 7 are in Caddy's own program, with no newer official build |

The sidecar's two Critical matches are CVE-2026-5450 in two glibc packages: a one-byte overflow in `scanf` with one
format. No such format was found in the image; formats built at run time **cannot be excluded**.

A Debian 13 sidecar ([egress/trixie](../egress/trixie), 2 Critical and 102 High) removes the glibc
matches and has others. It is **not the default**: it builds on x86-64 only, has never carried a real provider request, and
lacks the port filter, the preview guard and the newer libraries. `pnpm egress:build:trixie` builds it, and
`OPENSANDBOX_EGRESS_IMAGE=incorta-egress:trixie` in `.env` selects it.

Other tools: Gitleaks found no secret in the history or the working tree. `pnpm audit` reports no known
vulnerabilities. Semgrep Community gave ten results, none assessed as a defect: a made-up address in a test, log lines and a start
command of the sidecar, and images whose user is set by their base or needed by the sidecar. Its rule set is thin. **No
dynamic scan of the running application was made.** For one, `pnpm --filter @incorta/api security-qa-server`
starts the API as an isolated target: its own database, no provider key, spending limits of 0, port 3101.

## Open risks

None of these is accepted here on behalf of whoever runs the system.

**Before any hosted use**

1. **Control of the OpenSandbox server is still control of every sandbox.** It reaches Docker only through a guard
   that refuses privileged containers, host mounts and namespaces, and containers it did not create. What is left:
   any code in the sandbox and sidecar images, with network administration rights on Docker's default bridge and
   without the egress filter; and the guard itself, which holds the socket. OpenSandbox 1.3.1 refuses gVisor
   together with the network policy that contains the credential; Kata needs hardware virtualization. The
   realistic boundary is a machine used for nothing else.
2. **The image matches above** have no complete fix.
3. **Development secrets must not be reused.** Generate new infrastructure secrets, master key and administrator
   password, and revoke development provider keys. Rotation was rehearsed on a throwaway stack for PostgreSQL,
   Redis, the object store and OpenSandbox; for the mirror secret, the administrator password and
   re-encryption under a new master key it was not rehearsed on real data.
4. **No dynamic scan and no independent human audit.**

**Provider credential and cost**

5. **Code in a sandbox can spend the key during a turn:** at most 60 requests a minute while a turn works. It
   cannot read the key. Only a limit at the provider bounds the cost.
6. **If the API is killed during a turn,** the sidecar stops using the credential after the longest turn time
   plus 30 s, counted from first use (about 10.5 minutes by default). One never used stays usable until the
   sandbox expires, within 60 minutes. The sidecar keeps the timer and is not protected against itself.
7. **A partial, masked or otherwise encoded echo of a key is not blanked.**
8. **Token usage is reported by the agents themselves,** so a turn can cost more than is counted here. OpenCode
   repeats a failed model request up to five times, and the pinned version cannot switch that off.
9. **Stopping a turn does not revoke a key.** Only the provider can.
10. **TLS-intercepting software on the host makes turns fail.** The sidecar refuses the substituted certificate,
    so the key is not sent. Exclude Docker from the interception; do not add that certificate to the sidecar.

**Accounts and previews**

11. **The lockout attack can be repeated.** Ten or more addresses can keep an account out for 15 minutes on a
    browser it has never used. An administrator's reset ends it; an administrator is freed only on the host
    (`pnpm admin:create`). At most 50 passwords can be tried per window, or 75 with five stolen device cookies.
12. **Audit entries of failed sign-ins from an earlier version** keep what was typed as the e-mail address,
    including a password typed there by mistake. New entries do not; the old ones were not altered.
13. **There is no second factor.** An administrator knows a password they hand out until its owner replaces it, which
    the first sign-in demands. Until then the administrator could sign in with it first.
14. **Access to a preview ends up to about 3 s after sign-out, not at once.** A preview address is a credential
    while it lasts: 10 minutes, renewed while the pane is open.
15. **A preview can show anything,** a false sign-in page included. It has its own origin, but the user has to
    notice. On the application's own domain more remains: a password manager may offer the saved password there;
    enough cookies set for the domain push the session cookie out, which signs the user out, or stop previews
    from opening until they are deleted; and every other site on that domain shares it with pages an agent wrote.
    A separate domain for previews closes all three.

**Operation**

16. **One API process.** Rate limits and running turns are in its memory. A second process on the same database is
    not supported and could fill the warm pool to twice its size.
17. **Emergency stop** waits up to 2 s for turns being admitted. One that takes longer is stopped but not counted: it
    ends before an agent starts, but is charged its reservation. Stopping a single turn as an administrator asks for
    no confirmation.
18. **Package install scripts run in the sandbox,** without a secret or another destination. Package names reach
    the mirror's log and the public registry.
19. **Nothing checks what a skill's text tells an agent to do.** Importing one is an administrator's judgement.
20. **Pinned packages age.** The sidecar and server images use Debian's packages of 21 December 2026. Later fixes
    arrive only when that date is moved and the images are rebuilt and tested.
    The Alpine fixes are lower bounds, not pins.
21. **The object store image is a `latest` tag pinned by digest,** so there is no version tag to follow. MinIO is
    licensed under AGPLv3 and runs unmodified as a separate service; offering this to others as a service raises
    source obligations to review.
22. **Two upstream waits are shortened** by their own settings: for the certificate in a new sandbox, and after each
    command. The second is safe only while a sandbox's network policy never changes after creation.
23. **Idle resources.** Waiting sandboxes hold about 75 MB each, for up to 60 minutes after the API stops. A
    playground run keeps its sandbox until it expires. Attachments removed from a draft stay stored for 24 hours.
24. **Secret-scanner matches in third-party files of the images** were classified by location, not inspected one by
    one.
25. **In tests only,** a sandbox may reach every port of the host, where the stand-in provider runs. A product
    sandbox gets one address and one port.
