#!/bin/bash
# Starts (or updates) the money stack (money/compose.yaml, PLAN-money.md) on the server.
# On the first run it creates the secrets in <control_dir>/secrets/money; it never overwrites them.
# Run on the server:  bash <project_dir>/scripts/money-up.sh
# Nothing secret is printed.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS BERLINA_CONTROL
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
DIR="$BERLINA_ROOT/money"
S="$BERLINA_SECRETS/money"
B="$BERLINA_CONTROL/backups/money"
die() { echo "ERROR: $*" >&2; exit 1; }

rand() { python3 -c 'import secrets,string,sys; a=string.ascii_letters+string.digits; print("".join(secrets.choice(a) for _ in range(int(sys.argv[1]))), end="")' "$1"; }

# --- secrets (all four files are made together, so the passwords in them always match)
umask 077
mkdir -p "$S" "$B"; chmod 700 "$S" "$B"
FILES=(postgres.env ghostfolio.env firefly.env valkey.conf)
have=0; for f in "${FILES[@]}"; do [ -s "$S/$f" ] && have=$((have + 1)); done
if [ $have = 0 ]; then
  PG=$(rand 40); GF=$(rand 40); FF=$(rand 40); RD=$(rand 40)
  printf 'POSTGRES_PASSWORD=%s\nGHOSTFOLIO_DB_PASSWORD=%s\nFIREFLY_DB_PASSWORD=%s\n' "$PG" "$GF" "$FF" >"$S/postgres.env"
  printf 'DATABASE_URL=postgresql://ghostfolio:%s@postgres:5432/ghostfolio?connect_timeout=300&sslmode=disable\nREDIS_PASSWORD=%s\nACCESS_TOKEN_SALT=%s\nJWT_SECRET_KEY=%s\n' \
    "$GF" "$RD" "$(rand 48)" "$(rand 64)" >"$S/ghostfolio.env"
  # Firefly's APP_KEY must be exactly 32 characters.
  printf 'APP_KEY=%s\nDB_PASSWORD=%s\nSTATIC_CRON_TOKEN=%s\n' "$(rand 32)" "$FF" "$(rand 32)" >"$S/firefly.env"
  printf 'requirepass %s\n' "$RD" >"$S/valkey.conf"
  unset PG GF FF RD
  echo "[secrets] created ${FILES[*]} in $S"
elif [ $have = ${#FILES[@]} ]; then
  echo "[secrets] keep the existing ones in $S"
else
  die "only $have of the ${#FILES[@]} secret files exist in $S; restore the missing ones from a backup (new ones would not match the databases)"
fi
# The gate's secret (money/gate/): NPM sends it, and only then does Firefly see a signed-in user. It isn't tied to
# any database, so it's made on its own. FIREFLY_REMOTE_USER (the household Firefly account) is filled in below.
if [ ! -s "$S/gate.env" ]; then
  printf 'MONEY_GATE_SECRET=%s\nFIREFLY_REMOTE_USER=\n' "$(rand 48)" >"$S/gate.env"
  echo "[secrets] created gate.env in $S"
fi
chmod 600 "$S"/*
# Valkey and the cron container run as their own users and must read their files (the folder stays 700 on the Mac).
chmod 644 "$S/valkey.conf"

# --- paths for compose (no secrets in this file)
printf '# Written by scripts/money-up.sh\nMONEY_SECRETS=%s\nMONEY_BACKUPS=%s\n' "$S" "$B" >"$DIR/.env"

cd "$DIR"
docker compose config -q
docker compose pull --quiet postgres redis ghostfolio firefly gate cron
docker compose up -d 2>&1 | grep -v -E '^\s*$' | tail -8

# --- the household Firefly account, which the gate signs in (one login: PLAN-money.md → Login). Taken from
#     Firefly's database once it has exactly one account; never printed.
if ! grep -q '^FIREFLY_REMOTE_USER=.' "$S/gate.env"; then
  for _ in $(seq 1 20); do docker exec money_postgres pg_isready -q -U postgres 2>/dev/null && break; sleep 3; done
  emails=$(docker exec money_postgres psql -U postgres -d firefly -tAc "SELECT email FROM users WHERE blocked = 0" 2>/dev/null || true)
  if [ -n "$emails" ] && [ "$(printf '%s\n' "$emails" | wc -l | tr -d ' ')" = 1 ]; then
    python3 - "$S/gate.env" "$emails" <<'PY'
import sys
path, email = sys.argv[1], sys.argv[2].strip()
lines = [l for l in open(path).read().splitlines() if not l.startswith('FIREFLY_REMOTE_USER=')]
open(path, 'w').write('\n'.join(lines + ['FIREFLY_REMOTE_USER=' + email]) + '\n')
PY
    echo "[gate] household Firefly account set"
    docker compose up -d gate 2>&1 | tail -1
  else
    echo "[gate] WARNING: Firefly needs exactly one account first (open money.mody.es once the gate is off, or register it); then run this again" >&2
  fi
fi

# --- wait and check
wait_healthy() { # CONTAINER SECONDS
  local s
  for _ in $(seq 1 $(($2 / 3))); do
    s=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo missing)
    [ "$s" = healthy ] && { echo "[check] $1 healthy"; return 0; }
    sleep 3
  done
  echo "[check] FAILED: $1 is $s (docker logs $1)" >&2; return 1
}
fail=0
wait_healthy money_postgres 60 || fail=1
wait_healthy money_redis 60 || fail=1
wait_healthy money_ghostfolio 240 || fail=1
wait_healthy money_gate 60 || fail=1
code=000
for _ in $(seq 1 40); do
  code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' http://127.0.0.1:8431/health || true)
  [[ $code == 200 ]] && break; sleep 3
done
[[ $code == 200 ]] && echo "[check] Firefly answers on 127.0.0.1:8431 ($code)" || { echo "[check] FAILED: Firefly on 127.0.0.1:8431 gave $code (docker logs money_firefly)" >&2; fail=1; }
code=$(curl -s -o /dev/null -m 10 -w '%{http_code}' http://127.0.0.1:8430/api/v1/health || true)
[ "$code" = 200 ] && echo "[check] Ghostfolio answers on 127.0.0.1:8430" || { echo "[check] FAILED: Ghostfolio health gave $code" >&2; fail=1; }
for ip in $(ifconfig | awk '$1 == "inet" && $2 !~ /^127\./ {print $2}'); do
  for p in 8430 8431; do
    c=$(curl -s -o /dev/null -m 3 -w '%{http_code}' "http://$ip:$p/" || true)
    [[ $c == 000 ]] || { echo "[check] FAILED: port $p answers on the LAN address $ip" >&2; fail=1; }
  done
done
[ $fail = 0 ] && echo "[check] ports 8430 and 8431 answer on 127.0.0.1 only"
# Firefly signs nobody in unless the request carries the gate's secret, whatever headers it sends.
c=$(curl -s -o /dev/null -m 15 -w '%{http_code}' -H 'Remote-User: someone@example.com' http://127.0.0.1:8431/ || true)
[[ $c == 200 ]] && { echo "[check] FAILED: a made-up Remote-User header opened Firefly" >&2; fail=1; } || echo "[check] a made-up Remote-User header does not open Firefly ($c)"
docker exec money_cron sh /money-cron/dump.sh || { echo "[check] FAILED: the test dump" >&2; fail=1; }
docker compose ps --format '  {{.Name}}: {{.Status}}'
[ $fail = 0 ] || die "some checks failed"
echo "Done."
