#!/bin/bash
# Marks a folder as a Berlina drive (Linux): writes an empty .berlina-drive at its top. Berlina treats a drive
# without it as "not connected", so an unmounted disk (an empty mount point) is never written to.
# Run on the server once per drive, while the drive is mounted:
#   sudo bash <project_dir>/scripts/drive-marker.sh            every drive in berlina.yaml (from .config.env)
#   sudo bash <project_dir>/scripts/drive-marker.sh /mnt/media one folder
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
paths=("$@")
if [ ${#paths[@]} = 0 ]; then IFS=: read -ra paths <<<"${BERLINA_DRIVE_PATHS:-}"; fi
[ ${#paths[@]} -gt 0 ] || { echo "No drives: give a folder, or list drives in berlina.yaml" >&2; exit 1; }
for p in "${paths[@]}"; do
  [ -d "$p" ] || { echo "skip   $p (not a folder)"; continue; }
  if [ -n "$(find "$p" -mindepth 1 -maxdepth 1 -print -quit)" ] || mountpoint -q "$p"; then
    touch "$p/.berlina-drive" && echo "marked $p"
  else
    echo "skip   $p (empty and not a mount point: is the drive plugged in and mounted?)"
  fi
done
