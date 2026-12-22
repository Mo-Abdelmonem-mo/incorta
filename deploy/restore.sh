#!/usr/bin/env bash
# Restores a backup made by deploy/backup.sh.
#
#   bash deploy/restore.sh <compose project> <backup directory> <database>
#
# With a database name other than `incorta` this is a drill: the dump is restored into a new
# database of that name and nothing else changes. Drop it afterwards.
#
# With `incorta` it is the real thing, and refuses to run while the API does. The current
# database is not deleted but renamed to incorta_before_<time>. The objects are written into the
# store's volume over what is there. Before the API is started again, CREDENTIAL_MASTER_KEY in
# .env must be the one that was in use when the backup was made: it is not in the backup.
set -euo pipefail

[ $# -eq 3 ] || { echo "Usage: $0 <compose project> <backup directory> <database>" >&2; exit 2; }
project=$1 backup=$2 database=$3
[[ $database =~ ^[a-z_][a-z0-9_]{0,40}$ ]] || { echo "Not a usable database name." >&2; exit 2; }

containers() { docker ps --quiet "${@:2}" --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1"; }
single() {
  local id
  id=$(containers "$@")
  [ -n "$id" ] && [ "$(wc -l <<<"$id")" -eq 1 ] || { echo "Project $project has no single '$1' container." >&2; return 1; }
  echo "$id"
}

(cd "$backup" && sha256sum --check --quiet SHA256SUMS)
postgres=$(single postgres)
sql() { docker exec "$postgres" psql -q -v ON_ERROR_STOP=1 -U incorta -d postgres -c "$1"; }
load() {
  docker exec "$postgres" createdb -U incorta "$1"
  docker exec -i "$postgres" pg_restore -U incorta -d "$1" --exit-on-error --single-transaction <"$backup/database.dump"
}

if [ "$database" != incorta ]; then
  load "$database"
  echo "Restored into the database $database only. Objects were not touched."
  exit 0
fi

[ -z "$(containers api)" ] || { echo "Stop the API first." >&2; exit 1; }
store=$(single objectstore --all)
now=$(date -u +%Y%m%d%H%M%S)
# Loaded completely before anything in use is touched.
load "incorta_restore_$now"
docker stop --time 30 "$store" >/dev/null
docker run --rm -i --network none --volumes-from "$store" --entrypoint tar "$(docker inspect --format '{{.Image}}' "$postgres")" -C /data -xpf - <"$backup/objects.tar"
sql "alter database incorta rename to incorta_before_$now"
sql "alter database incorta_restore_$now rename to incorta"
docker start "$store" >/dev/null
echo "Restored. The previous database is kept as incorta_before_$now. Check CREDENTIAL_MASTER_KEY, then start the API."
