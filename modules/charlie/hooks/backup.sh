#!/bin/bash
# Charlie's database into a Berlina snapshot: a dump (consistent while LibreChat runs), not MongoDB's files.
#   bash backup.sh DIR      writes DIR/mongo.archive.gz
set -euo pipefail
docker exec berlina_charlie_mongodb mongodump --quiet --archive --gzip --db LibreChat </dev/null >"$1/mongo.archive.gz"
echo "Charlie: database dump ($(du -h "$1/mongo.archive.gz" | cut -f1))"
