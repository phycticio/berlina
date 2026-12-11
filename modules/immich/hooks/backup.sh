#!/bin/bash
# Immich's database into a Berlina snapshot: a dump (consistent while Immich runs), not Postgres's files. The photos
# and videos are on their drive (add it to backup.drives) or in the immich_library volume (backed up with the rest).
#   bash backup.sh DIR      writes DIR/immich.sql.gz
set -euo pipefail
docker exec berlina_immich_postgres pg_dump --clean --if-exists --username=immich --dbname=immich </dev/null | gzip >"$1/immich.sql.gz"
echo "Immich: database dump ($(du -h "$1/immich.sql.gz" | cut -f1))"
