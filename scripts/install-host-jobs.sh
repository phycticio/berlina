#!/bin/bash
# Installs Berlina's host jobs on the server (run there; deploy.sh calls it). They write the status files the
# Server page reads (<control_dir>/status) and open no port.
#   macOS (server.platform macos-colima): launchd jobs from local/macos/*.plist, in ~/Library/LaunchAgents
#     (not berlina.colima: bin/berlina installs that one; a Mac set up by hand starts its Colima its own way)
#   Linux: systemd units from local/linux/ in /etc/systemd/system (needs root: run it with sudo)
# Copies local/*.py to <control_dir>/bin, fills each job's __NAMES__ from berlina.yaml (.config.env), and
# (re)loads a job only when it changed.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib/config.sh
config_need BERLINA_CONTROL
BIN="$BERLINA_CONTROL/bin"; AGENTS="$HOME/Library/LaunchAgents"
mkdir -p "$BIN" "$BERLINA_CONTROL/logs" "$BERLINA_CONTROL/status"
install -m 755 local/*.py "$BIN/"
JELLYFIN_STATUS=""
[ -n "$APP_CHARLIE_CONTROL" ] && JELLYFIN_STATUS="$APP_CHARLIE_CONTROL/jellyfin/status/status.json"
BACKUP_HOUR=""; BACKUP_MINUTE=""
if [[ ${BACKUP_TIME:-} =~ ^([0-9]{1,2}):([0-9]{2})$ ]]; then BACKUP_HOUR=$((10#${BASH_REMATCH[1]})); BACKUP_MINUTE=$((10#${BASH_REMATCH[2]})); fi
fill() {
  sed -e "s|__CONTROL__|$BERLINA_CONTROL|g" -e "s|__EXPECT__|$BERLINA_EXPECTED_VOLUMES|g" -e "s|__JELLYFIN_STATUS__|$JELLYFIN_STATUS|g" \
    -e "s|__BACKUP_TIME__|${BACKUP_TIME:-}|g" -e "s|__BACKUP_HOUR__|$BACKUP_HOUR|g" -e "s|__BACKUP_MINUTE__|$BACKUP_MINUTE|g" \
    -e "s|__CODE__|$BERLINA_ROOT|g" -e "s|__COLIMA_PROFILE__|${BERLINA_COLIMA_PROFILE:-default}|g" "$1"
}

if [ "${BERLINA_PLATFORM:-}" = linux ]; then
  [ "$(id -u)" = 0 ] || { echo "[jobs] systemd units need root: sudo bash scripts/install-host-jobs.sh" >&2; exit 1; }
  # The container (uid 1000) reads the status through a read-only mount; root writes it.
  chmod 755 "$BERLINA_CONTROL" "$BERLINA_CONTROL/status" "$BIN"
  changed=0
  for src in local/linux/*.service local/linux/*.timer; do
    unit=$(basename "$src")
    dest="/etc/systemd/system/$unit"
    # The daily backup only when berlina.yaml has backup.repository; switched off again when it goes.
    if [[ $unit == berlina-backup.* ]] && [ -z "${BACKUP_REPO:-}" ]; then
      if [ -f "$dest" ]; then systemctl disable --now "$unit" >/dev/null 2>&1 || true; rm -f "$dest"; changed=1; echo "[jobs] $unit removed"; fi
      continue
    fi
    new=$(fill "$src")
    if grep -q '__[A-Z_]*__' <<<"$new"; then echo "[jobs] $unit: a setting is missing" >&2; exit 1; fi
    if [ -f "$dest" ] && [ "$new" = "$(cat "$dest")" ]; then echo "[jobs] $unit unchanged"; continue; fi
    printf '%s\n' "$new" >"$dest"
    changed=1
    echo "[jobs] $unit installed"
  done
  if [ $changed = 1 ]; then
    systemctl daemon-reload
    for src in local/linux/*.service; do systemd-analyze verify "/etc/systemd/system/$(basename "$src")" 2>&1 | grep -v '^$' || true; done
  fi
  for t in local/linux/*.timer; do [ -f "/etc/systemd/system/$(basename "$t")" ] && systemctl enable --now "$(basename "$t")" >/dev/null; done
  # Refresh the status now with the new script (the timers keep their own schedule; the backup waits for its time).
  systemctl start --no-block berlina-host-status.service
  exit 0
fi

for src in local/macos/berlina.*.plist; do
  label=$(basename "$src" .plist)
  [ "$label" = berlina.colima ] && continue
  dest="$AGENTS/$label.plist"
  # The daily backup only when berlina.yaml has backup.repository; switched off again when it goes.
  if [ "$label" = berlina.backup ] && [ -z "${BACKUP_REPO:-}" ]; then
    if [ -f "$dest" ]; then launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true; rm -f "$dest"; echo "[jobs] $label removed"; fi
    continue
  fi
  # Before 2026-12-11 the jobs were es.mody.berlina.*: the old one goes when its new one comes.
  old="$AGENTS/es.mody.${label}.plist"
  if [ -f "$old" ]; then
    launchctl bootout "gui/$(id -u)/es.mody.$label" 2>/dev/null || true
    mv "$old" "$old.before-$(date +%Y%m%d%H%M%S)"
    echo "[jobs] es.mody.$label replaced by $label"
  fi
  new=$(fill "$src")
  # (its comment names the __NAMES__ too)
  if sed '/<!--/,/-->/d' <<<"$new" | grep -q '__[A-Z_]*__'; then echo "[jobs] $label: a setting is missing" >&2; exit 1; fi
  if [ -f "$dest" ] && [ "$new" = "$(cat "$dest")" ]; then
    echo "[jobs] $label unchanged"
    [ "$label" = berlina.backup ] || launchctl kickstart "gui/$(id -u)/$label" 2>/dev/null || true   # refresh now with the new script
    continue
  fi
  [ -f "$dest" ] && cp "$dest" "$dest.before-$(date +%Y%m%d%H%M%S)"
  printf '%s\n' "$new" >"$dest"
  plutil -lint "$dest" >/dev/null
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  launchctl bootstrap "gui/$(id -u)" "$dest"
  echo "[jobs] $label loaded"
done
