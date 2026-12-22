# Deployment runbook: one private Linux server

**Status: not deployed; the current verdict is no-go.** The production packaging in `deploy/` was built and exercised locally with
Docker Desktop, synthetic secrets and a stand-in for the sandbox server. It has not been run on a
Linux server. [Section 12](#12-open-blockers) lists what must be closed first.

The target is one server for the operator and a few named reviewers: every page behind sign-in, no
registration, ideally a source-address restriction in front. It is not designed or load-tested as a
public service.

| Checked locally | Not checked |
|---|---|
| Both images build and run as non-root users; no `.env`, private key or project source map in any layer | The packaging on Linux: Docker's firewall rules, `docker0`, file ownership, a reboot |
| The Compose files resolve, and a missing required value stops them; the only public ports are the proxy's two | The real sandbox server, sandboxes and turns behind this packaging |
| HTTPS with a test authority, redirect from HTTP, security headers, `Secure` cookies, sign-in, health `200`, and `503` with a dependency down | Public DNS, a publicly issued certificate, a request from the internet |
| Events passed one by one and a WebSocket was carried under a preview name, with a stand-in behind the proxy | A real turn's stream and a real preview through the proxy; the preview frame under the page's policy |
| The control center and the new-chat page in Chromium under a hosted name and the Content-Security-Policy. Each page load reports one blocked `eval`; the screens worked regardless | Code blocks and attachments under that policy |
| Backup and restore: into a throwaway database, and in place, with a row and an object compared | The scripts on Linux, a restore on a second machine, a large database |

The development form of the same stack does run on native Linux: the
[Linux workflow](../.github/workflows/linux.yml) sets it up from a fresh clone on `ubuntu-24.04`.
Steps marked *untested* below have not been run in any form.

## 1. Production layout

`docker-compose.yml`, the same file as in development, with `deploy/compose.yml` on top.

| Part | Role | Published |
|---|---|---|
| `net` | Holds the network namespace the next six share | 80 and 443, all addresses |
| `proxy` | Caddy: TLS, the web app's files, `/api`, the preview domain | through `net` |
| `api` | NestJS API and preview gateway | no |
| `postgres`, `redis`, `objectstore` | Data, event streams, saved workspaces | no |
| `opensandbox` | Creates sandboxes through the Docker socket | no |
| `registry` | Read-only npm mirror for sandboxes | `docker0` address only |

- **Why one namespace.** The API's listening address and the hosts of its dependencies are fixed to
  `127.0.0.1` in its code. Settings for them would allow separate networks.
- **What that costs.** The server, the mirror's container and any compromised container in the
  namespace can open connections to the databases; their passwords are what stands in between.
- **Hardening.** Memory and process limits, `no-new-privileges`, restart policy and log rotation on
  every service. The API and the proxy also have a read-only file system and no capabilities.
- **Proxy.** It does not buffer turn streams, writes no access log, and leaves the request out of
  error records: a preview's host name is the credential that opens it.

## 2. Prerequisites

- **A dedicated x86-64 VM, used for nothing else.** The sandbox server holds the Docker socket, and
  sandboxes share the server's kernel. gVisor is not an option: OpenSandbox 1.3.1 refuses a network
  policy together with it. Kata, which it names instead, needs hardware virtualization and was not tested.
- Docker Engine with the Compose v2 plugin, git, Node.js 24 and pnpm 10.34.10. Node.js is used on the
  server only to create `.env` and to build the sandbox image.
- **Sizing, estimated and not measured:** 2 GiB of memory per live sandbox plus about 6 GB for the
  service limits, and 40 GB of disk. A sandbox is limited to 1 CPU, 2 GiB and 512 processes. No setting
  caps the number of live sandboxes; an unused one is saved and stopped after `IDLE_SANDBOX_SECONDS`.

## 3. DNS and certificates

Two **registrable domains** are needed (example names):

| Name | Record | Certificate |
|---|---|---|
| `app.example.org` | Address record for the server | Obtained by Caddy; ports 80 and 443 must be reachable |
| `*.preview-example.net` | Wildcard record for the same server | A wildcard certificate, supplied as files |

Previews are pages an agent wrote. On the application's own site they could set cookies for it, so the
API refuses to start when both names share their registrable domain.

The pinned Caddy image has no DNS module. Obtain the wildcard certificate with a separate ACME client
(DNS-01 challenge) and restart `proxy` after each renewal. Do not use one certificate per preview:
certificates appear in public logs, and would reveal the names.

Add to `.env`:

| Setting | Value |
|---|---|
| `APP_HOST` | `app.example.org` |
| `PREVIEW_BASE_DOMAIN` | `preview-example.net`. The template's `localhost` value is not reported as an error |
| `APP_TLS` | An e-mail address for the certificate authority |
| `PREVIEW_TLS` | `/certs/<chain>.pem /certs/<key>.pem` |
| `TLS_CERT_DIR` | Directory with only those two files, readable by user id 10001 |

`deploy/compose.yml` sets `WEB_ORIGIN` and `TRUSTED_PROXY_HOPS=1` itself. A larger hop count would let
clients forge their address.

## 4. Firewall

1. Deny inbound by default at the provider and on the host. Allow 80 and 443, and 22 from the
   operator's address only.
2. Docker's own rules bypass ufw for published ports, so filter in the `DOCKER-USER` chain. *Untested*;
   `eth0` is the public interface. Make the rules persistent, and repeat them with `ip6tables` for IPv6:

   ```bash
   iptables -I DOCKER-USER -i eth0 -j DROP
   iptables -I DOCKER-USER -i eth0 -p tcp -m conntrack --ctorigdstport 80 -j RETURN
   iptables -I DOCKER-USER -i eth0 -p tcp -m conntrack --ctorigdstport 443 -j RETURN
   iptables -I DOCKER-USER -i eth0 -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
   ```
3. Containers, and nothing else, must reach the sandbox ports and the mirror on the `docker0` address
   (usually `172.17.0.1`). *Untested*:

   ```bash
   ufw allow proto tcp from 10.88.42.0/24 to 172.17.0.1 port 40000:40999   # INCORTA_SUBNET
   ufw allow in on docker0 proto tcp to 172.17.0.1 port 4873
   ```
4. With a sandbox running, check `docker ps --format '{{.Names}}\t{{.Ports}}'`: only `net` may show
   `0.0.0.0` or `::`. Then scan from another network, and again after every Docker or firewall change:

   ```bash
   nmap -Pn -p 22,80,443,3001,3002,4873,5432,6379,8090,9000,40000-40999 <server address>
   ```

   Expected: 80 and 443 open, 22 only from the allowed address, everything else closed.

## 5. Secrets

- `pnpm setup:env` generates every infrastructure secret on the server and prints none. Never copy
  `.env`, a dump or a volume from a development machine.
- `.env` holds them all: `chmod 600`, and keep it out of images, repositories and chat.
- Leave `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` empty and enter provider keys in the control center.
  They are stored encrypted (AES-256-GCM) under `CREDENTIAL_MASTER_KEY`, which is never in the database.
- **The only hard spending cap is at the provider.** Create each key in a dedicated workspace or project
  with a blocking limit. The application's limits (`ANTHROPIC_SPEND_LIMIT_USD`, `OPENAI_SPEND_LIMIT_USD`,
  per account in the control center) stop new turns from its own accounting; their default of `0`
  allows none.

## 6. First start

From the repository root, as an account in the `docker` group (equivalent to root). Do not run
`pnpm infra:up`, `pnpm dev` or a plain `docker compose up`: they start the development form.

```bash
git clone <repository URL> /srv/incorta && cd /srv/incorta && git checkout <full SHA>
pnpm install --frozen-lockfile
pnpm setup:env && chmod 600 .env          # then edit .env, see below
pnpm sandbox:build && pnpm egress:build

dc() { docker compose --env-file .env -f docker-compose.yml -f deploy/compose.yml "$@"; }
dc build && dc up -d --wait
dc exec api node scripts/create-admin.ts <admin e-mail>
```

- **In `.env`:** the settings of section 3 and the limits. Check that `OPENSANDBOX_ENDPOINT_HOST` and
  `OPENSANDBOX_PUBLISH_HOST` hold the `docker0` address and `PACKAGE_REGISTRY_URL` names the same one.
  With `127.0.0.1` no sandbox starts on native Linux.
- **Limits:** see the table below; `.env.example` describes most settings; those of
  section 3, `QUESTION_WAIT_SECONDS` and three of the `RATE_LIMIT_*` are not in it.
- **Migrations** run when the API starts, each in its own transaction.
- **The administrator's password** is typed at a hidden prompt. In the image, the script was run only up
  to its refusal of piped input.
- **After a reboot** run `dc up -d --wait`: the other containers cannot start before `net`. As a systemd
  unit (*untested*):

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
- **If `net` alone restarts**, the others lose the network but still look healthy.
  `dc up -d --wait --force-recreate` repairs it; a plain `up` does not.

| Limit | Default | Note |
|---|---|---|
| Sandbox CPU, memory, processes, lifetime | 1 CPU, 2 GiB, 512, 60 minutes | Fixed in `app-config.ts` and `docker-compose.yml`; no environment setting |
| `MAX_ACTIVE_TURNS`, `MAX_ACTIVE_TURNS_PER_USER` | 2, 2 | With several users keep the second below the first, or one account can hold every place |
| `MAX_TURN_SECONDS`, `QUESTION_WAIT_SECONDS` | 600, 900 | Working time of a turn; waiting for an answer is counted apart |
| `IDLE_SANDBOX_SECONDS` | 900 | The sandbox is saved, then stopped. `0` leaves it to its lifetime |
| `WARM_SANDBOXES` | 2 | For each provider with a key. `0` saves memory and makes first turns slower |
| `WORKSPACE_SNAPSHOT_MAX_MB` | 256 | A larger workspace cannot be saved or moved |
| `ANTHROPIC_SPEND_LIMIT_USD`, `OPENAI_SPEND_LIMIT_USD` | 0 | `0` allows no turn. An administrator can lower a limit, never raise it |
| `TURN_RESERVATION_USD` | 0.5 | Held for each attempt, and charged in full when its usage is unknown |
| `MAX_CHATS_PER_USER`, `MAX_ATTACHMENT_STORAGE_MB_PER_USER`, `MAX_STREAM_READERS_PER_USER` | 500, 200, 8 | For each account |
| `RATE_LIMIT_*` | 60 chats and 20 turns a minute, 5 sign-ins a quarter hour, 240 administrator requests a minute | Counted in the one API process; a restart resets them |

## 7. Smoke tests

| Check | Expected |
|---|---|
| `curl -s https://app.example.org/api/health` | `200`, three checks `up` |
| `/api/chats` without a cookie; plain HTTP on port 80 | `401`; a redirect to HTTPS |
| Sign in as administrator | Lands in the control center; the cookie is `Secure`, `HttpOnly`, `SameSite=Strict` |
| Fail sign-ins from two networks | Each has its own limit. If they share one, Docker hides client addresses (it does on Docker Desktop, and may for IPv6: then publish no AAAA record) |
| `https://<40 zeros>.preview-example.net/` | `404` |
| Port check and scan of section 4 | As described there |
| Send a message with no provider key | Refused as `provider_not_configured`; no sandbox is created |
| Store a key, "Test connection", routing dry run | A named result and the chosen agent and model; no charge |
| One short paid turn that writes a file | Streamed answer, the file in the Files pane, tokens and cost shown |
| Install a small npm package in that chat | Succeeds through the mirror |
| Open a preview, copy its address, sign out, wait 5 s, reload it | An address under the preview domain, never a port in 40000-40999; `404` afterwards |
| Emergency stop | Running turns end, new ones are refused until allowed again |
| Leave the chat idle, then continue it (paid) | Sandbox stopped with files saved; files and conversation restored |

## 8. Backup and restore

```bash
bash deploy/backup.sh incorta-prod /srv/backups                       # database and objects together
bash deploy/restore.sh incorta-prod <backup directory> restore_drill  # drill: a new database, nothing else
dc stop api && bash deploy/restore.sh incorta-prod <backup directory> incorta && dc up -d --wait
```

- **Backup** stops the API and the object store briefly, because database rows name stored objects;
  running turns end, so pause turns first. It uses no password, writes checksums, and starts both again
  even when it fails.
- **Restore** verifies the checksums and refuses to run while the API does. It loads the dump completely
  before changing anything and keeps the current database as `incorta_before_<time>`. Remove a drill
  with `dc exec postgres dropdb -U incorta restore_drill`.
- **`CREDENTIAL_MASTER_KEY` is not in the backup, on purpose.** Keep it offline and apart: with a dump it
  yields the provider keys, and without it the stored ones cannot be recovered. Put it into `.env` before
  starting a restored system.
- **Backups are not encrypted, scheduled or expired.** They hold users' conversations: encrypt them, move
  them off the server and set a retention period.
- **Not backed up:** workspaces that exist only in a running sandbox, and Redis, which is not persistent
  by design.
- **One database per bucket.** The API deletes objects older than an hour that its database does not know.
  Never point a second or older database at the same bucket.

## 9. Secret rotation

Take a backup, stop the API (`dc stop api`), set the value in `.env` to `GENERATE_ME`, run
`pnpm setup:env`, do the step below, then `dc up -d --wait`. The steps for the database, Redis, object
store and sandbox server were rehearsed on a throwaway copy of the development stack, not with this
packaging. Never use `down -v`: it deletes the data.

| Secret | Step |
|---|---|
| `CREDENTIAL_MASTER_KEY` | First copy the old value to `CREDENTIAL_MASTER_KEY_PREVIOUS`. `dc run --rm api node scripts/rekey-credentials.ts` re-encrypts every stored key, or none. Then remove the `PREVIOUS` line |
| `POSTGRES_PASSWORD` | `dc up -d --wait postgres`, then the command below: the variable alone does not change an existing database |
| `REDIS_PASSWORD` | None. Event streams of running turns are lost |
| `OBJECT_STORE_SECRET_KEY` | None. The access key name `incorta` is fixed in the code |
| `OPENSANDBOX_API_KEY` | Save workspaces first: live sandboxes become unusable. `dc up -d --wait --force-recreate opensandbox`; a plain `up` keeps the old key. Confirm that the warm pool fills |
| `PACKAGE_REGISTRY_SECRET` | None. Existing sandboxes lose package access until replaced |
| Provider keys | No downtime: replace the key in the control center, test it, then revoke the old one at the provider |
| Sessions | One account: Users, "sign out everywhere"; this also stops its turns. Everyone (*untested*): emergency stop, then `dc exec postgres psql -U incorta -d incorta -c 'delete from auth_sessions; delete from sign_in_devices'` |
| Administrator password | `create-admin.ts` again; it ends that account's sessions and a sign-in lockout |

```bash
echo "alter role incorta password :'pw'" | dc exec -T postgres sh -c 'psql -q -U incorta -d incorta -v pw="$POSTGRES_PASSWORD"'
```

If a step fails, put the old value back in `.env` from your copy of that file before starting the API.

## 10. Monitoring

- `dc ps` and `/api/health` cover PostgreSQL, Redis and the sandbox server, **not** the object store or
  the mirror. Poll the health address from outside; nothing here sends alerts.
- The control center shows running turns, sandboxes, pool problems, spending and the audit log.
- Service logs are capped at 5 files of 10 MB each. Sandbox logs follow the Docker daemon's setting.
- Watch free disk space: images, snapshots and backups grow. Patching the system and Docker is the
  operator's task.

## 11. Upgrade and rollback

*Untested.*

1. Pause turns, take a backup, note the running commit, and tag the current images with it:
   `incorta-api`, `incorta-web`, `incorta-sandbox`, `incorta-egress`, `incorta-opensandbox`,
   `incorta-registry`.
2. Check out the new commit and compare `.env.example` with `.env`. Then `pnpm install --frozen-lockfile`,
   both image builds of section 6, `dc build` and `dc up -d --wait`.
3. Run the smoke tests.

**Rollback:** stop the API, check out the old commit, and select the tagged images with `API_IMAGE`,
`WEB_IMAGE`, `SANDBOX_IMAGE` and `OPENSANDBOX_EGRESS_IMAGE`; rebuild the other two. Migrations only go
forward: if the upgrade ran one, restore the backup too, which loses everything written since.

## 12. Open blockers

Close each one, or accept it explicitly, before a deployment.

| Blocker | What closes it |
|---|---|
| **No Linux rehearsal of this packaging** | This runbook on a disposable VM: sandbox ports and mirror reachable from containers only, a turn, a preview, a reboot |
| **Server and preview domain** | A confirmed dedicated VM, and a second registrable domain with its wildcard certificate |
| **The sandbox server holds the Docker socket** | Whoever controls that container controls the server. Its capabilities, memory and processes are limited, which does not change that. Accept it on a dedicated VM, or do not deploy |
| **Sandbox ports are published on the host** (40000-40999) | The `docker0` address, the firewall and the outside scan. The command and preview ports also demand a per-sandbox secret. This is mitigation on a single-tenant host, not isolation |
| **Image findings** | Before the last rebuild, on the same base images: `incorta-api` 2 Critical and 60 High scanner matches, all in the Debian base; `incorta-web` 1 Critical and 41 High, nearly all fixed upstream but not yet in the official Caddy image. `incorta-web` faces the internet: take the newest base first. Other images: [Image scans](SECURITY.md#image-scans) |
| **Images must match the release** | Build all of them from the released commit, the egress sidecar included: older sidecars left the DNS server's web ports open to sandboxes |
| **Code in a sandbox can spend the provider key during a turn** | A blocking limit at the provider (section 5) |
| **Development credentials were readable by development tools and are not rotated** | New values on the server; revoke the development provider keys |
| **One API process** | Rate limits and running turns live in its memory and reset on restart. Run exactly one; see [section 13](#13-aws-gcp-and-scaling) |
| **Backups are only partly solved** | A schedule, encryption, a second location and a restore on another machine |
| **No dynamic security scan of the running application** | A scan of the deployed system before anyone but the operator uses it |

A preview address is a bearer credential: whoever has it sees the preview until it expires or its owner
signs out. The remaining risks are in [Open risks](SECURITY.md#open-risks), and what was run against real
providers is in [Live validation](VALIDATION.md#live-validation).

## 13. AWS, GCP and scaling

A design, not a tested setup: nothing here has run on either cloud.

| Need | AWS | GCP | What it takes |
|---|---|---|---|
| Host for this runbook | One EC2 instance | One Compute Engine VM | Nothing in the code; sections 2 to 11 apply. The cloud firewall opens 80 and 443 only |
| Images | ECR | Artifact Registry | Build once per release, push, and pull by digest instead of building on the server |
| Database and Redis | RDS, ElastiCache | Cloud SQL, Memorystore | Settings for host and TLS: both are fixed to `127.0.0.1` in the code |
| Workspace copies | S3 | Cloud Storage through its S3-compatible interface | A setting for the endpoint, which is fixed too, and a check of the client against it |
| Secrets | Secrets Manager | Secret Manager | A start script that fills `.env` or the environment; the master key belongs there first |
| Sandboxes | A separate instance, or a pool | The same | OpenSandbox behind a private address with TLS. A managed container service without a Docker socket cannot run it in this form |

**What limits one server** is memory: up to 2 GiB per live sandbox. The first step in scaling is therefore to move
the sandbox server to its own machine, which also takes the Docker socket away from the databases.

**What breaks with a second API process on the same database:**

- **Its start ends the other's work.** Recovery at start marks every unfinished turn as interrupted, charges
  its reservation and withdraws its sandbox's credential. A rolling update does the same.
- **Stop, answers to questions and emergency stop** act on turns held in memory, so they reach only the
  process that runs the turn.
- **Rate limits** are counted per process, so each limit is multiplied.
- **Provider keys and their state** are held in memory: after a key is replaced or revoked, the other process keeps the old
  one until it restarts.
- **Background work runs twice:** each process fills its own warm pool and sweeps idle sandboxes.

What already holds: chats, messages and spending are in PostgreSQL, admission to a turn takes a database lock,
and the event stream is in Redis, so any process could replay a running answer.

**To get there:** a lease with a heartbeat per turn, so that recovery takes only abandoned turns; stop, answer and
key changes sent through Redis; rate limits in Redis; one elected process for the pool and the sweeps.
