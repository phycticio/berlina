#!/bin/bash
# Installs Berlina's launchd jobs on the server (run there; deploy.sh calls it).
# Copies local/*.py to <control_dir>/bin, fills each plist's __NAMES__ from berlina.yaml (.config.env), and
# (re)loads a job only when its plist changed.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib/config.sh
config_need BERLINA_CONTROL
BIN="$BERLINA_CONTROL/bin"; AGENTS="$HOME/Library/LaunchAgents"
mkdir -p "$BIN" "$BERLINA_CONTROL/logs" "$BERLINA_CONTROL/status"
install -m 755 local/*.py "$BIN/"
JELLYFIN_STATUS=""
[ -n "$APP_CHARLIE_CONTROL" ] && JELLYFIN_STATUS="$APP_CHARLIE_CONTROL/jellyfin/status/status.json"

for src in local/*.plist; do
  label=$(basename "$src" .plist)
  dest="$AGENTS/$label.plist"
  new=$(sed -e "s|__CONTROL__|$BERLINA_CONTROL|g" -e "s|__EXPECT__|$BERLINA_EXPECTED_VOLUMES|g" \
            -e "s|__JELLYFIN_STATUS__|$JELLYFIN_STATUS|g" "$src")
  if grep -q '__[A-Z_]*__</string>' <<<"$new"; then echo "[jobs] $label: a setting is missing" >&2; exit 1; fi
  if [ -f "$dest" ] && [ "$new" = "$(cat "$dest")" ]; then
    echo "[jobs] $label unchanged"
    launchctl kickstart "gui/$(id -u)/$label" 2>/dev/null || true   # refresh now with the new script
    continue
  fi
  [ -f "$dest" ] && cp "$dest" "$dest.before-$(date +%Y%m%d%H%M%S)"
  printf '%s\n' "$new" >"$dest"
  plutil -lint "$dest" >/dev/null
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$dest"
  echo "[jobs] $label loaded"
done
