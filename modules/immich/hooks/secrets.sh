# Immich's secrets, made once (sourced by scripts/gen-secrets.sh, which defines make and BASE, and has already made
# the OIDC client secret, immich/oidc-client-immich.secret):
#   db.password     Postgres's password (Immich and Postgres get it from immich.env)
#   immich.json     Immich's settings: modules/immich/generated/immich.json (config.mjs) with the client secret in it,
#                   rebuilt on every install; Immich reads it when it starts (IMMICH_CONFIG_FILE)
C="$BASE/immich"
mkdir -p "$C"; chmod 700 "$C"
make "$C/db.password" 40
{
  echo "# Made by modules/immich/hooks/secrets.sh from the files beside it; rebuilt on every install."
  echo "DB_PASSWORD=$(cat "$C/db.password")"
  echo "POSTGRES_PASSWORD=$(cat "$C/db.password")"
} >"$C/immich.env.tmp"
python3 -I - "$(dirname "$0")/../modules/immich/generated/immich.json" "$C/oidc-client-immich.secret" "$C/immich.json.tmp" <<'PY'
import json, sys
src, secret, out = sys.argv[1:]
text = open(src).read()
s = open(secret).read().strip()
if '"@@CLIENT_SECRET@@"' not in text: sys.exit('immich.json: no client secret placeholder')
with open(out, 'w') as f: f.write(text.replace('"@@CLIENT_SECRET@@"', json.dumps(s)))
PY
for f in immich.env immich.json; do
  chmod 600 "$C/$f.tmp"
  if cmp -s "$C/$f.tmp" "$C/$f"; then rm "$C/$f.tmp"; echo "keep   $C/$f"
  else mv "$C/$f.tmp" "$C/$f"; echo "write  $C/$f"; fi
done
chmod 600 "$C"/*
