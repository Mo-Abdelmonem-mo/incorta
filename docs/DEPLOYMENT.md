# Deployment runbook: one private Linux server

**Status: one private demonstration has run since 22 December 2026; it is not ready for more than that.** The production
packaging in `deploy/` was built and exercised locally with Docker Desktop, synthetic secrets and a stand-in for the
sandbox server. A [rehearsal](../deploy/test/rehearsal.sh) then ran it whole on a throwaway Ubuntu 24.04 machine, with the
real sandbox server. [Section 12](#12-open-points) lists what is still open.

The live demonstration runs in an isolated, resource-constrained Linux account using rootless Docker, with HTTPS and
authenticated access. The deployment shares the host kernel and is intended for evaluation purposes.

That is less than the dedicated machine that [section 2](#2-prerequisites) asks for. The server's web server and a second
password stand in front of the application. It runs the application code of commit `1d254e7`; later commits change
documents only. Checked there by hand, on public HTTPS with publicly issued certificates and real providers:

- Claude Code built a page with an imported skill, which the turn's record names as used; preview and files were shown.
- A follow-up changed the page, and its answer was there after the page was loaded again. Codex then worked on the same files.
- The unused sandbox was saved and stopped; the next message brought the files back.
- Two updates in place, each after a backup, kept the accounts, keys and limits.
- No provider key was readable in the settings, database, logs, web files or sandboxes, and no port of the
  application was open to the outside; everything passes through the web server.

Not checked there: load, a reboot, and restoring one of its backups.

The target is a **private demonstration** on one server, for the operator and a few named reviewers: every
page behind sign-in, no registration, and only chosen addresses, a VPN, an SSH tunnel or a second password let anyone in.
It is not designed or load-tested as a public service.

| Checked before it | Not checked before it |
|---|---|
| Both images build and run as non-root users; no `.env`, private key or project source map in any layer | A reboot, and Docker's firewall rules seen from another machine |
| The Compose files resolve, and a missing required value stops them; the only public ports are the proxy's two | A turn behind this packaging |
| HTTPS with a test authority, redirect from HTTP, security headers, `Secure` cookies, sign-in, health `200`, and `503` with a dependency down | Public DNS, a publicly issued certificate, a request from the internet |
| Events passed one by one and a WebSocket was carried under a preview name, with a stand-in behind the proxy | A real turn's stream and a real preview through the proxy; the preview frame under the page's policy |
| The control center and the new-chat page in Chromium under a hosted name and the Content-Security-Policy. Each page load reports one blocked `eval`; the screens worked regardless | Code blocks and attachments under that policy |
| Backup and restore: into a throwaway database, and in place, with a row and an object compared | A restore on a second machine, a large database |
| The rehearsal on Linux, behind another web server: preflight, start, the password, creating the administrator, sign-in, a waiting sandbox made through `docker-guard`, no port on every address, backup, a restore into a second database, removal. A container of another project kept running throughout | A reboot, the server's own load |
| The same rehearsal in an account with a Docker of its own (rootless), behind a Caddy that serves another account's project: neither account sees the other's containers, files, Docker or local ports, even from a privileged container; the sandbox's memory limit holds in the kernel; the other project answered every request while the site was added and taken out; packet filter, forwarding and services as before | The same on a server that is in use |
| `preflight.sh`, `firewall.sh` and `monitor.sh` in a Debian container: wrong settings are found, and a listed client reaches the published port while another does not. `firewall.sh` refuses beside other published containers | The same scripts beside a real Docker daemon and its own firewall rules |

The development form of the same stack does run on native Linux: the
[Linux workflow](../.github/workflows/linux.yml) sets it up from a fresh clone on `ubuntu-24.04`.
Steps marked *untested* below have not been run in any form.

## 1. Production layout

`docker-compose.yml`, the same file as in development, with `deploy/compose.yml` on top.

| Part | Role | Published |
|---|---|---|
| `net` | Holds the network namespace the next six share | 80 and 443 on `PUBLISH_ADDRESS`, by default `127.0.0.1` |
| `proxy` | Caddy: TLS, the web app's files, `/api`, the preview domain | through `net` |
| `api` | NestJS API and preview gateway | no |
| `postgres`, `redis`, `objectstore` | Data, event streams, saved workspaces | no |
| `docker-guard` | Holds the Docker socket and passes on only what a sandbox needs. No network | no |
| `opensandbox` | Creates sandboxes through `docker-guard` | no |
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

- **A dedicated x86-64 VM, used for nothing else.** Control of the sandbox server is control of every
  sandbox, `docker-guard` holds the Docker socket, and sandboxes share the server's kernel. gVisor is not an option: OpenSandbox 1.3.1 refuses a network
  policy together with it. Kata, which it names instead, needs hardware virtualization and was not tested.
- Docker Engine with Compose 2.24.4 or newer, git, curl, OpenSSL, Node.js 24 and pnpm 10.34.10. Node.js is used on the
  server only to create `.env` and to build the sandbox image.
- **Sizing, estimated and not measured:** 2 GiB of memory per live sandbox plus about 6 GB for the
  service limits, and 40 GB of disk. A sandbox is limited to 1 CPU, 2 GiB and 512 processes. No setting
  caps the number of live sandboxes; an unused one is saved and stopped after `IDLE_SANDBOX_SECONDS`.

## 3. Access, DNS and certificates

**Who can connect** is decided by one setting. `PUBLISH_ADDRESS` is the one IPv4 address of the server on which
80 and 443 are published:

| Way in | `PUBLISH_ADDRESS` | Names point to | Remarks |
|---|---|---|---|
| **Address list** (default choice) | The address of the public interface | The server's public address | Section 4 admits the listed addresses only. Behind a cloud provider's address translation the interface holds a private address: use that one here |
| VPN | The server's VPN address | The same VPN address | Nothing is open to the internet. The VPN must be up before Docker starts, or the port cannot be published |
| SSH tunnel | Not set: `127.0.0.1` | `127.0.0.1` | `ssh -L 443:127.0.0.1:443 <server>`. The local port must be 443: the application's addresses carry no port |

A hosts file cannot stand in for DNS: it has no wildcard for the preview names.

Two **names** are needed. They may be on one domain (example names):

| Name | Record | Certificate |
|---|---|---|
| `app.example.org` | Address record, as in the table above. No AAAA record | Supplied as files |
| `*.app-preview.example.org` | Wildcard address record for the same address | A wildcard certificate, supplied as files |

Previews are pages an agent wrote. On one domain a browser counts them as the application's site: it sends the session
cookie along with their requests, and lets them set cookies for the whole domain. The API therefore refuses every request
that comes from another origin, reading included, and accepts only `__Host-` cookies, which no other host can set. It does
not start when the preview name equals the application's host or is above or under it, or when both share a domain without
HTTPS. A second domain separates them further:
[what remains on one domain](SECURITY.md#open-risks). Do not put a site you would not expose to agent-written pages on
the same domain.

**Certificates.** The certificate authority cannot connect to a private server, so Caddy cannot obtain or renew
certificates here. Obtain both with a separate ACME client through the DNS-01 challenge, on the server or on
another machine, copy them with their owner and mode, and run `dc restart proxy` after each renewal. The pinned Caddy image
has no DNS module. Do not use one certificate per preview: certificates appear in public logs, and would
reveal the names.

Add to `.env`:

| Setting | Value |
|---|---|
| `APP_HOST` | `app.example.org` |
| `PREVIEW_BASE_DOMAIN` | `app-preview.example.org`. Replace the template's `localhost` value: the API does not report it as an error |
| `PUBLISH_ADDRESS` | From the first table. Never `0.0.0.0` |
| `GATE_USER`, `GATE_PASSWORD_HASH` | The name and password the browser asks everybody for before it gets anything of the application. Use a random password of 20 characters or more: guesses are not limited. Hash: `docker run --rm -it caddy:2.11-alpine caddy hash-password`, in single quotes |
| `APP_TLS` | `/certs/<app chain>.pem /certs/<app key>.pem`. An e-mail address instead lets Caddy obtain this certificate, but only while ports 80 and 443 are open to everyone |
| `PREVIEW_TLS` | `/certs/<preview chain>.pem /certs/<preview key>.pem` |
| `TLS_CERT_DIR` | Directory with only these certificate files. The keys belong to user id 10001 with mode 400 |

`deploy/compose.yml` sets `WEB_ORIGIN` and `TRUSTED_PROXY_HOPS=1` itself, and `behind-proxy.yml` sets 2. A larger hop count would let
clients forge their address.

**On a server where another web server already holds 80 and 443,** add a third file,
[`deploy/behind-proxy.yml`](../deploy/behind-proxy.yml), to every `docker compose` command of this guide. The application is
then published on `127.0.0.1:18443` only (`FRONT_HTTPS_PORT`), and the other web server passes both names on. For Caddy, with
the certificate files readable by it as well:

```caddyfile
(incorta) {
	reverse_proxy https://127.0.0.1:18443 {
		header_up Host {host}
		flush_interval -1
		transport http {
			tls_server_name {host}
		}
	}
}
app.example.org {
	tls /path/app.pem /path/app.key
	import incorta
}
*.app-preview.example.org {
	tls /path/preview.pem /path/preview.key
	import incorta
}
```

- The password is asked by the application's own proxy, not there. To admit listed addresses only, add to `(incorta)`:
  `@stranger not remote_ip 203.0.113.7` and `abort @stranger`.
- Do not run `deploy/firewall.sh`: it would cut other containers off, and refuses when it sees any.
- Use `deploy/preflight.sh --behind-proxy --dns <public address>`.
- Turn off that server's access log for the preview names: such a name is the credential that opens the preview.
- With another `INCORTA_SUBNET`, set `FRONT_PROXY` to its first address with `/32`, or every visitor shares one sign-in limit.
- Checked with two Caddy containers and stand-ins behind them: listed and unlisted clients, a forged `X-Forwarded-For`, both
  names. The password, streaming, WebSockets and planted cookies: `pnpm test:proxy`. Not checked on a server, nor with another web server than Caddy.
- **Sharing the server is a risk of its own:** `docker-guard` holds the Docker socket, sandboxes share the kernel, and a
  sandbox server that is taken over can start code on Docker's default bridge, where other containers may listen.

**In an account with a Docker of its own (rootless)** the application cannot reach the containers, files or Docker of
the server's other accounts. That narrows the risk above to the shared kernel, and to processes of the account outside
its containers, which can open the server's local ports like any account. `deploy/test/rootless-machine.sh` shows the set-up:

- Docker's network through slirp4netns, **with its port driver** (`DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=slirp4netns`):
  with the usual one, containers cannot reach the ports of the sandboxes. In `~/.config/docker/daemon.json`:
  `{ "host-gateway-ips": ["10.0.2.100"] }`.
- In `.env`: `DOCKER_SOCKET=/run/user/<id>/docker.sock`, `OPENSANDBOX_PUBLISH_HOST=127.0.0.1`,
  `OPENSANDBOX_ENDPOINT_HOST=10.0.2.100`, `PACKAGE_REGISTRY_URL=http://10.0.2.100:4873`, `FRONT_PROXY=10.0.2.2/32`.
- A sandbox whose random port is taken gets another one, as with the server's Docker. A rootless Docker reports this in
  words the sandbox server does not know, so `docker-guard` adds the ones it does.
- The key files belong to the first number of the account in `/etc/subuid` plus 10000, not to 10001.
- Limits for everything the account runs belong in `user-<id>.slice`; the home directories of the other accounts must be
  closed to it. Run `deploy/preflight.sh` as root with the account's `DOCKER_HOST`.

**Without a domain** two forms pass the API's check. Neither has been run, and both use Caddy's own certificate authority,
whose root each visitor's device must trust:

- **Tunnel, no domain at all:** `APP_HOST=localhost`, `PREVIEW_BASE_DOMAIN=preview.localhost`, and `internal` for
  both `APP_TLS` and `PREVIEW_TLS`. The browser then remembers HTTPS for `localhost` on every port, which can
  disturb other local development: use a separate browser profile.
- **Application by address:** `APP_HOST=<IPv4 address>` with `APP_TLS=internal`, and the only domain for previews.

## 4. Firewall

1. **At the provider and on the host,** deny inbound by default. Allow 22 from the operator's address only, and 80
   and 443 from the listed addresses only. With a VPN or a tunnel, do not open 80 and 443 at all.
2. **Published ports.** Docker's own rules bypass ufw for them, so [`deploy/firewall.sh`](../deploy/firewall.sh)
   filters in the `DOCKER-USER` chain. Without `--apply` it only shows the rules:

   ```bash
   sudo bash deploy/firewall.sh --allow 203.0.113.7,198.51.100.0/24            # look
   sudo bash deploy/firewall.sh --allow 203.0.113.7,198.51.100.0/24 --apply    # then do it
   sudo bash deploy/firewall.sh --remove --apply                               # undo
   ```

   It admits the listed IPv4 addresses to 80 and 443 and drops everything else that comes in on the public
   interface for a container, IPv6 included. It finds that interface by itself (`eth0`, `ens4` or `ens5`, for
   example) and refuses a name that does not exist, because rules with a wrong name match nothing and give no
   error. It never changes the rules for SSH.
3. **After a reboot** the rules are gone. This unit sets them again (*untested*):

   ```ini
   [Unit]
   Requires=docker.service
   After=docker.service network-online.target
   Wants=network-online.target
   [Service]
   Type=oneshot
   ExecStart=/usr/bin/bash /srv/incorta/deploy/firewall.sh --allow 203.0.113.7,198.51.100.0/24 --apply
   [Install]
   WantedBy=multi-user.target
   ```

   Docker may start the containers a moment earlier: the provider's firewall covers that moment.
4. **Sandboxes.** Containers, and nothing else, must reach the sandbox ports and the mirror on the `docker0` address
   (usually `172.17.0.1`). This traffic goes to the server itself, through its INPUT chain, which ufw does control;
   confirm it in the rehearsal. *Untested*:

   ```bash
   ufw allow proto tcp from 10.88.42.0/24 to 172.17.0.1 port 40000:40999   # INCORTA_SUBNET
   ufw allow in on docker0 proto tcp to 172.17.0.1 port 4873
   ```
5. With a sandbox running, check `docker ps --format '{{.Names}}\t{{.Ports}}'`: `net` shows `PUBLISH_ADDRESS`,
   everything else the `docker0` address, and nothing `0.0.0.0` or `::`. Then scan from a listed and from an
   unlisted network, and again after every Docker or firewall change:

   ```bash
   nmap -Pn -p 22,80,443,3001,3002,4873,5432,6379,8090,9000,40000-40999 <server address>
   ```

   Expected: 80 and 443 open from the listed network only, 22 from the operator's only, everything else closed.

## 5. Secrets

- `pnpm setup:env` generates every infrastructure secret on the server and prints none. Never copy
  `.env`, a dump or a volume from a development machine.
- `.env` holds them all: `chmod 600`, and keep it out of images, repositories and chat.
- Leave `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` empty and enter provider keys in the control center.
  They are stored encrypted (AES-256-GCM) under `CREDENTIAL_MASTER_KEY`, which is never in the database.
- **The only hard spending cap is at the provider.** Give each key a blocking limit: at Anthropic a dedicated workspace
  with a spend limit, at OpenAI a hard limit on the key or its project. Alerts block nothing, and enforcement can lag;
  the steps are in the [README](../README.md#add-a-provider-key). The application's limits (`ANTHROPIC_SPEND_LIMIT_USD`, `OPENAI_SPEND_LIMIT_USD`,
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
sudo bash deploy/preflight.sh             # repeat until it reports no FAIL

dc() { docker compose --env-file .env -f docker-compose.yml -f deploy/compose.yml "$@"; }
dc build && dc up -d --wait
dc exec api node scripts/create-admin.ts <admin e-mail>
```

- **In `.env`:** the settings of section 3 and the limits. `OPENSANDBOX_ENDPOINT_HOST` and
  `OPENSANDBOX_PUBLISH_HOST` must hold the `docker0` address and `PACKAGE_REGISTRY_URL` name the same one:
  with `127.0.0.1` no sandbox starts on native Linux.
- **[`deploy/preflight.sh`](../deploy/preflight.sh)** checks that, and the versions, placeholders, domains, DNS answers,
  certificates, published address and free ports. It changes nothing and prints names of settings, never their values.
  Behind address translation add `--dns <public address>`.
- **Limits:** see the table below; `.env.example` describes most settings; those of
  section 3 and three of the `RATE_LIMIT_*` are not in it.
- **Migrations** run when the API starts, each in its own transaction.
- **The administrator's password** is typed at a hidden prompt. In the image, the script was run only up
  to its refusal of piped input.
- **After a reboot** run `dc up -d --wait`: the other containers cannot start before `net`. As a systemd
  unit (*untested*):

  ```ini
  [Unit]
  Requires=docker.service
  After=docker.service network-online.target
  Wants=network-online.target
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
| `MAX_TURN_SECONDS`, `QUESTION_WAIT_SECONDS` | 600, 300 | Working time of a turn; waiting for an answer is counted apart, and is never longer than `IDLE_SANDBOX_SECONDS` unless that is `0` |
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
| `curl -s https://app.example.org/api/health`, then with `-u <gate user>` | `401`, then `200` with three checks `up` |
| `/api/chats` with the password and without a cookie; plain HTTP on port 80 | `401`; a redirect to HTTPS |
| Sign in as administrator | Lands in the control center; the cookie is `Secure`, `HttpOnly`, `SameSite=Strict` |
| Fail sign-ins from two networks | Each has its own limit. If they share one, Docker hides client addresses, as it does on Docker Desktop. Through a tunnel they always share one |
| `https://<40 zeros>.app-preview.example.org/` | `404` |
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
- **Backups are not encrypted, scheduled or expired by the script.** They hold users' conversations: encrypt them, move
  them off the server and set a retention period. Schedule one a day at a quiet hour, because it ends running
  turns, for example in root's crontab: `15 3 * * * cd /srv/incorta && bash deploy/backup.sh incorta-prod /srv/backups`.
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

- **[`deploy/monitor.sh`](../deploy/monitor.sh)** prints only what is wrong, and exits with status 1 when something is:
  no answer at the application's address for two minutes or one without a password, a missing, stopped or unhealthy service, a file system above 80%, a served
  certificate with under 14 days left, or no complete backup in 24 hours. Cron mails what a job prints:

  ```cron
  MAILTO=<operator>
  */15 * * * * cd /srv/incorta && bash deploy/monitor.sh --backups /srv/backups
  ```

  Sending mail from the server is the operator's setup. A check on the server cannot report that the server is down:
  also poll the health address from an address that may connect.
- `/api/health` covers PostgreSQL, Redis and the sandbox server, **not** the object store or the mirror; the script
  looks at those as containers only.
- The control center shows running turns, sandboxes, pool problems, spending and the audit log.
- Service logs are capped at 5 files of 10 MB each. Sandbox logs follow the Docker daemon's setting.
- Watch free disk space: images, snapshots and backups grow. Patching the system and Docker is the
  operator's task.

## 11. Upgrade and rollback

*Untested.*

1. Pause turns, take a backup, and keep the current images under the running commit:

   ```bash
   images="incorta-api:candidate incorta-web:candidate incorta-sandbox:local incorta-egress:local incorta-opensandbox:local incorta-docker-guard:local incorta-registry:local incorta-postgres:local incorta-redis:local"
   old=$(git rev-parse --short HEAD) && echo "$old"
   for i in $images; do docker tag "$i" "${i%%:*}:$old"; done
   ```
2. Check out the new commit and compare `.env.example` with `.env`. Then `pnpm install --frozen-lockfile`,
   both image builds of section 6, `preflight.sh`, `dc build` and `dc up -d --wait`.
3. Run the smoke tests.

From a release without `docker-guard`: stop every sandbox in the control center first, which saves its files. The new
sandbox server does not see older sandboxes, so they would neither be saved nor removed.

**Rollback:** put the old images back under their usual names, with `old` and `images` as above:

```bash
dc stop api
git checkout "$old"
for i in $images; do docker tag "${i%%:*}:$old" "$i"; done
dc up -d --wait --no-build
```

Undo changes made to `.env` for the upgrade as well. Migrations only go forward: if the upgrade ran one, restore the
backup before the last command (section 8), which loses everything written since.

## 12. Open points

Close each one, or accept it explicitly, before a deployment for more than a demonstration.

| Open | What closes it |
|---|---|
| **The Linux rehearsal is not complete** | `deploy/test/rehearsal.sh` passed on a throwaway machine. A turn and a preview were then checked on the server of the demonstration. Still open: a reboot |
| **Server, access and preview domain** | A confirmed dedicated VM, the list of addresses or another way in, and both names with their certificates |
| **The server's Docker access** | The sandbox server reaches Docker only through `docker-guard`. Control of it is still control of every sandbox, and the guard holds the socket ([risk 1](SECURITY.md#open-risks)). Accept that on a dedicated VM, or do not deploy |
| **Sandbox ports are published on the host** (40000-40999) | The `docker0` address, the firewall and the outside scan. The command and preview ports also demand a per-sandbox secret. This is mitigation on a single-tenant host, not isolation |
| **Image findings** | Scanner matches remain: `incorta-api` 10 High, `incorta-web` 8 High, the sidecar 2 Critical and 46 High, the sandbox server 1 Critical and 31 High. [Image scans](SECURITY.md#image-scans) |
| **Images must match the release** | Build all of them from the released commit, the egress sidecar included: older sidecars left the DNS server's web ports open to sandboxes |
| **Code in a sandbox can spend the provider key during a turn** | A blocking limit at the provider (section 5) |
| **Development credentials were readable by development tools and are not rotated** | New values on the server; revoke the development provider keys |
| **One API process** | Rate limits and running turns live in its memory and reset on restart. Run exactly one; see [section 13](#13-aws-gcp-and-scaling) |
| **Backups are only partly solved** | The schedule in place, encryption, a second location and a restore on another machine |
| **No dynamic security scan of the running application** | A scan of the deployed system before anyone but the operator uses it |

A preview address is a bearer credential: whoever has it sees the preview until it expires or its owner
signs out. The remaining risks are in [Open risks](SECURITY.md#open-risks), and what was run against real
providers is in [Live validation](VALIDATION.md#live-validation).

## 13. AWS, GCP and scaling

A design, not a tested setup: nothing here has run on either cloud.

| Need | AWS | GCP | What it takes |
|---|---|---|---|
| Host for this runbook | One EC2 instance | One Compute Engine VM | No code change. Sections 2 to 11 apply, with the notes below the table |
| Images | ECR | Artifact Registry | Build once per release, push, pull by digest. `API_IMAGE`, `WEB_IMAGE`, `SANDBOX_IMAGE` and `OPENSANDBOX_EGRESS_IMAGE` select images; the sandbox server and the mirror have fixed names, so pull and re-tag them. Pull the sandbox and egress images onto the host beforehand: the sandbox server has no registry credential |
| PostgreSQL | RDS | Cloud SQL | Code: host, user and TLS with the provider's CA; today `incorta` at `127.0.0.1`. RDS for PostgreSQL 15 and later refuses connections without TLS by default |
| Redis | ElastiCache, node-based, cluster mode off | Memorystore for Redis | Code: host and `rediss://`. ElastiCache requires TLS for a password; on Memorystore both are options to switch on |
| Workspace copies | S3 | Cloud Storage, XML interface with an HMAC key | Code: endpoint, region (`us-east-1` today) and access key name (`incorta`); for an instance role also the session token. Create a private bucket first and set `OBJECT_STORE_BUCKET`. The client also sends a create-bucket request: remove it or allow it |
| Secrets | Secrets Manager | Secret Manager | A start script that writes `.env` (mode 600) from one secret readable only by this machine's role. Store the master key apart from backups |
| Sandboxes | A separate EC2 instance | A separate Compute Engine VM | Needs a Docker daemon and `NET_ADMIN` for the sidecars: not Fargate, and not Cloud Run. EKS and GKE nodes run containerd, so they need OpenSandbox's Kubernetes runtime, untested here. Code: the server's address, and TLS or a private tunnel for 8090 **and** 40000-40999, because the provider key travels to the sidecar there. The mirror moves along. One sandbox host only: several need code |

**Notes for a cloud VM.** `PUBLISH_ADDRESS` is the instance's private address, because the provider translates the public
one. Give the machine a role that reads its own secret and images only, and keep containers from the metadata service
(EC2: IMDSv2 with hop limit 1). A load balancer in front of Caddy needs `trusted_proxies` in the Caddyfile and
a hop count of 2; otherwise all users share one sign-in limit. The scripts of section 8 read local containers
and volumes: with managed services use their snapshots, and take database and bucket from the same moment.

**What limits one server** is memory: up to 2 GiB per live sandbox. The first step in scaling is therefore to move
the sandbox server to its own machine, which also takes Docker away from the databases.

**What breaks with a second API process on the same database** (from reading the code, not from running two):

- **Its start ends the other's work.** Recovery marks every unfinished turn as interrupted, charges its
  reservation and withdraws its credential. It also clears the mark on workspaces being saved, so a turn can
  start in a sandbox about to be removed. A rolling update does the same: stop the old process first.
- **Stop, answers, emergency stop, deleting a chat, disabling an account and withdrawing a key** reach only
  turns of the process that gets the request. Elsewhere Stop reports success and does nothing.
- **Following an answer** from another process ends at the first two seconds without output, although the turn
  goes on: only the process that runs a turn knows that it is live.
- **Previews** answer 404 from any process but the one that issued the address.
- **Rate limits and the limit on open streams** are counted per process, so each is multiplied.
- **Provider keys and circuit breakers** are read at start: another process keeps a replaced or revoked key,
  and does not see a model marked as down.
- **The warm pool** is one shared table filled by both, so it can overshoot. One process can also remove a
  sandbox the other has just taken and not yet recorded.

Sticky sessions do not solve this: recovery, keys, the pool and administrator actions are not tied to a browser.

What already holds: chats, messages, attachments, sessions and spending are in PostgreSQL; admission to a turn
and migrations take database locks; saving a workspace locks its chat; events are in Redis.

**To get there:** a listening address setting for the API and the preview gateway, which accept connections from their own
network namespace only; a lease with a heartbeat per turn, used by recovery and by stream readers; stop, answer and key
changes sent through Redis; rate limits, breakers and preview grants in Redis; one elected process for the pool, the
sweeps and start-up repair. Until then run one process and accept a short interruption at each release.
