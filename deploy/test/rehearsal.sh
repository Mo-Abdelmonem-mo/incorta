#!/usr/bin/env bash
# Runs the deployment of docs/DEPLOYMENT.md once, behind another web server, on a machine that can be thrown away:
# settings, certificates, preflight, images, start, administrator, sign-in, a waiting sandbox, backup, removal.
# A container that belongs to nobody here stands for another project on the server and must not notice.
#
#   DISPOSABLE_MACHINE=yes bash deploy/test/rehearsal.sh      after `pnpm install`, from the repository root
#
# It writes .env and names into /etc/hosts. No model is asked: the provider key is made up and no message is sent.
set -euo pipefail
[ "${DISPOSABLE_MACHINE:-}" = yes ] || { echo "Only for a machine that can be thrown away: set DISPOSABLE_MACHINE=yes." >&2; exit 2; }
[ ! -e .env ] || { echo ".env exists. This is not a fresh machine." >&2; exit 2; }

app=app.rehearsal.test preview=app-preview.rehearsal.test address=203.0.113.10
work=$(mktemp -d) certs=$(mktemp -d)
step() { printf '\n== %s\n' "$1"; }
expect() { if [ "$2" = "$3" ]; then echo "ok    $1: $2"; else echo "FAIL  $1: $2, not $3"; exit 1; fi; }
dc() { docker compose --env-file .env -f docker-compose.yml -f deploy/compose.yml -f deploy/behind-proxy.yml "$@"; }
trap 'status=$?; [ $status -eq 0 ] || { dc ps --all; dc logs --tail 40 api proxy opensandbox docker-guard; } 2>&1 || true; exit $status' EXIT

step "Another project on the same server"
docker run -d --name neighbour -p 127.0.0.1:8088:80 caddy:2.11-alpine >/dev/null
neighbour() { docker inspect -f '{{.Id}} {{.State.StartedAt}} {{.RestartCount}}' neighbour; curl -s -o /dev/null -w '%{http_code}' --retry 10 --retry-delay 1 --retry-all-errors http://127.0.0.1:8088/; }
before=$(neighbour)

step "Settings and certificates"
node scripts/setup-env.mjs
password=$(openssl rand -hex 16) gate=$(openssl rand -hex 16)
hash=$(docker run --rm caddy:2.11-alpine caddy hash-password --plaintext "$gate")
bridge=$(ip -4 -o addr show dev docker0 | sed -n 's/.* inet \([0-9.]*\).*/\1/p')
set_to() { sed -i "/^$1=/d" .env && printf '%s=%s\n' "$1" "$2" >>.env; }
set_to APP_HOST "$app"; set_to PREVIEW_BASE_DOMAIN "$preview"
set_to TLS_CERT_DIR "$certs"; set_to APP_TLS "/certs/app.pem /certs/app.key"; set_to PREVIEW_TLS "/certs/preview.pem /certs/preview.key"
set_to GATE_USER reviewer; set_to GATE_PASSWORD_HASH "'$hash'"
set_to OPENSANDBOX_ENDPOINT_HOST "$bridge"; set_to OPENSANDBOX_PUBLISH_HOST "$bridge"; set_to PACKAGE_REGISTRY_URL "http://$bridge:4873"
set_to ANTHROPIC_API_KEY made-up-for-the-rehearsal; set_to ANTHROPIC_SPEND_LIMIT_USD 1; set_to WARM_SANDBOXES 1
chmod 600 .env
certificate() { openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=rehearsal" -addext "subjectAltName=DNS:$2" -keyout "$certs/$1.key" -out "$certs/$1.pem" 2>/dev/null; }
certificate app "$app"; certificate preview "*.$preview"
cat "$certs/app.pem" "$certs/preview.pem" >"$work/trusted.pem"
chmod 755 "$certs"; chmod 400 "$certs"/*; sudo chown 10001 "$certs"/*
printf '%s %s preflight.%s\n' "$address" "$app" "$preview" | sudo tee -a /etc/hosts >/dev/null

step "Images, preflight, start"
pnpm sandbox:build >"$work/build.log" 2>&1 && pnpm egress:build >>"$work/build.log" 2>&1 && dc build >>"$work/build.log" 2>&1 || { tail -40 "$work/build.log"; exit 1; }
sudo bash deploy/preflight.sh --behind-proxy --dns "$address"
dc up -d --wait --wait-timeout 240 2>&1 | tail -12

step "The password, then the administrator"
ask() { curl -s --cacert "$work/trusted.pem" --resolve "$app:18443:127.0.0.1" -H "origin: https://$app" -H 'content-type: application/json' "$@"; }
code() { ask -o /dev/null -w '%{http_code}' "$@"; }
expect "health without the password" "$(code "https://$app:18443/api/health")" 401
expect "health with it" "$(code -u "reviewer:$gate" "https://$app:18443/api/health")" 200
expect "chats without a sign-in" "$(code -u "reviewer:$gate" "https://$app:18443/api/chats")" 401
expect "a made-up preview" "$(curl -s -o /dev/null -w '%{http_code}' --cacert "$work/trusted.pem" --resolve "$(printf '0%.0s' {1..40}).$preview:18443:127.0.0.1" "https://$(printf '0%.0s' {1..40}).$preview:18443/")" 404
# A person types this password. Here a pseudo-terminal does.
PASSWORD="$password" python3 - <<'END'
import os, pty, sys
command = "docker compose --env-file .env -f docker-compose.yml -f deploy/compose.yml -f deploy/behind-proxy.yml exec api node scripts/create-admin.ts admin@rehearsal.test".split()
pid, terminal = pty.fork()
if pid == 0:
    os.execvp(command[0], command)
seen, answered = b"", 0
while True:
    try:
        data = os.read(terminal, 1024)
    except OSError:
        break
    if not data:
        break
    seen += data
    if seen.count(b"assword (at least") + seen.count(b"Repeat the password") > answered:
        answered += 1
        os.write(terminal, os.environ["PASSWORD"].encode() + b"\r")
status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
print(seen.decode(errors="replace").strip().splitlines()[-1])
sys.exit(status)
END
printf '{"email":"admin@rehearsal.test","password":"%s"}' "$password" >"$work/sign-in.json"
expect "sign-in" "$(code -u "reviewer:$gate" -c "$work/cookies" --data @"$work/sign-in.json" "https://$app:18443/api/session/sign-in")" 200
expect "the control center" "$(code -u "reviewer:$gate" -b "$work/cookies" "https://$app:18443/api/admin/limits")" 200

step "A sandbox, through the guard"
ready=0
for _ in $(seq 1 60); do
  ready=$(ask -u "reviewer:$gate" -b "$work/cookies" "https://$app:18443/api/admin/limits" | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log(JSON.parse(s).pool.destinations.reduce((sum,one)=>sum+one.ready,0))})")
  [ "$ready" -ge 1 ] && break
  sleep 2
done
expect "waiting sandboxes" "$ready" 1
dc logs docker-guard 2>&1 | grep -E 'refused|failed' && { echo "FAIL  the guard refused a call of the server"; exit 1; } || echo "ok    the guard refused nothing"

step "Published addresses"
docker ps --filter label=com.docker.compose.project=incorta-prod --format '{{.Ports}}' | grep -E '0\.0\.0\.0:|\[::\]:' && { echo "FAIL  a port is open on every address"; exit 1; } || echo "ok    nothing is published on every address"

step "Backup and a restore drill"
mkdir "$work/backups"
bash deploy/backup.sh incorta-prod "$work/backups" | tail -3
bash deploy/restore.sh incorta-prod "$(find "$work/backups" -mindepth 1 -maxdepth 1 -type d | head -1)" restore_drill | tail -3
dc up -d --wait >/dev/null 2>&1
expect "health after the backup" "$(code -u "reviewer:$gate" "https://$app:18443/api/health")" 200

step "Removal: this project only, data kept"
dc down 2>&1 | tail -2
docker ps -aq --filter label=incorta.docker-guard=incorta-prod | xargs -r docker rm -f >/dev/null
docker volume ls -q --filter label=incorta.docker-guard=incorta-prod | xargs -r docker volume rm >/dev/null
expect "containers left besides the other project" "$(docker ps -a --format '{{.Names}}' | grep -vc '^neighbour$' || true)" 0
expect "the database volume" "$(docker volume ls -q | grep -c '^incorta-prod_.*postgres')" 1
expect "the other project" "$(neighbour)" "$before"
echo; echo "The rehearsal passed."
