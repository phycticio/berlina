# Sourced by Berlina's scripts: loads .config.env, which scripts/config.mjs generates from berlina.yaml.
#   . "$(dirname "$0")/lib/config.sh"; config_need BERLINA_CONTROL APP_NPM
BERLINA_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
if [ ! -f "$BERLINA_ROOT/.config.env" ]; then
  echo "[config] $BERLINA_ROOT/.config.env is missing: fill in berlina.yaml, then run node scripts/config.mjs (deploy.sh does)" >&2
  exit 1
fi
# shellcheck source=/dev/null
. "$BERLINA_ROOT/.config.env"

# Stops with a message when a setting the script needs is empty.
config_need() {
  local v
  for v in "$@"; do
    [ -n "${!v:-}" ] || { echo "[config] $v is empty: set it in berlina.yaml and deploy again" >&2; exit 1; }
  done
}
