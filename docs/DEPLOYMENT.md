# Deployment runbook: one private Linux server

## 1. Status and scope

**Verdict: NO-GO.** Nothing is deployed. Section 14 lists each gate and what is missing.

The packaging in `deploy/` was built and run on 22 December 2026 on the development machine (Windows 11, Docker Desktop), as a separate Compose project with synthetic secrets, and removed again. It has not been run on a real Linux server. The development form of the stack was tried on an `ubuntu-24.04` runner, which is where blocker (c) comes from.

| Checked locally | Not checked |
|---|---|
| Both images build; they run as non-root users; no `.env`, private folder, key file or source map of this project in any layer | Everything on Linux: Docker's own firewall rules, `docker0`, file ownership, a reboot |
| The Compose files resolve; a missing required value stops them; only the proxy's two ports and the package mirror's private one are published | The real sandbox server, sandboxes, turns and previews behind this packaging: a stand-in answered its health check |
| HTTPS with Caddy's own test authority, the redirect from HTTP, security headers, `Secure` cookies, sign-in, `/api/health` (`200`, and `503` with a dependency down) | A certificate from a public authority, public DNS, any request from the internet |
| Events arrived one by one and a WebSocket was carried under a preview name, with a stand-in behind the proxy | A real turn's stream and a real preview through the proxy, and the preview frame under the page's policy |
| The administrator's screens in Chromium under a hosted name and the Content-Security-Policy. Each page load reports one blocked `eval` from the main script; the screens worked regardless | A conversation with code blocks, attachments or a preview under that policy |
| `deploy/backup.sh` and `deploy/restore.sh`: into a throwaway database, and in place, with a row and an object compared | The scripts on Linux, a restore on a second machine, a large database |

- Commands marked **example, untested** are drafts to check on a throwaway machine first.
- "Private deployment" means: one server, reachable by the owner and a few named reviewers, every page behind the application's sign-in, no registration, and ideally a source-address restriction in front. It is not a public service and was not designed, load-tested or security-scanned as one.
- Everything runs in Compose: `docker-compose.yml` (the same file as in development) with `deploy/compose.yml` on top. The API's code only listens on and connects to `127.0.0.1`, so the API, the proxy, PostgreSQL, Redis, the object store and the sandbox server share one network namespace, held by a small container named `net`. The server publishes ports 80 and 443 for it and nothing else; the databases have no published port. They are not cut off, though: the server itself and the package mirror's container can open connections to them at that container's bridge address (seen locally from a container on the same network), and so can whoever breaks into one of these containers. Their passwords and keys are what stands in between. A separate network for the mirror, the one service here that sandboxes talk to, is open work.
- Nothing here accepts a risk on the owner's behalf. Items marked **owner decision** need an explicit answer before step 7.

## 2. Release blockers (close, or accept explicitly, before any hosted deployment)

| # | Blocker | What closes it |
|---|---|---|
| a | **Development credentials were exposed to development tooling.** The PostgreSQL, Redis, object store and package mirror secrets, the OpenSandbox API key, the credential master key, the administrator's password and the provider test key on the development machine were readable by the tools used during the project (CURRENT_STATE.md, risk 17). | Generate every value on the server (section 6). Never copy `.env`, a database dump or a volume from the development machine. Revoke the provider test key at the provider. |
| b | **Sandbox ports are published on the Docker host, and the sandbox server holds the Docker socket.** The pinned OpenSandbox 1.3.1 Docker runtime publishes each sandbox's command service (execd, container port 44772), its preview port (8080) and the egress sidecar's port (18080; see gap 2) on host ports in the range 40000–40999 (`docker-compose.yml`). Both that matter ask who is calling: execd wants the sandbox's access token, and a guard in the sidecar joins a connection to the preview port only for a caller that signs its challenge with the sandbox's preview key, which only the API can derive. The server container mounts `/var/run/docker.sock`, which is root on the host. | Publish on the `docker0` address only (`OPENSANDBOX_PUBLISH_HOST`, blocker c), default-deny inbound firewall, a `DOCKER-USER` rule (Docker's own iptables rules bypass ufw), and an outside port scan (section 5). **This is a mitigation on a single-tenant host, not isolation**: any process on the server can still open connections to those ports, though it gets no page and no command service without the keys. The server's container has no capabilities, no privilege gain, 1 GB and 512 processes, which does not limit what the Docker socket allows: whoever controls that container controls the host. Owner decision whether that is acceptable. |
| c | **On Linux, sandbox ports and the mirror must be published on the `docker0` address.** With `127.0.0.1`, no sandbox starts on native Docker (seen on an `ubuntu-24.04` runner): the sandbox server is a container, reaches sandbox ports through the host's gateway address, and nothing listens there. The package mirror has the same problem. `pnpm setup:env` detects a native Linux host and writes the `docker0` address (usually `172.17.0.1`) for both. Never use `0.0.0.0` or a public address. | A rehearsal of this packaging on a disposable Linux VM. |
| d | **No security scan has been run** against the application, and the image scans list unresolved matches: 5 Critical in the egress sidecar, which handles the provider key (CURRENT_STATE.md, "Security findings and their disposition"). | Owner decision: keep the pinned sidecar, or adopt the Debian 13 candidate (`pnpm egress:build:trixie`, then `OPENSANDBOX_EGRESS_IMAGE=incorta-egress:trixie`), which has never carried a real provider request. Build the sidecar from the released commit (`pnpm egress:build`), never reuse an older image: OpenSandbox lets a sandbox reach the machine's DNS server on every port, and only the current `egress/incorta_ports.py` also closes ports 80 and 443 of it. |
| e | **Code in a sandbox can spend the provider key during a turn** (risk 1), usage is self-reported (risk 5), and the application's limits are bookkeeping. | A blocking limit at the provider on a dedicated workspace or project (section 6). Owner decision on the amount. |
| f | **Live use of the providers is limited to what docs/LIVE_VALIDATION.md records**: OpenAI through OpenCode and Codex, and Anthropic through Claude Code, on 21 and 22 December 2026, on the development machine. No paid request was made through this packaging. | Owner decision: enable only what was run live, and approve one paid turn after deployment (section 12). |
| g | **A real preview through the production proxy is untested** (only a stand-in page was): the frame has no same-origin rights, a real dev server's hot reload went through the gateway on the development machine only, and access ends up to about 3 s after sign-out, not at once (Batch B findings 2 and 3). | Smoke tests in section 12; owner decision on same-origin rights. |
| h | **Object store image** is `cgr.dev/chainguard/minio:latest` pinned by digest, with no version tag to read; MinIO is AGPLv3 (finding 5). The licence question about the UI UX Pro Max skill is resolved: version 3, from an upstream commit whose licence statements are all MIT, is in use; version 2 is stored and not in use. | Owner decisions. Do not import development data, so the skill is absent unless imported again. |
| i | **Other open risks in CURRENT_STATE.md not repeated here**: the stored credential's self-expiry and its limits (2), partial or masked echoes of a key are not blanked (3), one agent's own retries cannot be switched off (4), install scripts of npm packages run in the sandbox (7), emergency-stop accounting (12), retention of removed attachments and playground sandboxes (13), the sidecar's packages pinned to a date (14), image-layer scanner matches classified by location (15), warm-pool leftovers (18), two shortened upstream waits (19). | Owner decision on each; none is closed by this runbook. |
| j | **One API process only**; rate limits and the list of running turns are in its memory and start again on restart (risk 10). The skill import route buffers up to 8 MiB before the sign-in is checked (finding 6). | Run exactly one API process. Owner decision on the rest. |

## 3. Server prerequisites

- **A dedicated VM used for nothing else.** Blocker (b) makes every other workload and every other shell user on the machine part of the trust boundary. x86-64: the Debian 13 sidecar candidate has hashes for x86-64 only, and nothing was tried on arm64.
- **Docker Engine with the Compose v2 plugin.** No Docker version is pinned in the repository; CI uses whatever `ubuntu-24.04` runners carry, and only for PostgreSQL and Redis.
- **Node.js 24** (`.nvmrc` says `24`; `engines.node` is `>=24 <25`) and **pnpm 10.34.10** (`packageManager`).
- **git**. The reverse proxy (Caddy, pinned by digest) is part of `deploy/`. Node.js and pnpm are needed on the server only for `pnpm setup:env` and for building the sandbox image; the application itself runs from its images.
- **Sizing: not measured on Linux.** What the repository does state:
  - each sandbox is limited to 1 CPU and 2 GiB of memory (`apps/api/src/config/app-config.ts`, fixed in code) and 512 processes (`pids_limit` in `docker-compose.yml`);
  - an idle warm sandbox measured about 73 MB with its sidecar on the development machine; `WARM_SANDBOXES=2` keeps two per provider that has a key (CURRENT_STATE.md, Milestone 06);
  - memory limits of the containers: API 1.5 GB; PostgreSQL and the sandbox server 1 GB each; Redis, the object store and the package mirror 512 MB each; proxy 256 MB. Each also has a process limit;
  - the sandbox image is 2.19 GB; a workspace snapshot is at most `WORKSPACE_SNAPSHOT_MAX_MB` (256) and two versions are kept per chat;
  - a chat's sandbox lives until it has been idle for `IDLE_SANDBOX_SECONDS` (900), so live sandboxes can outnumber `MAX_ACTIVE_TURNS`. No setting caps the number of live sandboxes.
  - A starting point derived from those numbers, not from a measurement: memory for (expected live sandboxes x 2 GiB) plus about 2 GiB for everything else, and 40 GB of disk.

## 4. DNS and HTTPS (the owner does this; described, not performed)

**Names.** Two registrable domains are needed:

- `app.example.org`: the application. One A/AAAA record.
- `preview-example.net`: previews only. A wildcard record `*.preview-example.net` to the same server. It must **not** be a subdomain of the application's domain or share its registrable domain: a preview is a page an agent wrote, and on the same site it could set cookies for the application and would not be treated as cross-site. The API refuses to start when the two share their last two labels (`previewDomainProblem` in `apps/api/src/preview/preview-host.ts`). Each preview is served at `https://<40 hex characters>.preview-example.net/`.

**Certificates.** One for `app.example.org`, which Caddy obtains by itself, and a wildcard for `*.preview-example.net`, which needs the DNS-01 challenge. The pinned Caddy image has no DNS module, so the wildcard is obtained with a separate ACME client and an API token of the DNS provider, and handed over as files. After each renewal restart the proxy container. The token is a secret of its own (section 6) and never enters a container of this project. Do not use one certificate per preview: certificates are published in public logs, and a preview's host name is the credential that opens it.

**Settings that carry the public origins** (all read by `app-config.ts`):

| Setting | Value | Effect |
|---|---|---|
| `WEB_ORIGIN` | set by `deploy/compose.yml` to `https://<APP_HOST>` | The only origin the API accepts; the session cookie becomes `Secure`; preview addresses are issued as `https://…` without a port, so the proxy must serve them on 443. |
| `PREVIEW_BASE_DOMAIN` | `preview-example.net` | Host names the gateway answers for |
| `APP_HOST` | `app.example.org` | The proxy's name for the application. Add this line and the next three to `.env` by hand |
| `APP_TLS` | an e-mail address | Caddy obtains the certificate for `APP_HOST` from a public authority, which needs ports 80 and 443 reachable |
| `PREVIEW_TLS` | `/certs/<chain>.pem /certs/<key>.pem` | The wildcard certificate for previews |
| `TLS_CERT_DIR` | a directory on the server that holds only those two files | Mounted read-only at `/certs`; the files must be readable by user id 10001 |
| `TRUSTED_PROXY_HOPS` | set by `deploy/compose.yml` to `1` | The proxy's `X-Forwarded-For` entry is believed for sign-in limits. A larger number lets clients forge addresses |
| `PREVIEW_BASE_DOMAIN_SHARES_PUBLIC_SUFFIX` | leave `false` | Only for two names under a suffix such as `co.uk` |

**Reverse proxy.** `deploy/Caddyfile`. It terminates TLS for both names, serves the built web app with its security headers, forwards `/api` to the API without buffering, and everything under the preview domain to the gateway with the `Host` header unchanged. It adds no content or framing header to previews: the gateway decides who may frame them. It writes no access log, and its error records leave the request out, because the host name of a preview must not be stored. The gateway strips forwarding headers, cookies and authorization before a request reaches a sandbox.

## 5. Firewall

1. Provider firewall (security group) and host firewall both: default deny inbound; allow 443, allow 80 for the redirect and certificate renewal, allow 22 from the owner's address only.
2. Docker publishes ports with its own iptables rules, ahead of ufw's. A port published on `0.0.0.0` is open whatever ufw says. Filter in the `DOCKER-USER` chain, which Docker leaves alone. The proxy's own ports pass through this chain too, so they are let through by the port the visitor asked for. **Example, untested** (`eth0` is the public interface; rules must be made persistent with the distribution's tool, and repeated with `ip6tables` if the server has a public IPv6 address):

```bash
iptables -I DOCKER-USER -i eth0 -j DROP
iptables -I DOCKER-USER -i eth0 -p tcp -m conntrack --ctorigdstport 80 -j RETURN
iptables -I DOCKER-USER -i eth0 -p tcp -m conntrack --ctorigdstport 443 -j RETURN
iptables -I DOCKER-USER -i eth0 -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
```

   Containers must reach the `docker0` address, and only containers: this project's network (`INCORTA_SUBNET`) the sandbox ports, and sandboxes on `docker0` the mirror. With a default-deny host firewall that takes two rules, **example, untested**:

```bash
ufw allow proto tcp from 10.88.42.0/24 to 172.17.0.1 port 40000:40999
ufw allow in on docker0 proto tcp to 172.17.0.1 port 4873
```

3. Check what is published before trusting any rule (**example, untested**); only the `net` container may show `0.0.0.0` or `::`, on ports 80 and 443; every other line must show the `docker0` address of blocker (c) or no published port:

```bash
docker ps --format '{{.Names}}\t{{.Ports}}'
ss -ltnp
```

4. Verify **from another machine on the internet** (**example, untested**), with at least one sandbox running:

```bash
nmap -Pn -p 22,80,443,3001,3002,4873,5432,6379,8080,8090,9000,18080,44772,55432,56379,59000,40000-40999 <server address>
```

Expected: 80 and 443 open, 22 open only from the allowed address, everything else closed or filtered. Repeat after every Docker or firewall change and after a reboot.

## 6. Secrets

- **Generated on the server** by `pnpm setup:env` (`scripts/setup-env.mjs`). It copies `.env.example` to `.env`, replaces each `GENERATE_ME` with fresh random bytes (24 bytes as hex; `CREDENTIAL_MASTER_KEY` as Base64 of 32 bytes), detects the address containers use for the host and writes it into `PACKAGE_REGISTRY_URL`, keeps every value that is already set and every extra line, and prints only the names it generated. It generates: `POSTGRES_PASSWORD`, `REDIS_PASSWORD`, `OPENSANDBOX_API_KEY`, `OBJECT_STORE_SECRET_KEY`, `PACKAGE_REGISTRY_SECRET`, `CREDENTIAL_MASTER_KEY`.
- **Permissions.** The script asks for mode 600 only when it creates the file. Set it explicitly: `chmod 600 .env` (standard command), owned by the account that runs the API. `.env` is ignored by Git and by every Docker build (`.gitignore`, `.dockerignore`); keep it out of images, backups of the repository and chat.
- **Provider keys go in the Providers screen, not in `.env`.** Leave `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` empty. A key entered under Providers & API Keys is stored with AES-256-GCM under `CREDENTIAL_MASTER_KEY`, which is never in the database; only a fingerprint is shown afterwards. Revoking a stored key makes the provider run on the environment key if one is set, which is one more reason to leave those two lines empty.
- **The only hard cap is at the provider.** Create a dedicated Anthropic workspace with a monthly spend limit, and a dedicated OpenAI project with a budget and "Enforce a hard limit", prepaid with automatic top-up off, and create the key inside it (docs/LIVE_VALIDATION.md). `ANTHROPIC_SPEND_LIMIT_USD`, `OPENAI_SPEND_LIMIT_USD` and `TURN_RESERVATION_USD` are reservations and estimates inside this application: they stop new turns from starting and cap nothing at the provider. Both stay at `0` until the owner sets them. Inside them, an administrator can limit each account (Users, or `PUT /api/admin/users/:userId/spend-limit`; audited as `user_spend_limit_changed`): the account's next turn is then refused with `account_spend_limit_reached`, and with `account_limit_unreadable` when the stored value cannot be read.
- Also secret: the administrator's password, the DNS API token of section 4, and the backups of section 9.

## 7. First start

All from the repository root on the server, as an unprivileged account in the `docker` group (which is root-equivalent; another reason for a dedicated VM). `dc` below, and in sections 9 to 11 wherever they say `docker compose`, stands for both files together:

```bash
dc() { docker compose --env-file .env -f docker-compose.yml -f deploy/compose.yml "$@"; }
```

Do not run `pnpm infra:up`, `pnpm dev` or a plain `docker compose up` on the server: they start the development form of the stack. Only step 5 was run locally, with a stand-in for the sandbox server.

1. Clone and pin (**untested here**): a full commit SHA the owner has checked.
   ```bash
   git clone <repository URL> /srv/incorta && cd /srv/incorta && git checkout <full SHA>
   ```
2. `pnpm install --frozen-lockfile`, then `pnpm setup:env` and `chmod 600 .env`.
3. Edit `.env`: the settings of section 4 (`.env.example` has a `localhost` value for `PREVIEW_BASE_DOMAIN`, so a forgotten one is not reported) and the limits of section 8. Check that `OPENSANDBOX_ENDPOINT_HOST` and `OPENSANDBOX_PUBLISH_HOST` hold the `docker0` address and that `PACKAGE_REGISTRY_URL` names the same address. The other port settings in `.env` do not apply to the API here.
4. `pnpm sandbox:build` and `pnpm egress:build`.
5. `dc build`, then `dc up -d --wait`. This starts everything, the API included. **Migrations have no command of their own**: the API applies every pending file of `apps/api/migrations` when it starts, under an advisory lock, each in its own transaction.
6. Section 5, step 3, now.
7. Create the first administrator, in an interactive terminal (the password is typed at a hidden prompt, twice, at least 12 characters): `dc exec api node scripts/create-admin.ts <admin e-mail>`. Locally the script was run in the image up to its refusal of piped input; typing a password into it there was not tried.
8. Health: `dc ps` must show `api` as healthy. Its check asks `/api/health`, which covers PostgreSQL, Redis and the sandbox server, and not the object store or the mirror.
9. **After a reboot** run `dc up -d --wait`: a container cannot start before `net` runs, and whether Docker starts them in that order was not tested. A systemd unit, **example, untested**:
   ```ini
   [Unit]
   Requires=docker.service
   After=docker.service network-online.target
   [Service]
   Type=oneshot
   RemainAfterExit=yes
   WorkingDirectory=/srv/incorta
   ExecStart=/usr/bin/docker compose --env-file .env -f docker-compose.yml -f deploy/compose.yml up -d --wait
   [Install]
   WantedBy=multi-user.target
   ```
10. **If `net` alone is restarted**, the other containers lose the network but still look healthy, and `dc up -d --wait` reports success while the site is down. `dc up -d --wait --force-recreate` repairs it. Both were seen locally. When Compose itself replaces `net`, it recreates the others too.

## 8. Resource limits

| Setting | Default | Note |
|---|---|---|
| Sandbox CPU / memory | 1 CPU / 2 GiB | Fixed in `app-config.ts`; no environment setting |
| Sandbox processes | 512 | `pids_limit` in `docker-compose.yml`; capabilities dropped, `no_new_privileges` |
| Sandbox lifetime | 60 minutes | Fixed in `app-config.ts` |
| `MAX_ACTIVE_TURNS` | 2 | Turns running at once on the whole server |
| `MAX_ACTIVE_TURNS_PER_USER` | 2 | **Set it below `MAX_ACTIVE_TURNS` on a server with several users**, or one account can hold every place |
| `MAX_TURN_SECONDS` | 600 | Working time per turn; waiting for the user's answer (`QUESTION_WAIT_SECONDS`, 900) is not counted |
| `IDLE_SANDBOX_SECONDS` | 900 | Idle sandbox is saved, verified, then stopped; `0` leaves sandboxes to their expiry |
| `WARM_SANDBOXES` | 2 | Per provider with a key, 0 to 4; `0` switches the pool off, which saves memory and costs about 6 s on a first turn |
| `WORKSPACE_SNAPSHOT_MAX_MB` | 256 | A larger workspace cannot be saved or moved |
| `ANTHROPIC_SPEND_LIMIT_USD`, `OPENAI_SPEND_LIMIT_USD` | 0 | `0`: no turn may run with that provider. An administrator can lower, never raise, in Limits & Security |
| `TURN_RESERVATION_USD` | 0.5 | Held per attempt, charged in full when usage is unknown |
| `MAX_CHATS_PER_USER`, `MAX_ATTACHMENT_STORAGE_MB_PER_USER`, `MAX_STREAM_READERS_PER_USER` | 500, 200, 8 | Per account |
| `RATE_LIMIT_CHATS_PER_MINUTE`, `RATE_LIMIT_TURNS_PER_MINUTE`, `RATE_LIMIT_SIGN_INS_PER_QUARTER_HOUR`, `RATE_LIMIT_ADMIN_REQUESTS_PER_MINUTE` | 60, 20, 5, 240 | Counted in the one API process; reset by a restart |

## 9. Backups and restore

**What to back up**

1. **PostgreSQL and the object store together**: users and password hashes, chats, messages, attachments, the audit log, settings, skills, the encrypted provider credentials, and the saved workspaces of stopped chats.
   ```bash
   bash deploy/backup.sh incorta-prod /srv/backups
   ```
   It stops the API and the object store for the time it takes, because database rows name objects by key and hash, and starts them again also when it fails. Running turns end: pause them first (Limits & Security). It writes a directory with `database.dump`, `objects.tar` and `SHA256SUMS`, meant to be readable by its owner only, and uses no password.
2. **`CREDENTIAL_MASTER_KEY`**, separately and offline (a password manager or paper). It is deliberately not in the backup and the script says so. The stored provider credentials in a dump are useless without it: a dump and the key in one place are the provider keys. If the key is lost, those credentials cannot be recovered.
3. **`.env`** itself, encrypted, apart from the dumps.

The backup is not encrypted. Encrypt it before it leaves the server.

**What is not backed up**: running sandboxes and any workspace not yet saved (a chat's files exist only in its sandbox until the idle stop or an administrator's snapshot); Redis, which runs without persistence and without a volume (turn event streams and circuit-breaker state are lost on its restart, by design); the sandbox server's own state volume; the in-memory rate limits.

**Drill, on the same server.** `bash deploy/restore.sh incorta-prod <backup directory> restore_drill` checks the checksums and loads the dump into a new database of that name; nothing in use is touched. Drop it afterwards: `dc exec postgres dropdb -U incorta restore_drill`.

**Real restore.** `dc stop api`, then `bash deploy/restore.sh incorta-prod <backup directory> incorta`. It refuses while the API runs. The dump is loaded completely before anything changes; the current database is then renamed to `incorta_before_<time>`, not deleted, and the objects are written over those in the volume. Start the API with `dc up -d --wait`.

**Restore on a second machine** (do it once before relying on a backup; untested):

1. Section 7 up to step 5, but put the backed-up `CREDENTIAL_MASTER_KEY` into `.env` before the first start.
2. The real restore above.
3. Sign in with an existing account; the Providers screen must show each stored key with its fingerprint and no "undecryptable" problem. Restoring a stopped chat's files happens only when its next message is sent, which is a paid step: do it with the owner's approval, and check the Files pane afterwards.
4. Record how long it took and what failed.

**Retention**: owner decision. A reasonable default for a review period: daily dumps kept 14 days, encrypted, off the server; delete all of them when the deployment is taken down, since they hold users' conversations.

**One database per bucket, and restore both together.** About a minute after it starts, and then hourly, the API deletes objects in the bucket that are older than an hour and that its database has no row for. A second database pointed at the same bucket, or a database restored from an older dump while the bucket is newer, would therefore lose the snapshots the other one knows. Restore the dump and the bucket copy from the same moment, and give a test or staging database its own `OBJECT_STORE_BUCKET`.

## 10. Secret rotation

In the packaged form, `docker compose` below means `dc` (section 7), "start the API" means `dc up -d --wait` (the API's container must be recreated to see a new value; `docker start` keeps the old one), and step 3 of (a) is `dc run --rm api node scripts/rekey-credentials.ts` with both keys in `.env`. That form was not rehearsed.

Before any rotation: pause turns (Limits & Security, or the emergency stop), take the dump of section 9, and never run `docker compose down -v` or `docker volume rm`: both delete data. To make a new value without it appearing on screen, set the line in `.env` to `NAME=GENERATE_ME` and run `pnpm setup:env`; only that value is replaced.

Procedures (b) to (e) were rehearsed on 22 December 2026 on a throwaway copy of the stack with synthetic data (Docker Desktop on Windows): after each one the stored row and object were read back with the new secrets, and at the end every old secret was refused. (a) is covered by `providers.backend.test.ts`.

**(a) Credential master key.** Downtime: the API, for a few minutes.

1. Dump the database. Stop the API.
2. In `.env`, copy the current value to a new line `CREDENTIAL_MASTER_KEY_PREVIOUS=<old>`, set `CREDENTIAL_MASTER_KEY=GENERATE_ME`, run `pnpm setup:env`.
3. `pnpm --filter @incorta/api credentials:rekey`. Every stored credential is re-encrypted in one transaction, or none is; a credential neither key reads stops the run with nothing changed. It prints counts only. Running it twice is harmless.
4. Remove the `CREDENTIAL_MASTER_KEY_PREVIOUS` line, start the API, check the Providers screen, back up the new key offline.

If the master key is lost, the stored provider credentials are unrecoverable by design: revoke them in the Providers screen and enter the keys again. A provider with an unreadable stored credential gets **no key**: the environment key is not used in its place (`apps/api/src/providers/provider-registry.ts`).

**(b) PostgreSQL password.** Downtime: the API restart. The data volume is kept; `POSTGRES_PASSWORD` in Compose only applies when the volume is first initialised, so recreating the container changes nothing.

1. Stop the API. Set `POSTGRES_PASSWORD=GENERATE_ME` and run `pnpm setup:env`, so that the new value exists without having been typed on a command line. The database still has the old password at this point.
2. `docker compose up -d --wait postgres` gives the container the new value; then change the role to it. The value is read inside the container, so it is neither typed nor shown:

   ```bash
   echo "alter role incorta password :'pw'" | docker compose exec -T postgres sh -c 'psql -q -U incorta -d incorta -v pw="$POSTGRES_PASSWORD"'
   ```
3. Start the API; check `/api/health`. If step 2 fails, put the old value back in `.env` from the backup of that file.

**(c) Redis password.** Downtime: the API, and every running turn ends (its stream is lost); breaker state resets.

1. Stop the API. Set `REDIS_PASSWORD=GENERATE_ME`, run `pnpm setup:env`.
2. `docker compose up -d --wait redis` (standard Compose; it recreates the container with the new value). Start the API.

**(d) Object store credentials.** Downtime: the API restart; saving and restoring workspaces fail in between. The access key (MinIO root user) is the fixed name `incorta` in both `docker-compose.yml` and `app-config.ts` and cannot be rotated without a code change; only the secret can. The volume `objectstore-data` is kept.

1. Stop the API. Set `OBJECT_STORE_SECRET_KEY=GENERATE_ME`, run `pnpm setup:env`.
2. `docker compose up -d objectstore`, start the API, then let one chat go idle and continue it. MinIO reads its existing objects under the new secret.

**(e) OpenSandbox API key.** Downtime: the API, and every live sandbox becomes unusable, because each sandbox's access token is derived from this key. Save workspaces first.

1. Emergency stop. In the Overview's sandbox list, snapshot each chat's sandbox (or wait for the idle stop). Stop the API.
2. Set `OPENSANDBOX_API_KEY=GENERATE_ME`, run `pnpm setup:env`, `docker compose up -d --wait --force-recreate opensandbox` (**`--force-recreate` is required**: the key sits in an inline Compose configuration, and after a plain `up` the server went on accepting the old key and refusing the new one), start the API, allow turns again. `/api/health` does not prove the key (its check sends none): look at the warm pool in Limits & Security, which must fill without a reported problem.
3. Old sandbox containers expire with the server's 60-minute limit. What the API does with a chat whose old sandbox refuses the new token was not tested.

The mirror's `PACKAGE_REGISTRY_SECRET` rotates the same way with `docker compose up -d --wait registry`; sandboxes created before it lose package access until replaced.

**(f) Ending sessions.** No downtime. One account: Users screen, "sign out everywhere" (also stops that account's running turns). An administrator: `dc exec api node scripts/create-admin.ts <admin e-mail>` sets a new password and ends that account's sessions. Everyone at once (**example, untested**): press the emergency stop first, because deleting rows does not stop running turns, then

```bash
docker compose exec postgres psql -U incorta -d incorta -c 'delete from auth_sessions; delete from sign_in_devices'
```

Sessions otherwise last 12 hours and are not renewed. Open previews end within about 3 s.

**(g) Provider API keys.** No downtime. Create the new key at the provider in the same limited workspace or project; in Providers & API Keys choose replace and enter it: turns running on the old key are stopped before the new key takes effect; press "Test connection"; then revoke the old key at the provider. Until that last step the old key is still valid.

### Rotating the local infrastructure credentials

Prepared and rehearsed on a copy, not performed: the owner has asked that existing local credentials and data stay as they are until rotation is authorized.

On the development machine the steps are (a) to (e) above in that order, with `pnpm dev` stopped in place of "stop the API" and `pnpm dev` in place of "start the API", followed by `pnpm admin:create <admin e-mail>` for a new administrator password and revoking the Anthropic test key at the provider. The local volumes are kept throughout. The stored browser QA credentials for the development administrator stop working after the password change and must be entered again in that service.

## 11. Update and rollback

1. Pause turns; take the dump and bucket copy of section 9; note the running SHA (`git rev-parse HEAD`).
2. Keep the current images under a name of their own, because a build overwrites `incorta-sandbox:local` and `incorta-egress:local` (**example, untested**): `docker tag incorta-sandbox:local incorta-sandbox:<old SHA>`, and the same for `incorta-egress` and `incorta-registry`.
3. Keep the old application images too: `docker tag incorta-api:candidate incorta-api:<old SHA>`, and the same for `incorta-web`. Then `git fetch` and `git checkout <new full SHA>`; `pnpm install --frozen-lockfile`; compare `.env.example` with `.env` for new settings; `pnpm sandbox:build`, `pnpm egress:build`, `dc build`, `dc up -d --wait`. Migrations run when the API starts.
4. Section 12.

**Migrations are forward-only** (`apps/api/src/database/database.ts`): there are no down scripts. Rollback is therefore: stop the API; check out the old SHA and set `API_IMAGE` and `WEB_IMAGE` in `.env` to the tags kept in step 3; if `schema_migrations` gained a row during the update, restore the pre-update dump (everything written since is lost); point `SANDBOX_IMAGE` and `OPENSANDBOX_EGRESS_IMAGE` in `.env` at the tags kept in step 2, or rebuild with `pnpm sandbox:build` and `pnpm egress:build`; start the API. If no migration ran, the dump is not needed.

## 12. Smoke tests after a deployment

| # | Check | Expected |
|---|---|---|
| 1 | `curl -s https://app.example.org/api/health` | `200`, `"status":"ok"`, three checks `up` |
| 2 | `curl -s -o /dev/null -w '%{http_code}' https://app.example.org/api/chats` without a cookie | `401` |
| 3 | Sign in as the administrator in a browser | Lands in `/admin`; the session cookie is `Secure`, `HttpOnly`, `SameSite=Strict`, path `/api` |
| 4 | Plain HTTP on port 80 | Redirect to HTTPS only |
| 4a | Sign in wrongly from two different networks and compare the sign-in limits | Each network has its own limit. If all visitors share one, Docker is hiding their addresses (it did on Docker Desktop, and may for IPv6 on Linux: then publish no AAAA record) |
| 5 | Open a chat's preview pane and inspect the frame's address | `https://<40 hex>.preview-example.net/`, not the application's domain and never a port in 40000–40999 |
| 6 | `curl -s -o /dev/null -w '%{http_code}' https://0000000000000000000000000000000000000000.preview-example.net/` (a capability nobody was issued) | `404` |
| 7 | Copy a live preview address into a private window of another browser | The page is served. The gateway checks no cookie: the 160-bit name is the credential, for as long as the owner's session and the capability last. Expected behaviour, and a reason never to paste a preview address anywhere (gap 14) |
| 8 | Sign out, wait 5 s, reload the copied preview address | `404`; an open WebSocket is closed. Likewise after 10 minutes with the pane closed |
| 9 | Section 5, step 4, from outside, with a sandbox running | Only 22 (allowed source), 80, 443 |
| 10 | No-cost check, before any provider key or with both spend limits at `0`: as a regular user, send a message | Without a key: refused as `provider_not_configured`, no sandbox is created. With a key and limit `0`: refused; the exact answer and what the turn list then shows were not checked here, so record them |
| 11 | Providers screen: store the key, "Test connection" | A named result; this calls the provider's model list, which is free of charge, and is the first contact with the provider |
| 12 | Model Routing: dry run | Names the agent and model a turn would run on, without running one |
| 13 | **One paid turn, only with the owner's approval** and after the gates in docs/LIVE_VALIDATION.md: "write hello.txt" | Streamed answer, the file in the Files pane, cost in cents; compare with the provider's console afterwards |
| 14 | During a second approved turn, or with none running: Limits & Security, emergency stop | Running turns end as cancelled, new turns are refused until an administrator allows them again, warm sandboxes are removed |
| 15 | Leave the chat idle for `IDLE_SANDBOX_SECONDS` (or use the administrator's snapshot and stop) | Chat header says the sandbox is stopped and files are saved; one row in the sandbox list less |
| 16 | Continue that chat (paid: approval) | Files restored into a new sandbox; the earlier conversation is known to the agent |

## 13. Gaps

What this runbook could not ground in the repository or could not verify:

1. **This packaging was not run on Linux.** That sandbox ports must be on the `docker0` address there is known (blocker c); that the API, the sandbox server and the sandboxes all work with it in this packaging is not.
2. **Host publication of port 18080** is stated in the deployment brief; in the repository 18080 appears only as the egress sidecar's control port inside the sandbox's network namespace (integration tests). Confirm with `docker ps` on the server.
3. **The package mirror** is published on the same `docker0` address. Whether sandboxes reach it there through a host firewall is untested.
4. **Hosts and listening addresses are fixed in the API's code** (`127.0.0.1` for both listeners, PostgreSQL, Redis, the object store and the sandbox server). The shared network namespace works around it. Settings for these addresses would allow ordinary, separate networks.
5. **`WEB_ORIGIN` is not in `.env.example`** (`deploy/compose.yml` sets it), and there is no setting for a public preview port: with HTTPS the gateway always issues addresses on 443.
6. **No setting for sandbox CPU, memory, process or lifetime limits**, and none that caps the number of live sandboxes. Sizing is an estimate.
7. **No migration command and no down migrations.** Backups need a short stop of the API; nothing schedules, encrypts or expires them.
8. **The object store's access key is fixed** (`incorta`); the rotation in section 10 was rehearsed on a throwaway stack only, without live sandboxes.
9. **Sign-in under attack**: an owner is locked out for up to 15 minutes only on a browser the account was never used on, while ten or more addresses attack it. Each known browser has its own strict limit. An administrator can end a lockout by resetting the password in the control center, or on the server with `dc exec api node scripts/create-admin.ts <e-mail>` for an administrator's own account.
10. **No scripted provider on a deployed server.** The no-cost checks are a refused turn, the free connection test and the routing dry run; a full turn cannot be shown without a paid request.
11. **No application-level address restriction**: "private" rests on the sign-in, the absence of registration and whatever source restriction the owner adds at the firewall or proxy.
12. **Health does not cover the object store or the mirror**, and nothing here monitors or alerts. The logs of this project's containers are capped at 5 files of 10 MB each; those of the sandboxes follow the Docker daemon's own setting. Docker and OS patching, and SSH hardening, are outside this document.
13. **A provider key in a sandbox's reach over a real proxy and real TLS on Linux** has not been observed; the HTTPS credential tests ran on the development machine with a stand-in provider.
14. **A preview address is a bearer credential**: the gateway ties it to the owner's session, account and chat on the server, but does not ask the browser for a cookie, so anyone given a live address sees the preview until sign-out or expiry.

## 14. Go / no-go

Every line must be closed, or accepted by the owner in writing, before anything is deployed.

| Gate | State | What closes it |
|---|---|---|
| The web app runs under a hosted name | **Closed** | It used to move itself to `localhost`. Fixed in `apps/web/src/lib/app-host.ts`; the rebuilt image was opened in Chromium under another name and stayed there |
| Server access and address | **Open, owner** | DNS shows the application's name already pointing at an address. Nobody has confirmed that it is the intended server, and the server was never contacted. The owner confirms the address, the access and that nothing else runs there |
| Separate preview domain | **Open, owner** | A second registrable domain with a wildcard record and certificate. A name under the application's own domain does not count: the API refuses to start with it (checked with the packaged image) |
| Rehearsal on Linux | **Open, blocks** | This runbook on a disposable VM: sandbox ports and mirror reachable from containers and from nowhere else, a turn, a preview, a reboot |
| Sandbox server holds the Docker socket | **Open, owner** | Whoever controls that container controls the server. Accept it on a dedicated VM, or do not deploy |
| Isolation of sandboxes | **Open, owner** | The realistic boundary is a VM used for nothing else, because sandboxes share its kernel. gVisor is not an option with this version: OpenSandbox 1.3.1 refuses a network policy together with it, since gVisor lacks the packet-filter rules the sidecar needs. It names Kata instead, which needs hardware virtualization on the server and was not tested here |
| Image findings | **Open, owner** | The sandbox server's image, rebuilt from `server/Dockerfile`, went from 19 Critical and 168 High scanner matches to 3 and 78. `incorta-api`: 2 Critical, 60 High, all in the Debian base and none in a package of the application. `incorta-web`: 1 Critical (zlib), 41 High, almost all with a fix published but not yet in the official Caddy image; it faces the internet, so take the newest digest before a release. These two were scanned with a scanner database of 21 December 2026. Decide on what remains in all images (CURRENT_STATE.md) |
| Infrastructure credentials | **Open** | Those of the development machine were not rotated. The server must generate its own (section 6) and never receive a copy; revoke the provider test key |
| Backups | **Partly closed** | Scripts exercised locally. Open: a restore on a second machine, a schedule, encryption, a place off the server, and where the master key is kept |
| Provider spending | **Open, owner** | A hard limit at the provider (blocker e). Both application limits stay at `0` until then |
| Images match the release | **Open** | The local candidate images were built from a working tree that was still changing. Build all of them again from the released commit, the sidecar included (blocker d) |

**Current verdict: NO-GO.**
