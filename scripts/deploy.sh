#!/bin/bash
# Run on this Mac: copies the project to home.local, builds the image there and restarts Berlina.
# The build runs the type checks and tests; a failure stops the deploy before anything restarts.
#   bash scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
REMOTE=home.local
DIR=/Volumes/Extreme/berlina.mody.es

rsync -a --delete \
  --exclude .git --exclude node_modules --exclude dist --exclude .env --exclude '*.before-*' \
  ./ "$REMOTE:$DIR/"

ssh "$REMOTE" "export PATH=/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:\$PATH
  set -e; cd $DIR
  bash scripts/install-host-jobs.sh
  # Photo preview cache (compose.yaml). This script runs from the Extreme SSD, so the drive is there.
  mkdir -p /Volumes/Extreme/.berlina-previews
  docker compose build app
  # Authelia runs as uid 1000; its volumes must belong to that uid (needed once, harmless after).
  docker compose create --no-recreate >/dev/null 2>&1 || true
  for v in authelia_data authelia_notify; do docker run --rm -v berlina_\$v:/d alpine chown 1000:1000 /d; done
  docker compose up -d
  docker compose ps"
