#!/bin/bash
# Adds the connected apps' monitors (apps.d/, scripts/apps.mjs monitorFor) to an Uptime Kuma that Berlina doesn't
# run: `kuma:` in berlina.yaml. A monitor is added when Kuma has none by that name or address; nothing that exists
# is changed or removed, and Kuma's account, alerts and settings are left alone. New monitors get the alerts Kuma
# gives new monitors (its default notifications). Kuma's own login must be off (Berlina's login in front).
# Run on the server, after deploying (or: sudo berlina apps kuma [--dry-run]):
#   bash <project_dir>/scripts/kuma-sync.sh --dry-run    what it would add
#   bash <project_dir>/scripts/kuma-sync.sh              add them
# (With modules.kuma, `berlina install` does this for Berlina's own Kuma.)
set -euo pipefail
# The settings first: on a Mac, platform.sh picks Docker by the Colima profile they name (BERLINA_COLIMA_PROFILE).
. "$(dirname "$0")/lib/config.sh"
CODE=$BERLINA_ROOT # platform.sh reads it on a Mac (.mac-dirs), as bin/berlina sets it
. "$(dirname "$0")/lib/platform.sh"
config_need BERLINA_KUMA_NETWORK BERLINA_KUMA_URL
dry=0
case "${1:-}" in
  --dry-run) dry=1 ;;
  '') ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 1 ;;
esac
cfg="$BERLINA_ROOT/connect/generated/kuma.json"
[ -f "$cfg" ] || { echo "[kuma-sync] $cfg is missing: run node scripts/config.mjs (deploy.sh does)" >&2; exit 1; }
# Berlina's own image has Node; the container joins Kuma's network for this run only.
img=$(docker inspect -f '{{.Config.Image}}' berlina_app)
docker run --rm --user 0 --network "$BERLINA_KUMA_NETWORK" -e "KUMA_WS=ws://${BERLINA_KUMA_URL#http://}" -e "KUMA_DRY_RUN=$dry" \
  -v "$BERLINA_ROOT/modules/kuma:/work:ro" -v "$BERLINA_ROOT/connect/generated:/gen:ro" \
  --entrypoint node "$img" /work/setup.mjs /gen/kuma.json
