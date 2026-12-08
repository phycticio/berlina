#!/bin/bash
# Creates the first Berlina admin (or sets a user's password if the user exists).
# Run on the server, in a terminal:  bash <project_dir>/scripts/create-admin.sh
# The password is read from this terminal and handed to the container in an environment variable;
# it never appears in a command line or a file.
set -euo pipefail
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:$PATH"
cd "$(dirname "$0")/.."

read -rp "Username: " U </dev/tty
[[ $U =~ ^[a-z][a-z0-9._-]{1,31}$ ]] || { echo "A username is lowercase letters, digits, . _ or -." >&2; exit 1; }
existing=$(docker compose exec -T app node --disable-warning=ExperimentalWarning server/cli.ts list-users | cut -f1)
if grep -qx "$U" <<<"$existing"; then
  echo "$U exists; setting a new password."
  MODE=set-password
else
  read -rp "Full name: " N </dev/tty
  read -rp "Email: " E </dev/tty
  MODE=create-user
fi
read -rsp "Password (at least 12 characters): " P1 </dev/tty; echo
read -rsp "Password again: " P2 </dev/tty; echo
[ "$P1" = "$P2" ] || { echo "The passwords do not match." >&2; exit 1; }
export BERLINA_NEW_PASSWORD="$P1"; unset P1 P2

if [ "$MODE" = create-user ]; then
  docker compose exec -T -e BERLINA_NEW_PASSWORD app node --disable-warning=ExperimentalWarning server/cli.ts create-user "$U" --name "$N" --email "$E" --admin
else
  docker compose exec -T -e BERLINA_NEW_PASSWORD app node --disable-warning=ExperimentalWarning server/cli.ts set-password "$U"
fi
