#!/bin/bash
# Charlie's database back from a snapshot (after Berlina has started): replaces what is there.
#   bash restore.sh DIR     reads DIR/mongo.archive.gz
set -euo pipefail
[ -s "$1/mongo.archive.gz" ] || { echo "Charlie: no database dump in $1"; exit 0; }
docker exec -i berlina_charlie_mongodb mongorestore --quiet --archive --gzip --drop --nsInclude 'LibreChat.*' <"$1/mongo.archive.gz"
docker restart berlina_charlie >/dev/null   # LibreChat keeps some of it in memory
echo "Charlie: database restored"
