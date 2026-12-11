#!/bin/bash
# Berlina on a Mac: starts Berlina's Colima at login (launchd job berlina.colima, local/macos/berlina.colima.plist).
# Waits for the drives it shares to be mounted first: started before them, the containers would see empty folders.
# After 10 minutes it starts anyway, so Berlina comes up and its Server page says which drive is missing.
#   colima-start.sh PROFILE MOUNTS_FILE      (MOUNTS_FILE: the shares bin/berlina gave Colima, one per line)
# Runs with macOS's own bash 3.2 (launchd), so nothing newer than that.
PROFILE=$1 MOUNTS=$2 TIMEOUT=${COLIMA_WAIT_TIMEOUT:-600}
say() { echo "$(date '+%F %T') colima-start: $*"; }

if colima status -p "$PROFILE" >/dev/null 2>&1; then say "Colima ($PROFILE) is already running"; exit 0; fi
missing() {
  local m out=""
  while IFS= read -r m; do
    m=${m%:w}
    case "$m" in /Volumes/*) v=$(printf '%s' "$m" | cut -d/ -f1-3); mount | grep -qF " on $v (" && [ -r "$m" ] || out="$out $m" ;; esac
  done <"$MOUNTS"
  printf '%s' "$out"
}
waited=0
gone=$([ -f "$MOUNTS" ] && missing)
[ -z "$gone" ] || say "waiting for$gone"
while [ -n "$gone" ]; do
  if [ $waited -ge "$TIMEOUT" ]; then say "still not mounted after ${TIMEOUT}s:$gone; starting anyway"; break; fi
  sleep 5; waited=$((waited + 5))
  gone=$(missing)
done
say "starting Colima ($PROFILE)"
exec colima start -p "$PROFILE" --activate=false
