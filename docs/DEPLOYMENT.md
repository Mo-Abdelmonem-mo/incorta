# Deployment runbook: one private Linux server

## 1. Status and scope

This runbook has not been executed. Linux is unverified: the project has only been run on Windows 11 with Docker Desktop.

- Every command below either is a script of this repository (checked against `package.json` and `apps/api/package.json`) or is marked **example, untested**. Treat each untested example as a draft to check on a throwaway machine first.
- "Private deployment" means: one server, reachable by the owner and a few named reviewers, every page behind the application's sign-in, no registration, and ideally a source-address restriction in front. It is not a public service and was not designed, load-tested or security-scanned as one.
- The repository has no deployment tooling: no image or service unit for the API, no production web server. The API runs on the host with Node and the web app is a folder of static files; only the infrastructure runs in Compose. Section 13 lists what is missing.
- Nothing here accepts a risk on the owner's behalf. Items marked **owner decision** need an explicit answer before step 7.

## 2. Release blockers (close, or accept explicitly, before any hosted deployment)

| # | Blocker | What closes it |
|---|---|---|
| a | **Development credentials were exposed to development tooling.** The PostgreSQL, Redis, object store and package mirror secrets, the OpenSandbox API key, the credential master key, the administrator's password and the provider test key on the development machine were readable by the tools used during the project (CURRENT_STATE.md, risk 17). | Generate every value on the server (section 6). Never copy `.env`, a database dump or a volume from the development machine. Revoke the provider test key at the provider. |
| b | **Sandbox ports are published on the Docker host, and the sandbox server holds the Docker socket.** The pinned OpenSandbox 1.3.1 Docker runtime publishes each sandbox's command service (execd, container port 44772), its preview port (8080) and the egress sidecar's port (18080; see gap 2) on host ports in the range 40000–40999 (`docker-compose.yml`). Both that matter ask who is calling: execd wants the sandbox's access token, and a guard in the sidecar joins a connection to the preview port only for a caller that signs its challenge with the sandbox's preview key, which only the API can derive. The server container mounts `/var/run/docker.sock`, which is root on the host. | Publish on a loopback or private address only (`OPENSANDBOX_PUBLISH_HOST`), default-deny inbound firewall, a `DOCKER-USER` rule (Docker's own iptables rules bypass ufw), and an outside port scan (section 5). **This is a mitigation on a single-tenant host, not isolation**: any process on the server can still open connections to those ports, though it gets no page and no command service without the keys. The server's container has no capabilities, no privilege gain, 1 GB and 512 processes, which does not limit what the Docker socket allows: whoever controls that container controls the host. Owner decision whether that is acceptable. |
| c | **Linux has never run this stack.** On native Linux the README asks for `OPENSANDBOX_ENDPOINT_HOST` and `OPENSANDBOX_PUBLISH_HOST` to be the `docker0` gateway address (usually `172.17.0.1`), not `127.0.0.1`; the package mirror is bound to `127.0.0.1` in Compose with no setting to change it, so sandboxes probably cannot install packages (risk 8). | A rehearsal on a disposable Linux VM. Which publish address works, and whether other containers can reach it, is unknown until then. |
| d | **No security scan has been run** against the application, and the image scans list unresolved matches: 5 Critical in the egress sidecar, which handles the provider key (CURRENT_STATE.md, "Security findings and their disposition"). | Owner decision: keep the pinned sidecar, or adopt the Debian 13 candidate (`pnpm egress:build:trixie`, then `OPENSANDBOX_EGRESS_IMAGE=incorta-egress:trixie`), which has never carried a real provider request. |
| e | **Code in a sandbox can spend the provider key during a turn** (risk 1), usage is self-reported (risk 5), and the application's limits are bookkeeping. | A blocking limit at the provider on a dedicated workspace or project (section 6). Owner decision on the amount. |
| f | **OpenAI, and the agent that runs only on it, have never run against the real service**; one Anthropic run was made. | Owner decision: enable only what was run live, or approve a live check. |
| g | **Preview through a real proxy is untested**: the frame has no same-origin rights, a real dev server's hot reload went through the gateway on the development machine only, and access ends up to about 3 s after sign-out, not at once (Batch B findings 2 and 3). | Smoke tests in section 12; owner decision on same-origin rights. |
| h | **Object store image** is `cgr.dev/chainguard/minio:latest` pinned by digest, with no version tag to read; MinIO is AGPLv3 (finding 5). **UI UX Pro Max licence** is not established from the stored copy (finding 7); its npm package names two (MIT in the licence file, CC-BY-NC-4.0 in the README); version 2 with scripts is stored and not in use. | Owner decisions. Do not import development data, so the skill is absent unless imported again. |
| i | **Other open risks in CURRENT_STATE.md not repeated here**: the stored credential's self-expiry and its limits (2), partial or masked echoes of a key are not blanked (3), one agent's own retries cannot be switched off (4), install scripts of npm packages run in the sandbox (7), emergency-stop accounting (12), retention of removed attachments and playground sandboxes (13), the sidecar's packages pinned to a date (14), image-layer scanner matches classified by location (15), warm-pool leftovers (18), two shortened upstream waits (19). | Owner decision on each; none is closed by this runbook. |
| j | **One API process only**; rate limits and the list of running turns are in its memory and start again on restart (risk 10). The skill import route buffers up to 8 MiB before the sign-in is checked (finding 6). | Run exactly one API process. Owner decision on the rest. |

## 3. Server prerequisites

- **A dedicated VM used for nothing else.** Blocker (b) makes every other workload and every other shell user on the machine part of the trust boundary. x86-64: the Debian 13 sidecar candidate has hashes for x86-64 only, and nothing was tried on arm64.
- **Docker Engine with the Compose v2 plugin.** No Docker version is pinned in the repository; CI uses whatever `ubuntu-24.04` runners carry, and only for PostgreSQL and Redis.
- **Node.js 24** (`.nvmrc` says `24`; `engines.node` is `>=24 <25`) and **pnpm 10.34.10** (`packageManager`).
- **git**, and a reverse proxy able to obtain a wildcard certificate (section 4).
- **Sizing: not measured on Linux.** What the repository does state:
  - each sandbox is limited to 1 CPU and 2 GiB of memory (`apps/api/src/config/app-config.ts`, fixed in code) and 512 processes (`pids_limit` in `docker-compose.yml`);
  - an idle warm sandbox measured about 73 MB with its sidecar on the development machine; `WARM_SANDBOXES=2` keeps two per provider that has a key (CURRENT_STATE.md, Milestone 06);
  - the object store and the package mirror are capped at 512 MB each; PostgreSQL, Redis and the sandbox server have no limit set;
  - the sandbox image is 2.19 GB; a workspace snapshot is at most `WORKSPACE_SNAPSHOT_MAX_MB` (256) and two versions are kept per chat;
  - a chat's sandbox lives until it has been idle for `IDLE_SANDBOX_SECONDS` (900), so live sandboxes can outnumber `MAX_ACTIVE_TURNS`. No setting caps the number of live sandboxes.
  - A starting point derived from those numbers, not from a measurement: memory for (expected live sandboxes x 2 GiB) plus about 2 GiB for everything else, and 40 GB of disk.

## 4. DNS and HTTPS (the owner does this; described, not performed)

**Names.** Two registrable domains are needed:

- `app.example.org`: the application. One A/AAAA record.
- `preview-example.net`: previews only. A wildcard record `*.preview-example.net` to the same server. It must **not** be a subdomain of the application's domain or share its registrable domain: a preview is a page an agent wrote, and on the same site it could set cookies for the application and would not be treated as cross-site. The API refuses to start when the two share their last two labels (`previewDomainProblem` in `apps/api/src/preview/preview-host.ts`). Each preview is served at `https://<40 hex characters>.preview-example.net/`.

**Certificates.** One for `app.example.org`, and a wildcard for `*.preview-example.net`, which needs the DNS-01 challenge and therefore an API token of the DNS provider on the server. That token is a secret of its own (section 6).

**Settings that carry the public origins** (all read by `app-config.ts`):

| Setting | Value | Effect |
|---|---|---|
| `WEB_ORIGIN` | `https://app.example.org` (lower case, no trailing slash, HTTPS only) | The only origin the API accepts; the session cookie becomes `Secure`; preview addresses are issued as `https://…` without a port, so the proxy must serve them on 443. Not in `.env.example`: add the line by hand. |
| `PREVIEW_BASE_DOMAIN` | `preview-example.net` | Host names the gateway answers for |
| `PREVIEW_GATEWAY_PORT` | `3002` | The gateway's loopback port, the proxy's upstream |
| `TRUSTED_PROXY_HOPS` | `1` | The proxy's `X-Forwarded-For` entry is believed for sign-in limits. A larger number lets clients forge addresses |
| `PREVIEW_BASE_DOMAIN_SHARES_PUBLIC_SUFFIX` | leave `false` | Only for two names under a suffix such as `co.uk` |

**Reverse proxy.** It terminates TLS for both names, serves the built web app, forwards `/api` to the API and everything under the preview domain to the gateway. It must pass the `Host` header through unchanged (the gateway reads the capability from it) and forward WebSocket upgrades. The API (`127.0.0.1:3001`) and the gateway (`127.0.0.1:3002`) listen on loopback only, fixed in code; PostgreSQL, Redis, the object store, the mirror and the sandbox server are published on `127.0.0.1` by `docker-compose.yml`. Nothing but the proxy listens on a public address.

Caddy configuration, **example, untested** (wildcard certificates need a Caddy build with the DNS provider's module; `<dns-module>` and the token variable are placeholders):

```
app.example.org {
    handle /api/* {
        reverse_proxy 127.0.0.1:3001 {
            flush_interval -1
        }
    }
    handle {
        root * /srv/incorta/apps/web/dist
        try_files {path} /index.html
        file_server
    }
}

*.preview-example.net {
    tls {
        dns <dns-module> {env.DNS_API_TOKEN}
    }
    reverse_proxy 127.0.0.1:3002
}
```

`flush_interval -1` is there because turn streams are long-lived responses; whether it is needed was not tried. Caddy keeps `Host` and forwards upgrades by default; another proxy needs both configured. The gateway strips forwarding headers, cookies and authorization before a request reaches a sandbox.

## 5. Firewall

1. Provider firewall (security group) and host firewall both: default deny inbound; allow 443, allow 80 for the redirect and certificate renewal, allow 22 from the owner's address only.
2. Docker publishes ports with its own iptables rules, ahead of ufw's. A port published on `0.0.0.0` is open whatever ufw says. Filter in the `DOCKER-USER` chain, which Docker leaves alone. **Example, untested** (`eth0` is the public interface; rules must be made persistent with the distribution's tool):

```bash
iptables -I DOCKER-USER -i eth0 -j DROP
iptables -I DOCKER-USER -i eth0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
```

3. Check what is published before trusting any rule (**example, untested**); every line must show `127.0.0.1` or the private address chosen in blocker (c), never `0.0.0.0` or `::`:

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

All from the repository root on the server, as an unprivileged account in the `docker` group (which is root-equivalent; another reason for a dedicated VM).

1. Clone and pin (**standard git, untested here**). The repository has no tags: use a full commit SHA the owner has checked, and confirm that it contains `apps/api/scripts/rekey-credentials.ts` (section 10 depends on it).
   ```bash
   git clone <repository URL> /srv/incorta && cd /srv/incorta && git checkout <full SHA>
   ```
2. `pnpm install --frozen-lockfile` (as CI does). Do not use a production-only install: the host scripts run through `tsx`, a development dependency.
3. `pnpm setup:env`, then `chmod 600 .env`, then edit `.env`: add `WEB_ORIGIN`, set `PREVIEW_BASE_DOMAIN`, `TRUSTED_PROXY_HOPS=1`, the two OpenSandbox host settings chosen in blocker (c), and the limits of section 8.
4. `pnpm infra:up`. It runs `setup:env` again (keeps values), builds the sandbox image (`pnpm sandbox:build`) and the egress image (`pnpm egress:build`), builds the mirror image and starts PostgreSQL, Redis, the mirror, the object store and the sandbox server with `docker compose up -d --wait`. The image builds took about five and a half minutes on the development machine.
5. Run section 5, step 3, now, before anything else is started.
6. `pnpm build`. This compiles the API to `apps/api/dist` and the web app to `apps/web/dist` (static files).
7. Start the API: `pnpm --filter @incorta/api start` (`node dist/main.js`). **Migrations have no command of their own**: the API applies every pending file of `apps/api/migrations` when it starts, under an advisory lock, each in its own transaction. `pnpm admin:create` and `credentials:rekey` do the same. The repository has no service unit; keeping the process running across reboots (systemd or similar) is for the owner to add and is untested.
8. Create the first administrator, in an interactive terminal (the password is typed at a hidden prompt, twice, at least 12 characters; it refuses piped input): `pnpm admin:create <admin e-mail>`.
9. Health, on the server: `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3001/api/health` (standard curl) answers `200` with `{"status":"ok","checks":{"postgres":"up","redis":"up","opensandbox":"up"}}`, and `503` with `"degraded"` when one is down. It does not check the object store or the mirror.
10. Start the proxy. **The web app in production is a gap**: the repository documents only the Vite development server (`pnpm dev`), which must not be exposed. The production form is the static output in `apps/web/dist`, served by the proxy with `/api` forwarded on the same origin (the app calls `/api/...` relatively), as in the Caddy example. That arrangement has not been run.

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

1. **PostgreSQL**: users and password hashes, chats, messages, turns, attachments, the audit log, settings, skills, snapshot records and the encrypted provider credentials. **Example, untested** (`-T` because output is redirected; inside the container the local socket needs no password in the official image):
   ```bash
   docker compose exec -T postgres pg_dump -U incorta -Fc incorta > incorta-$(date +%F).dump
   ```
2. **`CREDENTIAL_MASTER_KEY`**, separately and offline (a password manager or paper, not next to the dumps). The stored provider credentials in a dump are useless without it, which is the point: a dump and the key in one place are the provider keys.
3. **The object store bucket** `incorta-workspaces` (`OBJECT_STORE_BUCKET`), which holds the workspace snapshots of stopped chats, in the volume `incorta_objectstore-data`. Copy it with any S3 client against `http://127.0.0.1:59000` (access key `incorta`, secret `OBJECT_STORE_SECRET_KEY`), or archive the volume while the object store container is stopped. No command for this exists in the repository. Take it together with the database dump, with turns paused (Limits & Security), because `workspace_snapshots` rows name objects by key and hash.
4. **`.env`** itself, encrypted, apart from the dumps.

**What is not backed up**: running sandboxes and any workspace not yet saved (a chat's files exist only in its sandbox until the idle stop or an administrator's snapshot); Redis, which runs without persistence and without a volume (turn event streams and circuit-breaker state are lost on its restart, by design); the sandbox server's own state volume; the in-memory rate limits.

**Restore drill** (do it once on a second throwaway VM before relying on a backup; all untested):

1. Sections 3 to 7 up to step 6, but put the backed-up `CREDENTIAL_MASTER_KEY` into `.env` before the first start.
2. With the API stopped, restore the dump into the empty database (`pg_restore --clean --if-exists -U incorta -d incorta`, piped into `docker compose exec -T postgres`), and copy the bucket back.
3. Start the API; sign in with an existing account; the Providers screen must show each stored key with its fingerprint and no "undecryptable" problem. Restoring a stopped chat's files happens only when its next message is sent, which is a paid step: do it with the owner's approval, and check the Files pane afterwards.
4. Record how long it took and what failed.

**Retention**: owner decision. A reasonable default for a review period: daily dumps kept 14 days, encrypted, off the server; delete all of them when the deployment is taken down, since they hold users' conversations.

**One database per bucket, and restore both together.** About a minute after it starts, and then hourly, the API deletes objects in the bucket that are older than an hour and that its database has no row for. A second database pointed at the same bucket, or a database restored from an older dump while the bucket is newer, would therefore lose the snapshots the other one knows. Restore the dump and the bucket copy from the same moment, and give a test or staging database its own `OBJECT_STORE_BUCKET`.

## 10. Secret rotation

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

**(f) Ending sessions.** No downtime. One account: Users screen, "sign out everywhere" (also stops that account's running turns). An administrator: `pnpm admin:create <admin e-mail>` sets a new password and ends that account's sessions. Everyone at once (**example, untested**): press the emergency stop first, because deleting rows does not stop running turns, then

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
3. Stop the API. `git fetch` and `git checkout <new full SHA>`; `pnpm install --frozen-lockfile`; `docker compose build registry` (**example, untested**: `infra:up` rebuilds the sandbox and egress images but Compose does not rebuild a mirror image that already exists); `pnpm infra:up`; `pnpm build`; compare `.env.example` with `.env` for new settings; start the API. Migrations run at that start.
4. Section 12.

**Migrations are forward-only** (`apps/api/src/database/database.ts`): there are no down scripts. Rollback is therefore: stop the API; check out the old SHA, install, build; if `schema_migrations` gained a row during the update, restore the pre-update dump (everything written since is lost); point `SANDBOX_IMAGE` and `OPENSANDBOX_EGRESS_IMAGE` in `.env` at the tags kept in step 2, or rebuild with `pnpm infra:up`; start the API. If no migration ran, the dump is not needed.

## 12. Smoke tests after a deployment

| # | Check | Expected |
|---|---|---|
| 1 | `curl -s https://app.example.org/api/health` | `200`, `"status":"ok"`, three checks `up` |
| 2 | `curl -s -o /dev/null -w '%{http_code}' https://app.example.org/api/chats` without a cookie | `401` |
| 3 | Sign in as the administrator in a browser | Lands in `/admin`; the session cookie is `Secure`, `HttpOnly`, `SameSite=Strict`, path `/api` |
| 4 | Plain HTTP on port 80 | Redirect to HTTPS only |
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

1. **Nothing was run on Linux.** Which value of `OPENSANDBOX_PUBLISH_HOST` / `OPENSANDBOX_ENDPOINT_HOST` works there (the README says the `docker0` gateway, the compose default is `127.0.0.1`), and whether a private publish address is reachable from other containers, is unknown.
2. **Host publication of port 18080** is stated in the deployment brief; in the repository 18080 appears only as the egress sidecar's control port inside the sandbox's network namespace (integration tests). Confirm with `docker ps` on the server.
3. **The package mirror's bind address** is fixed to `127.0.0.1` in `docker-compose.yml`; there is no setting to move it to the address Linux sandboxes would need.
4. **No production packaging**: no Dockerfile, service unit or process supervisor for the API; no production web server; `apps/web/dist` behind a proxy has never been served. The Caddy file, the firewall rules, `pg_dump`/`pg_restore`, the session deletion and every `docker tag` line are untested examples.
5. **`WEB_ORIGIN` is not in `.env.example`**, and there is no setting for a public preview port: with HTTPS the gateway always issues addresses on 443.
6. **No setting for sandbox CPU, memory, process or lifetime limits**, and none that caps the number of live sandboxes. Sizing is an estimate.
7. **No migration command and no down migrations.** No backup, restore or object-store copy command exists in the repository.
8. **The object store's access key is fixed** (`incorta`); the rotation in section 10 was rehearsed on a throwaway stack only, without live sandboxes.
9. **Sign-in under attack**: an owner is locked out for up to 15 minutes only on a browser the account was never used on, while ten or more addresses attack it. Each known browser has its own strict limit. There is no administrator action that clears a sign-in limit.
10. **No scripted provider on a deployed server.** The no-cost checks are a refused turn, the free connection test and the routing dry run; a full turn cannot be shown without a paid request.
11. **No application-level address restriction**: "private" rests on the sign-in, the absence of registration and whatever source restriction the owner adds at the firewall or proxy.
12. **Health does not cover the object store or the mirror**, and nothing here monitors, alerts or rotates logs. Docker and OS patching, and SSH hardening, are outside this document.
13. **A provider key in a sandbox's reach over a real proxy and real TLS on Linux** has not been observed; the HTTPS credential tests ran on the development machine with a stand-in provider.
14. **A preview address is a bearer credential**: the gateway ties it to the owner's session, account and chat on the server, but does not ask the browser for a cookie, so anyone given a live address sees the preview until sign-out or expiry.
