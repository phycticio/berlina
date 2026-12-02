#!/bin/bash
# Turns on "Sign in with Berlina" in Charlie (LibreChat at charlie.mody.cloud). Run on home.local:
#   bash /Volumes/Extreme/berlina.mody.es/scripts/sso-charlie.sh          apply (recreates charlie_api: ~1 min down)
#   bash /Volumes/Extreme/berlina.mody.es/scripts/sso-charlie.sh --undo   back to password login only
#   bash /Volumes/Extreme/berlina.mody.es/scripts/sso-charlie.sh --only-berlina   email/password login off and the login page
#        goes straight to Berlina (ALLOW_EMAIL_LOGIN=false, OPENID_AUTO_REDIRECT=true; on since 2026-11-27)
#   bash /Volumes/Extreme/berlina.mody.es/scripts/sso-charlie.sh --with-password  email/password login back as the fallback
#   Both recreate charlie_api (~1 min down). The Kuma relay uses an agents API key, not a password, so it is
#   not affected. If Berlina is ever down and nobody can get in, run --with-password.
#
# What it does:
# 1. Charlie's .env (backed up once as .env.before-sso): the OpenID settings, a "Sign in with Berlina" button,
#    and ALLOW_SOCIAL_LOGIN=true. Email and password login stay on as the fallback.
# 2. Marks the Charlie accounts whose email belongs to a Berlina person as OpenID accounts
#    (provider "openid", no openidId yet). This LibreChat build refuses to link a "local" account by email;
#    an "openid" account without an openidId is linked on its first SSO login. Password login ignores the
#    provider, so passwords keep working.
# 3. Recreates charlie_api (the .env is a single-file bind mount) and checks the OpenID setup loaded.
# Secrets come from ~/berlina-control/secrets/charlie (scripts/gen-secrets.sh) and are never printed.
# Authelia's "charlie" policy is the gate: LibreChat would create an account for anyone it lets through.
set -euo pipefail
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
CHARLIE=/Volumes/Extreme/charlie.mody.cloud
SECRETS="$HOME/berlina-control/secrets/charlie"
cd "$CHARLIE"

mongo() { # JS; uses the API container's own credentials, never printed
  local uri
  uri=$(docker exec charlie_api printenv MONGO_URI </dev/null | sed 's#@mongodb:#@127.0.0.1:#')
  docker exec -e URI="$uri" charlie_mongodb sh -c 'mongosh "$URI" --quiet --eval "$0"' "$1" </dev/null
}

# Emails of Berlina's people, as a JSON list.
EMAILS=$(docker exec berlina_app node --disable-warning=ExperimentalWarning /app/server/cli.ts list-users </dev/null |
  awk -F'\t' '{print $3}' | /usr/bin/python3 -I -c 'import json,sys; print(json.dumps([l.strip().lower() for l in sys.stdin if l.strip()]))')

recreate() {
  docker compose up -d --force-recreate --no-deps api </dev/null 2>&1 | tail -1
  for _ in $(seq 1 60); do
    curl -sf -o /dev/null http://127.0.0.1:3080/health && { echo "charlie_api answers again"; return; }
    sleep 2
  done
  echo "WARNING: charlie_api did not answer within 2 minutes; check: docker logs charlie_api" >&2
  exit 1
}

if [ "${1:-}" = --undo ]; then
  [ -s .env.before-sso ] || { echo "no .env.before-sso to go back to" >&2; exit 1; }
  cat .env.before-sso >.env   # in place: keeps the inode the bind mount points at
  mongo "const r = db.users.updateMany({ email: { \$in: $EMAILS }, provider: 'openid' }, { \$set: { provider: 'local' }, \$unset: { openidId: '', openidIssuer: '' } }); print('accounts back to password-only: ' + r.modifiedCount)"
  recreate
  echo "Done: Charlie is back to password login only."
  exit 0
fi

# Only Berlina, or email/password back as the fallback: two .env settings, then recreate.
if [ "${1:-}" = --only-berlina ] || [ "${1:-}" = --with-password ]; then
  if [ "$1" = --only-berlina ]; then EMAIL=false AUTO=true; else EMAIL=true AUTO=false; fi
  [ -e .env.before-only-berlina ] || cp -p .env .env.before-only-berlina
  EMAIL=$EMAIL AUTO=$AUTO /usr/bin/python3 -I - <<'PY'
import os, re
values = {'ALLOW_EMAIL_LOGIN': os.environ['EMAIL'], 'OPENID_AUTO_REDIRECT': os.environ['AUTO']}
lines = open('.env').read().split('\n')
seen = set()
for i, line in enumerate(lines):
    m = re.match(r'^([A-Z0-9_]+)=', line)
    if m and m.group(1) in values:
        if m.group(1) in seen:
            raise SystemExit(f'{m.group(1)} is set twice in .env; fix that first')
        seen.add(m.group(1))
        lines[i] = f'{m.group(1)}={values[m.group(1)]}'
lines += [f'{k}={values[k]}' for k in values if k not in seen]
with open('.env', 'r+') as f:   # in place: keeps the inode the bind mount points at
    f.seek(0)
    f.write('\n'.join(lines))
    f.truncate()
print('.env: ' + ', '.join(f'{k}={v}' for k, v in values.items()))
PY
  recreate
  sleep 3
  # LibreChat reads /app/.env as a file (dotenv), not the container's environment.
  got=$(docker exec charlie_api sh -c 'grep -E "^(ALLOW_EMAIL_LOGIN|OPENID_AUTO_REDIRECT)=" /app/.env' </dev/null | sort | paste -sd' ' -)
  if [ "$got" != "ALLOW_EMAIL_LOGIN=$EMAIL OPENID_AUTO_REDIRECT=$AUTO" ]; then
    echo "WARNING: charlie_api did not pick up the new settings" >&2; exit 1
  fi
  code=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://charlie.mody.cloud/oauth/openid)
  echo "login button target: ${code%%\?*} (client_id=charlie: $([[ $code == *client_id=charlie* ]] && echo yes || echo NO))"
  if [ "$EMAIL" = false ]; then echo "Done: Charlie is Berlina-only (email/password login off)."; else echo "Done: email/password login is back as the fallback."; fi
  exit 0
fi

for f in oidc-client-charlie.secret openid-session.secret; do
  [ -s "$SECRETS/$f" ] || { echo "missing $SECRETS/$f: run scripts/gen-secrets.sh" >&2; exit 1; }
done
[ -e .env.before-sso ] || cp -p .env .env.before-sso

SECRETS="$SECRETS" /usr/bin/python3 -I - <<'PY'
import os, re
secrets = os.environ['SECRETS']
read = lambda f: open(os.path.join(secrets, f)).read().strip()
values = {
    'ALLOW_SOCIAL_LOGIN': 'true',
    'OPENID_CLIENT_ID': 'charlie',
    'OPENID_CLIENT_SECRET': read('oidc-client-charlie.secret'),
    'OPENID_ISSUER': 'https://auth.mody.es',
    'OPENID_SESSION_SECRET': read('openid-session.secret'),
    'OPENID_SCOPE': '"openid profile email"',
    'OPENID_NAME_CLAIM': 'name',
    'OPENID_BUTTON_LABEL': '"Sign in with Berlina"',
    'OPENID_USE_PKCE': 'true',
}
lines = open('.env').read().split('\n')
seen = set()
for i, line in enumerate(lines):
    m = re.match(r'^([A-Z0-9_]+)=', line)
    if m and m.group(1) in values:
        if m.group(1) in seen:
            raise SystemExit(f'{m.group(1)} is set twice in .env; fix that first')
        seen.add(m.group(1))
        lines[i] = f'{m.group(1)}={values[m.group(1)]}'
missing = [k for k in values if k not in seen]
if missing:
    lines += ['', '# Sign in with Berlina (scripts/sso-charlie.sh in Berlina)'] + [f'{k}={values[k]}' for k in missing]
with open('.env', 'r+') as f:   # in place: keeps the inode the bind mount points at
    f.seek(0)
    f.write('\n'.join(lines))
    f.truncate()
print(f'.env: set {len(values)} settings ({len(missing)} added)')
PY

mongo "const r = db.users.updateMany({ email: { \$in: $EMAILS }, provider: 'local', openidId: { \$exists: false } }, { \$set: { provider: 'openid' } }); print('accounts ready to link by email: ' + r.modifiedCount + ' (of ' + db.users.countDocuments({ email: { \$in: $EMAILS } }) + ' with a Berlina email)')"

recreate
sleep 3
docker logs --since 3m charlie_api 2>&1 | grep -o -E '\[openidStrategy\] OpenID authentication configuration.*|.*[Oo]pen[Ii][Dd].*(error|Error|failed).*' | head -5
code=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://charlie.mody.cloud/oauth/openid)
echo "login button target: ${code%%\?*} (client_id=charlie: $([[ $code == *client_id=charlie* ]] && echo yes || echo NO))"
