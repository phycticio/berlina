#!/bin/bash
# Lets Berlina set "music app passwords" (Account → Music apps) for Subsonic apps like Cassette and
# Supersonic, which can't use Berlina's login. Added 2026-12-04.
# Run on the server, once (running it again only checks, or with --new-password makes a new one):
#   bash <project_dir>/scripts/navidrome-app-passwords.sh
#   bash <project_dir>/scripts/navidrome-app-passwords.sh --new-password
#   bash <project_dir>/scripts/navidrome-app-passwords.sh --undo     removes the account and the password file
#
# What it does:
# 1. Makes a random password in <control_dir>/secrets/navidrome/berlina-admin.password (mode 600). Berlina
#    mounts that folder read-only at /run/secrets/navidrome (compose.override.yaml).
# 2. Creates the Navidrome admin account "berlina" with it (Navidrome's own CLI; it only reads a password from
#    a terminal, so `script` gives it one). The account is used only by Berlina, through Navidrome's API at
#    host.docker.internal:4533, to set a person's password when they ask for a new one.
# 3. Checks that the account can log in to Navidrome's API.
# Nothing is restarted. Nothing secret is printed.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
CTR=navidrome-navidrome-1 ACCOUNT=berlina
DIR="$BERLINA_SECRETS/navidrome" FILE="$BERLINA_SECRETS/navidrome/berlina-admin.password"
die() { echo "ERROR: $*" >&2; exit 1; }
nd() { docker exec "$CTR" /app/navidrome -n "$@" 2>/dev/null; }
exists() { nd user list | cut -d, -f2 | grep -qx "$ACCOUNT"; }
# Feeds the password twice to the CLI's prompt through a pseudo-terminal (macOS `script`).
with_password() {
  { sleep 2; printf '%s\r' "$(cat "$FILE")"; sleep 1; printf '%s\r' "$(cat "$FILE")"; sleep 2; } \
    | script -q /dev/null docker exec -it "$CTR" /app/navidrome -n "$@" >/dev/null 2>&1
}
login_ok() {
  jq -n --arg u "$ACCOUNT" --rawfile p "$FILE" '{username: $u, password: ($p | rtrimstr("\n"))}' \
    | curl -s -m 10 -X POST -H 'Content-Type: application/json' --data-binary @- http://127.0.0.1:4533/auth/login \
    | jq -e '.isAdmin == true and (.token | length > 0)' >/dev/null
}

docker inspect -f '{{.State.Running}}' "$CTR" 2>/dev/null | grep -q true || die "Navidrome ($CTR) is not running"

if [ "${1:-}" = --undo ]; then
  if exists; then nd user delete -u "$ACCOUNT" >/dev/null && echo "[navidrome] account $ACCOUNT removed"; fi
  rm -f "$FILE"; echo "[secret] $FILE removed"; exit 0
fi

mkdir -p "$DIR"; chmod 700 "$DIR"
if [ ! -s "$FILE" ] || [ "${1:-}" = --new-password ]; then
  # 32 characters from a-z, A-Z, 0-9: easy to pass through the CLI prompt and JSON.
  # pipefail off here: tr ends with SIGPIPE (141) when head has its 32 characters, which is expected.
  (umask 077; set +o pipefail; LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 > "$FILE")
  [ "$(wc -c < "$FILE" | tr -d ' ')" = 32 ] || die "could not make the password"
  echo "[secret] new password in $FILE"
fi

if exists; then
  if ! login_ok; then
    with_password user edit -u "$ACCOUNT" --set-password --set-admin
    echo "[navidrome] password of $ACCOUNT set from the file"
  fi
else
  with_password user create -u "$ACCOUNT" --admin --name "Berlina (app passwords)"
  exists || die "creating the Navidrome account $ACCOUNT failed"
  echo "[navidrome] admin account $ACCOUNT created"
fi
login_ok || die "$ACCOUNT can't log in to Navidrome's API"
echo "[ok] Berlina can set music app passwords (deploy Berlina if it hasn't got the mount yet)"
