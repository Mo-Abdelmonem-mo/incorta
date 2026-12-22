#!/usr/bin/env bash
# Checks a server and its .env before the first start and before an upgrade. Changes nothing and
# prints no secret, only the names of settings.
#
#   bash deploy/preflight.sh [--env FILE] [--dns ADDRESS] [--behind-proxy]
#
#   --dns ADDRESS   what the names must resolve to, when that is not PUBLISH_ADDRESS: behind a
#                   provider's address translation the server does not hold its public address
#   --behind-proxy  for deploy/behind-proxy.yml: another web server holds 80 and 443. Needs --dns
#
# For an account with a Docker of its own (rootless), run it as root with that account's DOCKER_HOST.
#
# FAIL stops a start, or makes it unsafe. WARN is for the operator to judge. Exit status 1 on any FAIL.
set -euo pipefail

env_file=.env dns='' behind=false
while [ $# -gt 0 ]; do
  case $1 in
    --env) env_file=${2:?--env needs a file}; shift 2 ;;
    --dns) dns=${2:?--dns needs an address}; shift 2 ;;
    --behind-proxy) behind=true; shift ;;
    *) sed -n '5p' "$0" | sed 's/^# *//' >&2; exit 2 ;;
  esac
done

failures=0
ok() { echo "ok    $1"; }
warn() { echo "WARN  $1"; }
fail() { echo "FAIL  $1"; failures=$((failures + 1)); }
have() { command -v "$1" >/dev/null 2>&1; }
# One setting, by name. The file holds secrets: it is never sourced or printed.
setting() { sed -n "s/^$1=//p" "$env_file" | tail -n 1 | tr -d '\r' | sed "s/^[\"']//; s/[\"']\$//"; }
at_least() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n 1)" = "$2" ]; }

# --- The server ---
[ "$(uname -s)" = Linux ] || fail "This is not Linux."
[ "$(uname -m)" = x86_64 ] || fail "The images are pinned and tested for x86-64; this is $(uname -m)."
for tool in docker ip ss openssl curl getent; do have "$tool" || fail "$tool is not installed."; done
if have docker && docker info >/dev/null 2>&1; then
  compose=$(docker compose version --short 2>/dev/null || echo 0)
  if at_least "${compose#v}" 2.24.4; then ok "Docker $(docker version --format '{{.Server.Version}}'), Compose ${compose#v}"; else fail "Compose 2.24.4 or newer is needed (deploy/compose.yml uses !reset)."; fi
  for image in incorta-sandbox:local incorta-egress:local; do docker image inspect "$image" >/dev/null 2>&1 || warn "Image $image is not built yet."; done
else
  fail "Docker does not answer: is it running, and is this account in the docker group?"
fi
# An account's own Docker has its networks out of this server's sight, and its containers have other user ids here.
rootless=false key_owner=10001
if [[ $(docker info --format '{{.SecurityOptions}}' 2>/dev/null || true) == *name=rootless* ]]; then
  rootless=true socket=${DOCKER_HOST#unix://}
  account=$(stat -c %U "$socket")
  first=$(awk -F: -v account="$account" '$1 == account {print $2; exit}' /etc/subuid)
  key_owner=$((${first:-0} + 10000))
  ok "This Docker belongs to the account $account alone (rootless)."
  if [ "$(docker info --format '{{.CgroupDriver}} {{.MemoryLimit}} {{.CPUCfsQuota}} {{.PidsLimit}}')" = "systemd true true true" ]; then
    ok "It can limit the memory, processor time and processes of a container."
  else
    fail "It cannot limit the memory, processor time and processes of a container: delegate the controllers cpu, memory and pids to the account."
  fi
  [ "$(setting DOCKER_SOCKET)" = "$socket" ] || fail "DOCKER_SOCKET is not $socket, the socket of this Docker."
fi
memory=$(($(sed -n 's/^MemTotal: *\([0-9]*\) kB/\1/p' /proc/meminfo) / 1048576))
[ "$memory" -ge 9 ] || warn "$memory GiB of memory. The services may use about 6, and each sandbox 2 more."
disk=$(($(df --output=avail -k . | tail -n 1) / 1048576))
[ "$disk" -ge 40 ] || warn "$disk GiB of free disk space; 40 is the estimate."

# --- .env ---
if [ ! -r "$env_file" ]; then
  fail "$env_file cannot be read."
  exit 1
fi
[ "$(stat -c %a "$env_file")" = 600 ] || fail "$env_file must be readable by its owner only: chmod 600."
for name in POSTGRES_PASSWORD REDIS_PASSWORD OPENSANDBOX_API_KEY OBJECT_STORE_SECRET_KEY PACKAGE_REGISTRY_SECRET CREDENTIAL_MASTER_KEY; do
  value=$(setting "$name")
  case $value in
    '' | GENERATE_ME) fail "$name is not set. Run pnpm setup:env." ;;
    *) [ "${#value}" -ge 24 ] || fail "$name is too short for a generated secret." ;;
  esac
done
unset value
while IFS= read -r name; do fail "$name still holds a placeholder. Run pnpm setup:env."; done < <(sed -n 's/^\([A-Z0-9_]*\)=\(GENERATE_ME\|DETECT_ME\)\r\{0,1\}$/\1/p' "$env_file" | sort -u)
for name in ANTHROPIC_API_KEY OPENAI_API_KEY; do
  [ -z "$(setting "$name")" ] || warn "$name is in $env_file. Prefer the control center, which stores it encrypted."
done
[ "$(setting ANTHROPIC_SPEND_LIMIT_USD)" != 0 ] || [ "$(setting OPENAI_SPEND_LIMIT_USD)" != 0 ] || warn "Both spending limits are 0: no turn may run."

# --- Sandbox addresses ---
if $rootless; then
  # Published on this server's loopback, and reached by the containers at the account's own address (slirp4netns).
  bridge=10.0.2.100 endpoint=$(setting OPENSANDBOX_ENDPOINT_HOST)
  [ "$endpoint" = "$bridge" ] || fail "OPENSANDBOX_ENDPOINT_HOST is not $bridge, where containers of a rootless Docker reach published ports."
  [ "$(setting OPENSANDBOX_PUBLISH_HOST)" = 127.0.0.1 ] || fail "OPENSANDBOX_PUBLISH_HOST is not 127.0.0.1."
else
  bridge=$(ip -4 -o addr show dev docker0 2>/dev/null | sed -n 's/.* inet \([0-9.]*\).*/\1/p' | head -n 1)
  [ -n "$bridge" ] || fail "There is no docker0 address, where sandboxes are published."
  for name in OPENSANDBOX_ENDPOINT_HOST OPENSANDBOX_PUBLISH_HOST; do
    [ "$(setting "$name")" = "$bridge" ] || fail "$name is not the docker0 address (${bridge:-none})."
  done
fi
registry=$(setting PACKAGE_REGISTRY_URL)
if [ -z "$registry" ]; then
  warn "PACKAGE_REGISTRY_URL is empty: sandboxes cannot install packages."
elif [[ $registry != "http://$bridge:"* ]]; then
  fail "PACKAGE_REGISTRY_URL does not name the address containers reach (${bridge:-none})."
fi

# --- Published address ---
publish=$(setting PUBLISH_ADDRESS)
publish=${publish:-127.0.0.1}
public=$(ip -4 route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n 1)
if $behind; then
  [ -n "$dns" ] || fail "--behind-proxy needs --dns with the server's public address."
  front=$(setting FRONT_HTTPS_PORT) front=${front:-18443}
  if ss -Hltn "sport = :$front" 2>/dev/null | grep -q . && ! docker ps --quiet --filter label=com.docker.compose.project=incorta-prod --filter label=com.docker.compose.service=net 2>/dev/null | grep -q .; then
    fail "Port $front is already in use: set FRONT_HTTPS_PORT to a free one."
  else
    ok "Published on 127.0.0.1:$front only. The web server in front decides who may connect."
  fi
else case $publish in
  0.0.0.0 | *:*) fail "PUBLISH_ADDRESS must be one IPv4 address of this server, not every address or IPv6." ;;
  127.*) ok "Published on this server only: reach it through an SSH tunnel." ;;
  *)
    holder=$(ip -4 -o addr show | sed -n "s/^[0-9]*: *\([^ ]*\) .* inet ${publish//./\\.}\/.*/\1/p" | head -n 1)
    if [ -z "$holder" ]; then
      fail "No interface holds PUBLISH_ADDRESS $publish. Behind address translation use the server's private address."
    elif [ "$holder" != "$public" ]; then
      ok "Published on $holder, which is not the public interface ($public)."
    elif [ "$(id -u)" -eq 0 ] && have iptables && iptables -w -C DOCKER-USER -i "$public" -j INCORTA-PUBLIC 2>/dev/null; then
      ok "Published on the public interface $public, behind the address list of deploy/firewall.sh."
    else
      warn "Published on the public interface $public. Run deploy/firewall.sh first (seen only as root)."
    fi
    ;;
esac fi
if ! $behind && ! docker ps --quiet --filter label=com.docker.compose.project=incorta-prod --filter label=com.docker.compose.service=net 2>/dev/null | grep -q .; then
  for port in 80 443; do
    if ss -Hltn "sport = :$port" 2>/dev/null | awk '{print $4}' | grep -qE "^(0\.0\.0\.0|\*|\[::\]|${publish//./\\.}):$port\$"; then fail "Port $port is already in use on $publish."; fi
  done
fi

# --- The password before the application ---
if [ -z "$(setting GATE_USER)" ]; then fail "GATE_USER is not set: the proxy will not start."; fi
if ! grep -qE "^GATE_PASSWORD_HASH='\\\$2[aby]\\\$1[0-9]\\\$[./A-Za-z0-9]{53}'\$" "$env_file"; then
  fail "GATE_PASSWORD_HASH must be a bcrypt hash of cost 10 or more, in single quotes: Compose would replace parts of it otherwise."
else
  ok "The browser is asked for a password before the application."
fi

# --- Names ---
app=$(setting APP_HOST) preview=$(setting PREVIEW_BASE_DOMAIN)
if [ -z "$app" ] || [ -z "$preview" ]; then
  fail "APP_HOST and PREVIEW_BASE_DOMAIN must both be set."
else
  if [ "$preview" = preview.localhost ] && [ "$app" != localhost ]; then
    fail "PREVIEW_BASE_DOMAIN still holds the template's value: previews would open on the visitor's own machine."
  elif [[ ".${app,,}" == *".${preview,,}" || ".${preview,,}" == *".${app,,}" ]]; then
    fail "PREVIEW_BASE_DOMAIN is the application's host, or above or under it: the API will refuse to start."
  else
    ok "The previews have a name of their own beside the application."
  fi
  expected=${dns:-$publish}
  for name in "$app" "preflight.$preview"; do
    case $name in localhost | *.localhost) continue ;; esac
    [[ $name =~ ^[0-9.]+$ ]] && continue
    found=$(getent ahostsv4 "$name" | awk '{print $1}' | sort -u | tr '\n' ' ' || true)
    if [ "${found% }" = "$expected" ]; then ok "$name resolves to $expected."; else fail "$name resolves to '${found% }', not to $expected."; fi
    if getent ahostsv6 "$name" 2>/dev/null | awk '{print $1}' | grep -v '^::ffff:' | grep -q :; then warn "$name also has an IPv6 address, where nothing is published. Remove the AAAA record."; fi
  done
fi

# --- Certificates ---
directory=$(setting TLS_CERT_DIR) named=()
[ -d "$directory" ] || fail "TLS_CERT_DIR is not a directory."
certificate() { # setting, name the certificate must cover
  local value chain key left
  value=$(setting "$1")
  case $value in
    '') fail "$1 is not set."; return ;;
    internal) warn "$1 is 'internal': every browser must trust Caddy's own authority. For a tunnel or a rehearsal only."; return ;;
    *@*) if [ "$1" = PREVIEW_TLS ]; then fail "PREVIEW_TLS cannot be an e-mail address: a wildcard certificate needs files."; else warn "$1 is an e-mail address: the certificate authority must reach ports 80 and 443 from the internet, now and at each renewal."; fi; return ;;
  esac
  read -r chain key <<<"$value"
  if [[ $chain != /certs/* || ${key:-} != /certs/* ]]; then fail "$1 must be two files: /certs/<chain>.pem /certs/<key>.pem."; return; fi
  named+=("${chain#/certs/}" "${key#/certs/}")
  chain=$directory/${chain#/certs/} key=$directory/${key#/certs/}
  if [ ! -r "$chain" ]; then fail "$1: the certificate file is missing or not readable by this account."; return; fi
  if ! openssl x509 -in "$chain" -noout -checkend 0 >/dev/null 2>&1; then
    fail "$1: the certificate has expired or is not one."
  elif ! openssl x509 -in "$chain" -noout -checkend $((14 * 86400)) >/dev/null; then
    warn "$1: the certificate has less than 14 days left."
  fi
  left=$(openssl x509 -in "$chain" -noout -checkhost "$2" 2>/dev/null || true)
  [[ $left != *"does match"* ]] && fail "$1: the certificate does not cover $2."
  if [ ! -f "$key" ]; then
    fail "$1: the key file is missing."
  else
    if [ ! -r "$key" ]; then
      warn "$1: the key cannot be read by this account, so it was not compared with the certificate. Run as root."
    elif [ "$(openssl x509 -in "$chain" -noout -pubkey | sha256sum)" != "$(openssl pkey -in "$key" -pubout 2>/dev/null | sha256sum)" ]; then
      fail "$1: the key does not belong to the certificate."
    fi
    case $(stat -c '%u %a' "$key") in
      "$key_owner 400" | "$key_owner 600") ;;
      *) fail "$1: the key must belong to user id $key_owner with mode 400 or 600." ;;
    esac
  fi
}
if [ -n "$app" ] && [ -n "$preview" ] && [ -d "$directory" ]; then
  certificate APP_TLS "$app"
  certificate PREVIEW_TLS "preflight.$preview"
  while IFS= read -r file; do
    for name in "${named[@]}"; do [ "$file" != "$name" ] || continue 2; done
    fail "TLS_CERT_DIR holds $file, which no setting names. The whole directory is visible to the proxy."
  done < <(find "$directory" -mindepth 1 -printf '%P\n')
fi

# --- The stack ---
if have docker && ! API_ENV_FILE=$(realpath "$env_file") docker compose --env-file "$env_file" -f docker-compose.yml -f deploy/compose.yml config --quiet >/dev/null 2>&1; then
  fail "The Compose files do not resolve with this $env_file (run from the repository root)."
fi

if [ "$failures" -eq 0 ]; then echo "Ready, apart from the warnings above."; else echo "$failures problem(s) to fix first."; exit 1; fi
