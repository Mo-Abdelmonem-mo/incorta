#!/usr/bin/env bash
# Backs up PostgreSQL and the object store of one Compose project, both from the same moment.
#
#   bash deploy/backup.sh <compose project> <directory for backups>
#   bash deploy/backup.sh incorta-prod /srv/backups
#
# The API and the object store are stopped while it runs, because rows in the database name
# objects in the store. Running turns end: pause them first (Limits & Security).
#
# It needs, reads and prints no password: the database is asked over its own local socket and
# the objects are read from their volume. NOT in the backup, on purpose: CREDENTIAL_MASTER_KEY.
# The dump holds the provider keys encrypted with it. Keep the key somewhere else; whoever has
# both has the provider keys. The backup holds users' conversations: encrypt it before it
# leaves the server.
set -euo pipefail
umask 077

[ $# -eq 2 ] || { echo "Usage: $0 <compose project> <directory for backups>" >&2; exit 2; }
project=$1

container() {
  local id
  id=$(docker ps --quiet --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1")
  [ -n "$id" ] && [ "$(wc -l <<<"$id")" -eq 1 ] || { echo "Project $project has no single running '$1' container." >&2; return 1; }
  echo "$id"
}

postgres=$(container postgres)
store=$(container objectstore)
api=$(container api)
image=$(docker inspect --format '{{.Image}}' "$postgres")

target=$2/$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p "$2"
mkdir "$target"

resume() { docker start "$store" "$api" >/dev/null || { echo "START THE API AND THE OBJECT STORE BY HAND" >&2; exit 1; }; }
trap resume EXIT
docker stop --time 30 "$api" "$store" >/dev/null

docker exec "$postgres" pg_dump -U incorta -Fc incorta >"$target/database.dump"
docker run --rm --network none --read-only --volumes-from "$store:ro" --entrypoint tar "$image" -C /data -cf - . >"$target/objects.tar"

# A dump that cannot be listed is not a backup.
docker exec -i "$postgres" pg_restore --list <"$target/database.dump" >/dev/null
tar -tf - <"$target/objects.tar" >/dev/null
(cd "$target" && sha256sum database.dump objects.tar >SHA256SUMS)
echo "Written: $target. Keep CREDENTIAL_MASTER_KEY apart from it."
