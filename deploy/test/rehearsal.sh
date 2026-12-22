#!/usr/bin/env bash
# Runs the deployment of docs/DEPLOYMENT.md once, behind another web server, on a machine that can be thrown away:
# settings, certificates, preflight, images, start, administrator, sign-in, a waiting sandbox, backup, removal.
# A container that belongs to nobody here stands for another project on the server and must not notice.
#
#   DISPOSABLE_MACHINE=yes bash deploy/test/rehearsal.sh      after `pnpm install`, from the repository root
#
# After deploy/test/rootless-machine.sh both projects have an account and a Docker of their own. Then it also checks what
# keeps them apart, and puts the application behind the web server that already serves the other project.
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

rootless=false owner=10001
theirs() { docker "$@"; }
if [[ $(docker info --format '{{.SecurityOptions}}') == *name=rootless* ]]; then
  rootless=true
  other=/run/user/$(id -u other)/docker.sock
  theirs() { (cd / && sudo -u other env HOME=/home/other DOCKER_HOST="unix://$other" docker "$@"); }
  owner=$(($(awk -F: -v account="$(id -un)" '$1 == account {print $2; exit}' /etc/subuid) + 10000))
fi
# What this server itself listens on and filters, which nothing here may change.
server_rules() { sudo iptables-save | grep -v '^[#:]'; cat /proc/sys/net/ipv4/ip_forward; systemctl is-enabled docker.service docker.socket containerd.service || true; }

step "Another project on the same server"
theirs run -d --name neighbour -p 127.0.0.1:8088:80 caddy:2.11-alpine >/dev/null
neighbour() { theirs inspect -f '{{.Id}} {{.State.StartedAt}} {{.RestartCount}}' neighbour; curl -s -o /dev/null -w '%{http_code}' --retry 10 --retry-delay 1 --retry-all-errors http://127.0.0.1:8088/; }
before=$(neighbour)
if $rootless; then rules=$(server_rules); fi

step "Settings and certificates"
node scripts/setup-env.mjs
password=$(openssl rand -hex 16) gate=$(openssl rand -hex 16)
hash=$(docker run --rm caddy:2.11-alpine caddy hash-password --plaintext "$gate")
if $rootless; then bridge=10.0.2.100 publish=127.0.0.1; else bridge=$(ip -4 -o addr show dev docker0 | sed -n 's/.* inet \([0-9.]*\).*/\1/p'); publish=$bridge; fi
set_to() { sed -i "/^$1=/d" .env && printf '%s=%s\n' "$1" "$2" >>.env; }
set_to APP_HOST "$app"; set_to PREVIEW_BASE_DOMAIN "$preview"
set_to TLS_CERT_DIR "$certs"; set_to APP_TLS "/certs/app.pem /certs/app.key"; set_to PREVIEW_TLS "/certs/preview.pem /certs/preview.key"
set_to GATE_USER reviewer; set_to GATE_PASSWORD_HASH "'$hash'"
set_to OPENSANDBOX_ENDPOINT_HOST "$bridge"; set_to OPENSANDBOX_PUBLISH_HOST "$publish"; set_to PACKAGE_REGISTRY_URL "http://$bridge:4873"
set_to ANTHROPIC_API_KEY made-up-for-the-rehearsal; set_to ANTHROPIC_SPEND_LIMIT_USD 1; set_to WARM_SANDBOXES 1
if $rootless; then
  set_to DOCKER_SOCKET "${DOCKER_HOST#unix://}"
  # The address from which this server's own connections reach a container.
  docker run -d --rm --name seen -p 127.0.0.1:18444:80 caddy:2.11-alpine caddy respond --listen :80 --body '{http.request.remote.host}' >/dev/null
  seen=$(curl -s --retry 10 --retry-delay 1 --retry-all-errors http://127.0.0.1:18444/); docker rm -f seen >/dev/null
  echo "A container sees this server as $seen"
  set_to FRONT_PROXY "$seen/32"
fi
chmod 600 .env
certificate() { openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj "/CN=rehearsal" -addext "subjectAltName=DNS:$2" -keyout "$certs/$1.key" -out "$certs/$1.pem" 2>/dev/null; }
certificate app "$app"; certificate preview "*.$preview"
cat "$certs/app.pem" "$certs/preview.pem" >"$work/trusted.pem"
chmod 755 "$certs"; chmod 400 "$certs"/*; sudo chown "$owner" "$certs"/*
printf '%s %s preflight.%s\n' "$address" "$app" "$preview" | sudo tee -a /etc/hosts >/dev/null

step "Images, preflight, start"
pnpm sandbox:build >"$work/build.log" 2>&1 && pnpm egress:build >>"$work/build.log" 2>&1 && dc build >>"$work/build.log" 2>&1 || { tail -40 "$work/build.log"; exit 1; }
sudo env DOCKER_HOST="${DOCKER_HOST:-unix:///var/run/docker.sock}" bash deploy/preflight.sh --behind-proxy --dns "$address"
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

if $rootless; then
  step "What keeps the two projects apart"
  apart=true
  denied() { if "${@:2}" >/dev/null 2>&1; then echo "FAIL  $1"; apart=false; else echo "ok    not possible: $1"; fi; }
  denied "this account uses the other project's Docker" env DOCKER_HOST="unix://$other" docker ps
  denied "this account reads the other project's files" cat /home/other/secret.txt
  # The most a container of this account can be given: every right, and the server's whole file system.
  most() { docker run --rm --privileged --pid host --network host -v /:/server --entrypoint sh caddy:2.11-alpine -c "$1"; }
  most 'test -d /server/home/other' && echo "ok    the check looks at the right place"
  denied "a container with every right reads the other project's files" most 'cat /server/home/other/secret.txt'
  denied "a container with every right lists the other project's volumes" most 'ls /server/home/other/.local/share/docker/volumes'
  socket_answers() { docker run --rm --privileged -v /:/server --user 0 --entrypoint node incorta-sandbox:local -e 'require("http").get({ socketPath: process.argv[1], path: "/_ping" }, (r) => r.pipe(process.stdout)).on("error", (e) => { console.error(e.code); process.exit(1); })' "/server$1"; }
  expect "a container with every right opens this account's own Docker socket" "$(socket_answers "${DOCKER_HOST#unix://}")" OK
  denied "a container with every right opens the other project's Docker socket" socket_answers "$other"
  denied "a container with every right reads the directory of the server's root" most 'ls /server/root'
  denied "a container with every right changes a file of the server" most 'touch /server/usr/changed || touch /server/var/changed'
  # A rootless Docker sees a copy of /etc that it may write to. The server's own must not change.
  most 'touch /server/etc/changed' || true
  denied "such a container changes the server's own /etc" test -e /etc/changed
  for from in 10.0.2.2 10.0.2.100 172.17.0.1 "$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')"; do
    denied "a container reaches the other project's local port at $from" docker run --rm caddy:2.11-alpine wget -q -T 3 -O - "http://$from:8088/"
  done
  denied "the sandbox server reaches it" dc exec -T opensandbox python -c "import urllib.request; urllib.request.urlopen('http://10.0.2.2:8088/', timeout=3)"
  $apart || exit 1
  expect "containers this account sees of the other project" "$(docker ps -a --format '{{.Names}}' | grep -c neighbour || true)" 0
  expect "containers the other project sees of this one" "$(theirs ps -a --format '{{.Names}}' | grep -vc '^neighbour$' || true)" 0
  if ! curl -s -o /dev/null -m 3 http://127.0.0.1:8088/; then echo "FAIL  the other project does not answer"; exit 1; fi
  echo "note  a process of this account outside a container can open the other project's local port, as any account of the server can"
  sandbox=$(docker ps -q --filter label=incorta.docker-guard=incorta-prod | xargs docker inspect -f '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.PidsLimit}} {{.HostConfig.Privileged}} {{.Id}}' | sort -rn | head -1)
  echo "The sandbox: $(cut -d' ' -f1-4 <<<"$sandbox") (memory, processor, processes, privileged)"
  id=${sandbox##* }
  scope=$(cat /proc/"$(docker inspect -f '{{.State.Pid}}' "$id")"/cgroup | cut -d: -f3)
  expect "its memory limit in the kernel" "$(cat "/sys/fs/cgroup$scope/memory.max")" "$(cut -d' ' -f1 <<<"$sandbox")"
  case $scope in "/user.slice/user-$(id -u).slice/"*) echo "ok    it is inside the limit of the account: $(cat "/sys/fs/cgroup/user.slice/user-$(id -u).slice/memory.max") bytes" ;; *) echo "FAIL  outside the account: $scope"; exit 1 ;; esac

  step "Behind the web server that serves the other project, without a pause for it"
  front=$(mktemp -d); mkdir "$front/sites"
  docker create --name binary caddy:2.11-alpine >/dev/null; docker cp -q binary:/usr/bin/caddy "$front/caddy"; docker rm binary >/dev/null
  printf '{\n\tskip_install_trust\n}\nneighbour.rehearsal.test {\n\ttls internal\n\treverse_proxy 127.0.0.1:8088\n}\nimport %s/sites/*.caddy\n' "$front" >"$front/Caddyfile"
  sudo env HOME="$front" "$front/caddy" start --config "$front/Caddyfile" >"$work/front.log" 2>&1 || { cat "$work/front.log"; exit 1; }
  their_page() { curl -sk -o /dev/null -m 5 -w '%{http_code}\n' --resolve neighbour.rehearsal.test:443:127.0.0.1 https://neighbour.rehearsal.test/; }
  for _ in $(seq 1 20); do [ "$(their_page || true)" = 200 ] && break; sleep 0.5; done
  (while [ ! -e "$work/enough" ]; do their_page || echo failed; done >"$work/answers") & watching=$!
  site() { # the site of docs/DEPLOYMENT.md, section 3
    printf '(incorta) {\n\treverse_proxy https://127.0.0.1:18443 {\n\t\theader_up Host {host}\n\t\tflush_interval -1\n\t\ttransport http {\n\t\t\ttls_server_name {host}\n\t\t\ttls_trust_pool file %s\n\t\t}\n\t}\n}\n' "$work/trusted.pem"
    printf '%s {\n\ttls %s %s\n\timport incorta\n}\n' "$app" "$certs/app.pem" "$certs/app.key" "*.$preview" "$certs/preview.pem" "$certs/preview.key"
  }
  reload() { sudo "$front/caddy" validate --config "$front/Caddyfile" >"$work/front.log" 2>&1 && sudo "$front/caddy" reload --config "$front/Caddyfile" >>"$work/front.log" 2>&1 || { cat "$work/front.log"; exit 1; }; }
  through() { curl -s -o /dev/null -m 10 -w '%{http_code}' --cacert "$work/trusted.pem" --resolve "$app:443:127.0.0.1" "$@" "https://$app/api/health" || true; }
  site >"$front/sites/incorta.caddy"; reload; sleep 1
  expect "through it, without the password" "$(through)" 401
  expect "through it, with the password" "$(through -u "reviewer:$gate")" 200
  rm "$front/sites/incorta.caddy"; reload; sleep 1
  expect "after the site is taken out again" "$(through -u "reviewer:$gate")" 000
  touch "$work/enough"; wait "$watching"
  expect "answers of the other project other than 200, of $(wc -l <"$work/answers")" "$(grep -vc '^200$' "$work/answers" || true)" 0
  sudo "$front/caddy" stop >/dev/null 2>&1
fi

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
if $rootless; then
  if [ "$(server_rules)" = "$rules" ]; then echo "ok    the server's packet filter, forwarding and services are as they were"; else echo "FAIL  the server's own rules changed"; diff <(echo "$rules") <(server_rules); exit 1; fi
fi
echo; echo "The rehearsal passed."
