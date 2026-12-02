#!/bin/bash
# Installs Berlina's launchd jobs on home.local (run on the server; deploy.sh calls it).
# Copies local/*.py to ~/berlina-control/bin and (re)loads a job only when its plist changed.
set -euo pipefail
cd "$(dirname "$0")/.."
BIN="$HOME/berlina-control/bin"; AGENTS="$HOME/Library/LaunchAgents"
mkdir -p "$BIN" "$HOME/berlina-control/logs" "$HOME/berlina-control/status"
install -m 755 local/*.py "$BIN/"

for src in local/*.plist; do
  label=$(basename "$src" .plist)
  dest="$AGENTS/$label.plist"
  new=$(sed "s|__HOME__|$HOME|g" "$src")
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
