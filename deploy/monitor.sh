#!/usr/bin/env bash
# Checks a running deployment and says only what is wrong. Exit status 1 when something is.
#
#   bash deploy/monitor.sh [--env FILE] [--backups DIRECTORY]
#
# For cron, which mails whatever a job prints, or a systemd timer with OnFailure=. A monitor on
# the server cannot report that the server is down: poll the address from outside as well.
#
# Limits: no answer at the address for two minutes, or one without a password; a file system above
# 80 %; a served certificate with less than 14 days left; the last backup older than 24 hours; a
# service that is missing or unhealthy.
# A certificate from a private authority: name its root in CURL_CA_BUNDLE.
set -euo pipefail

env_file=.env backups='' project=${COMPOSE_PROJECT_NAME:-incorta-prod}
while [ $# -gt 0 ]; do
  case $1 in
    --env) env_file=${2:?--env needs a file}; shift 2 ;;
    --backups) backups=${2:?--backups needs a directory}; shift 2 ;;
    *) sed -n '4p' "$0" | sed 's/^# *//' >&2; exit 2 ;;
  esac
done

problems=0
problem() { echo "PROBLEM: $1"; problems=$((problems + 1)); }
# One setting, by name. The file holds secrets: it is never sourced or printed.
setting() { sed -n "s/^$1=//p" "$env_file" | tail -n 1 | tr -d '\r' | sed "s/^[\"']//; s/[\"']\$//"; }

[ -r "$env_file" ] || { echo "Cannot read $env_file." >&2; exit 2; }
app=$(setting APP_HOST) preview=$(setting PREVIEW_BASE_DOMAIN) address=$(setting PUBLISH_ADDRESS)
address=${address:-127.0.0.1}
[ -n "$app" ] || { echo "APP_HOST is not set in $env_file." >&2; exit 2; }

# Asked at the published address, so that neither DNS nor a tunnel is part of the check. Without the
# password the right answer is 401. Whether the API is well is asked of its container, below.
healthy=false status=000
for attempt in 1 2 3 4 5 6 7 8 9; do
  status=$(curl --silent --output /dev/null --max-time 10 --resolve "$app:443:$address" --write-out '%{http_code}' "https://$app/api/health") || true
  if [ "$status" = 401 ]; then healthy=true; break; fi
  if [ "$attempt" -lt 9 ]; then sleep "${MONITOR_RETRY_SECONDS:-15}"; fi
done
if [ "$status" = 200 ]; then problem "the application answers without the password."
elif ! $healthy; then problem "the application's address has not answered 401 for two minutes (last: $status)."; fi

for service in net proxy api postgres redis objectstore docker-guard opensandbox registry; do
  state=$(docker ps --all --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$service" --filter 'label=com.docker.compose.oneoff=False' --format '{{.Status}}')
  case $state in
    '') problem "service $service does not exist." ;;
    *unhealthy*) problem "service $service is unhealthy." ;;
    Up*) ;;
    *) problem "service $service is not running." ;;
  esac
done

docker_root=$(docker info --format '{{.DockerRootDir}}')
while read -r use mount; do
  if [ "${use%\%}" -gt 80 ]; then problem "$mount is $use full."; fi
done < <(df --output=pcent,target / "$docker_root" ${backups:+"$backups"} 2>/dev/null | tail -n +2 | sort -u)

# What the proxy serves, not the file: a renewed file counts only after the proxy was restarted.
certificate() {
  local served
  served=$(openssl s_client -connect "$address:443" -servername "$1" </dev/null 2>/dev/null | openssl x509 2>/dev/null) || { problem "no certificate is served for $2."; return; }
  openssl x509 -noout -checkend $((14 * 86400)) <<<"$served" >/dev/null || problem "the certificate for $2 has less than 14 days left."
}
certificate "$app" "$app"
if [ -n "$preview" ]; then certificate "monitor.$preview" "*.$preview"; fi

if [ -n "$backups" ]; then
  # backup.sh writes the checksums last: a directory without them is an unfinished backup.
  [ -n "$(find "$backups" -mindepth 2 -maxdepth 2 -name SHA256SUMS -mmin -1440 2>/dev/null | head -n 1)" ] || problem "no complete backup from the last 24 hours in $backups."
fi

[ "$problems" -eq 0 ]
