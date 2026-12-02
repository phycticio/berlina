#!/bin/bash
# Run on the Mac: turns berlina.yaml into compose.override.yaml and .config.env, copies the project to the
# server (server.ssh, server.project_dir), builds the image there and restarts Berlina.
# The build runs the type checks and tests; a failure stops the deploy before anything restarts.
#   bash scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/config.mjs
. scripts/lib/config.sh
config_need BERLINA_SSH BERLINA_DIR

rsync -a --delete \
  --exclude .git --exclude node_modules --exclude dist --exclude .env --exclude '*.before-*' \
  ./ "$BERLINA_SSH:$BERLINA_DIR/"

ssh "$BERLINA_SSH" "export PATH=/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:\$PATH
  set -e; cd '$BERLINA_DIR'
  bash scripts/install-host-jobs.sh
  # Photo preview cache (previews.dir in berlina.yaml); it is on a drive that must be there for this to work.
  if [ -n '$BERLINA_PREVIEW_DIR' ]; then mkdir -p '$BERLINA_PREVIEW_DIR'; fi
  docker compose build app
  # Authelia runs as uid 1000; its volumes must belong to that uid (needed once, harmless after).
  docker compose create --no-recreate >/dev/null 2>&1 || true
  for v in authelia_data authelia_notify; do docker run --rm -v berlina_\$v:/d alpine chown 1000:1000 /d; done
  docker compose up -d
  docker compose ps"
