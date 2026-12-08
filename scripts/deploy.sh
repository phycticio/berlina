#!/bin/bash
# Run on the Mac: turns berlina.yaml into compose.override.yaml, Authelia's configuration and .config.env, copies the project to the
# server (server.ssh, server.project_dir), builds the image there and restarts Berlina.
# The build runs the type checks and tests; a failure stops the deploy before anything restarts.
#   bash scripts/deploy.sh
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/config.mjs
. scripts/lib/config.sh
config_need BERLINA_SSH BERLINA_DIR

# Authelia reads its configuration only at start, and the file is mounted, so a changed file needs a restart.
# Its login sessions are kept in memory: a restart signs people out of the apps behind Berlina's login
# (not out of Berlina itself, which keeps its own sessions).
conf_before=$(ssh "$BERLINA_SSH" "shasum '$BERLINA_DIR/authelia/generated/configuration.yml' 2>/dev/null | cut -c1-40" || true)

rsync -a --delete \
  --exclude .git --exclude node_modules --exclude dist --exclude .env --exclude '*.before-*' \
  --exclude ssl/ --exclude '*.pem' --exclude '*.key' \
  ./ "$BERLINA_SSH:$BERLINA_DIR/"

ssh "$BERLINA_SSH" "export PATH=/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:\$PATH
  set -e; cd '$BERLINA_DIR'
  if [ '$BERLINA_PLATFORM' = linux ]; then sudo bash scripts/install-host-jobs.sh; else bash scripts/install-host-jobs.sh; fi
  # Photo preview cache (previews.dir in berlina.yaml); it is on a drive that must be there for this to work.
  if [ -n '$BERLINA_PREVIEW_DIR' ]; then mkdir -p '$BERLINA_PREVIEW_DIR'; fi
  docker compose build app
  # Authelia runs as uid 1000; its volumes must belong to that uid (needed once, harmless after).
  docker compose create --no-recreate >/dev/null 2>&1 || true
  for v in authelia_data authelia_notify; do docker run --rm -v berlina_\$v:/d alpine chown 1000:1000 /d; done
  docker compose up -d
  if [ \"\$(shasum authelia/generated/configuration.yml | cut -c1-40)\" != '$conf_before' ]; then
    echo '[authelia] configuration changed: restarting it'
    docker compose restart authelia
  fi
  docker compose ps"
