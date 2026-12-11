#!/bin/bash
# Immich's database back from a snapshot (after Berlina has started): replaces what is there. As Immich's own restore
# steps say (docs/administration/backup-and-restore.md), the dump goes into a database Immich has never used: Immich
# is stopped, its database made again, empty, the dump loaded in one transaction, and Immich started.
#   bash restore.sh DIR     reads DIR/immich.sql.gz
set -euo pipefail
[ -s "$1/immich.sql.gz" ] || { echo "Immich: no database dump in $1"; exit 0; }
docker stop berlina_immich >/dev/null
psql() { docker exec -i berlina_immich_postgres psql --quiet --username=immich "$@"; }
psql --dbname=postgres --set ON_ERROR_STOP=on -c 'DROP DATABASE IF EXISTS immich WITH (FORCE)' -c 'CREATE DATABASE immich' >/dev/null </dev/null
gunzip -c "$1/immich.sql.gz" \
  | sed "s/SELECT pg_catalog.set_config('search_path', '', false);/SELECT pg_catalog.set_config('search_path', 'public, pg_catalog', true);/g" \
  | psql --dbname=immich --single-transaction --set ON_ERROR_STOP=on >/dev/null
docker start berlina_immich >/dev/null
echo "Immich: database restored"
