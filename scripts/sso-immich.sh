#!/bin/bash
# Turns on "Sign in with Berlina" in Immich (photos.mody.cloud). Run on home.local:
#   bash /Volumes/Extreme/berlina.mody.es/scripts/sso-immich.sh                 apply, password login kept as the fallback
#   bash /Volumes/Extreme/berlina.mody.es/scripts/sso-immich.sh --only-berlina  apply, password login off, the login page goes
#                                                                               straight to Berlina (on since 2026-11-27)
#   bash /Volumes/Extreme/berlina.mody.es/scripts/sso-immich.sh --with-password same as no option
#   bash /Volumes/Extreme/berlina.mody.es/scripts/sso-immich.sh --undo          back to password login only
# None of them restarts Immich. If Berlina is ever down and nobody can get in:
#   docker exec immich_server immich-admin enable-password-login
# (the login form then shows at https://photos.mody.cloud/auth/login?autoLaunch=0).
#
# What it does:
# - Changes Immich's OAuth settings through Immich's own API, the same as Administration > Settings >
#   OAuth would: issuer auth.mody.es, client "immich", auto-register OFF, button "Sign in with Berlina".
#   Password login stays on as the fallback.
# - Immich links a login to the existing account with the same email (the admin and family accounts
#   already have one). Nobody else gets an account: auto-register is off, and Authelia's "immich" policy only
#   lets admins and family through.
# - To call the API it adds a temporary admin API key straight into Immich's database and removes it
#   again when the script ends, whatever happens. The key and the client secret are never printed.
# The client secret comes from ~/berlina-control/secrets/immich (scripts/gen-secrets.sh).
set -euo pipefail
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
SECRET_FILE="$HOME/berlina-control/secrets/immich/oidc-client-immich.secret"
IMMICH=http://127.0.0.1:2283
MODE=password
case "${1:-}" in --undo) MODE=undo ;; --only-berlina) MODE=only ;; --with-password|"") ;; *) echo "unknown option $1" >&2; exit 1 ;; esac
UNDO=0; [ $MODE = undo ] && UNDO=1

[ $UNDO = 1 ] || [ -s "$SECRET_FILE" ] || { echo "missing $SECRET_FILE: run scripts/gen-secrets.sh" >&2; exit 1; }
curl -sf -o /dev/null "$IMMICH/api/server/ping" || { echo "Immich does not answer on $IMMICH" >&2; exit 1; }

psql() { docker exec -i immich_postgres psql -U postgres -d immich -v ON_ERROR_STOP=1 -At "$@"; }

# A temporary API key for the first admin account. Only its SHA-256 goes into the database.
KEY=$(/usr/bin/python3 -I -c 'import secrets; print(secrets.token_urlsafe(32))')
HASH=$(printf '%s' "$KEY" | shasum -a 256 | cut -d' ' -f1)
KEY_ID=$(psql <<SQL | head -1
INSERT INTO api_key (name, key, "userId", permissions)
SELECT 'berlina sso-immich.sh (temporary)', decode('$HASH', 'hex'), id, '{all}'
FROM "user" WHERE "isAdmin" AND "deletedAt" IS NULL ORDER BY "createdAt" LIMIT 1
RETURNING id;
SQL
)
[ -n "$KEY_ID" ] || { echo "no Immich admin account found" >&2; exit 1; }
trap 'psql -c "DELETE FROM api_key WHERE id = '\''$KEY_ID'\''" >/dev/null && echo "temporary API key removed"' EXIT

KEY="$KEY" IMMICH="$IMMICH" UNDO="$UNDO" MODE="$MODE" SECRET_FILE="$SECRET_FILE" /usr/bin/python3 -I - <<'PY'
import json, os, urllib.request
base, key = os.environ['IMMICH'], os.environ['KEY']
def call(method, path, body=None):
    req = urllib.request.Request(base + path, method=method, headers={'x-api-key': key, 'content-type': 'application/json'},
                                 data=None if body is None else json.dumps(body).encode())
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.loads(r.read() or 'null')
config = call('GET', '/api/system-config')
oauth = config['oauth']
if os.environ['UNDO'] == '1':
    oauth.update(enabled=False, autoLaunch=False)
    config['passwordLogin']['enabled'] = True
else:
    oauth.update(
        enabled=True,
        issuerUrl='https://auth.mody.es',
        clientId='immich',
        clientSecret=open(os.environ['SECRET_FILE']).read().strip(),
        scope='openid email profile',
        tokenEndpointAuthMethod='client_secret_post',
        signingAlgorithm='RS256',
        profileSigningAlgorithm='none',
        autoRegister=False,          # only accounts that already exist in Immich, linked by email
        autoLaunch=os.environ['MODE'] == 'only',   # only Berlina: the login page goes straight to it
        buttonText='Sign in with Berlina',
        mobileOverrideEnabled=False, # Authelia accepts app.immich:///oauth-callback itself
        mobileRedirectUri='',
        roleClaim='immich_role',     # Authelia never sends it, so Immich keeps each person's role
    )
    config['passwordLogin']['enabled'] = os.environ['MODE'] != 'only'
call('PUT', '/api/system-config', config)
after = call('GET', '/api/server/features')
print(f"Immich OAuth: {'on' if after['oauth'] else 'off'}, auto-launch: {'on' if after['oauthAutoLaunch'] else 'off'}, password login: {'on' if after['passwordLogin'] else 'off'}")
if os.environ['MODE'] == 'only' and (after['passwordLogin'] or not after['oauth'] or not after['oauthAutoLaunch']):
    raise SystemExit('Immich did not take the "only Berlina" settings')
if os.environ['UNDO'] != '1':
    users = call('GET', '/api/admin/users')
    for u in users:
        print(f"  account {u['email']}: {'admin' if u['isAdmin'] else 'user'}, {'already linked' if u.get('oauthId') else 'links by email on first login'}")
PY

if [ $UNDO = 0 ]; then
  # Where the "Sign in with Berlina" button leads (web and phone app), and whether Authelia accepts it.
  for redirect in https://photos.mody.cloud/auth/login app.immich:///oauth-callback; do
    auth=$(curl -sf -X POST -H 'content-type: application/json' \
      -d "{\"redirectUri\":\"$redirect\",\"codeChallenge\":\"E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM\"}" \
      "$IMMICH/api/oauth/authorize" | /usr/bin/python3 -I -c 'import json,sys; print(json.load(sys.stdin)["url"])')
    res=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$auth")
    if [[ $auth == https://auth.mody.es/* && $auth == *client_id=immich* && $res == 30[23]\ https://auth.mody.es/* && $res != *error=* ]]; then
      echo "$redirect: Authelia accepts it"
    else
      echo "WARNING: $redirect: Authelia answered ${res%%\?*} ${res#*error=}" >&2; exit 1
    fi
  done
fi
