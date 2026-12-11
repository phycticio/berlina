#!/bin/bash
# After `berlina install` with tls internal and the test names (example.test), as root: first factor, the
# verification code from `berlina code`, TOTP registration, second factor, then Berlina's OIDC sign-in as an
# admin. Fails (exit 1) unless every step works. Used by .github/workflows/install-test.yml.
#   sudo [JAR=FILE] bash tests/install/2fa.sh ADMIN_USER ADMIN_PASSWORD_FILE
# On a Mac (tests/install/macos.sh), as the Mac's user: CA=<control>/secrets/caddy/root.crt, and RESOLVE_TO=127.0.0.1
# sends the test names there without /etc/hosts.
set -u
USER_NAME=$1 PW_FILE=$2
CA=${CA:-/var/lib/berlina/secrets/caddy/root.crt}
R=()
if [ -n "${RESOLVE_TO:-}" ]; then for h in auth berlina status chat; do R+=(--resolve "$h.example.test:443:$RESOLVE_TO"); done; fi
# JAR=FILE keeps the signed-in session's cookies there (tests/install/modules.sh signs in to the apps with them).
if [ -n "${JAR:-}" ]; then J=$JAR; else J=$(mktemp); trap 'rm -f $J' EXIT; fi
C() { curl -sS --cacert "$CA" "${R[@]}" -c $J -b $J "$@"; }
AUTH=https://auth.example.test
totp() { python3 -I -c '
import base64,hmac,hashlib,struct,sys,time
k=base64.b32decode(sys.argv[1]+"="*(-len(sys.argv[1])%8)); c=int(time.time())//30
h=hmac.new(k,struct.pack(">Q",c),hashlib.sha1).digest(); o=h[-1]&15
print("%06d"%((struct.unpack(">I",h[o:o+4])[0]&0x7fffffff)%1000000))' "$1"; }
echo "-- before: Berlina admin pages need 2FA"
jq -n --arg u "$USER_NAME" --arg p "$(cat "$PW_FILE")" '{username:$u,password:$p,keepMeLoggedIn:false}' | C -H 'Content-Type: application/json' --data-binary @- $AUTH/api/firstfactor | jq -c .
C -o /dev/null -w 'berlina sign-in with one factor -> %{url_effective} %{http_code}\n' -L https://berlina.example.test/auth/login
echo "-- elevation (the code Authelia would email)"
C -X POST $AUTH/api/user/session/elevation | jq -c '{status}'
CODE=$(berlina code | sed -nE 's/^(Code|Código): //p'); echo "berlina code -> ${#CODE} characters"
jq -n --arg c "$CODE" '{otc:$c}' | C -X PUT -H 'Content-Type: application/json' --data-binary @- $AUTH/api/user/session/elevation | jq -c .
echo "-- TOTP registration"
SECRET=$(C -X PUT -H 'Content-Type: application/json' --data '{"algorithm":"SHA1","length":6,"period":30}' $AUTH/api/secondfactor/totp/register | jq -r .data.base32_secret)
echo "secret received: ${#SECRET} characters"
[ -z "${JAR:-}" ] || { printf '%s' "$SECRET" >"$JAR.totp"; chmod 600 "$JAR.totp"; }   # signs in again later (modules.sh)
jq -n --arg t "$(totp "$SECRET")" '{token:$t}' | C -H 'Content-Type: application/json' --data-binary @- $AUTH/api/secondfactor/totp/register | jq -c .
echo "-- second factor (next 30 s window: a code is never accepted twice)"
sleep $((31 - $(date +%s) % 30))
jq -n --arg t "$(totp "$SECRET")" '{token:$t}' | C -H 'Content-Type: application/json' --data-binary @- $AUTH/api/secondfactor/totp | jq -c .
echo "-- Berlina"
C -o /dev/null -w 'oidc flow -> %{url_effective} %{http_code} after %{num_redirects} redirects\n' -L https://berlina.example.test/auth/login
C https://berlina.example.test/api/me | jq -c '{user: (.user.username // .username), isAdmin: (.user.isAdmin // .isAdmin)}'
for p in /api/host /api/users /api/docker/containers "/api/files/list?root=media&p="; do C -o /dev/null -w "%{http_code} $p\n" "https://berlina.example.test$p"; done
C https://berlina.example.test/api/files/roots | jq -c '[.roots[] | {id, connected}]'
[ "$(C https://berlina.example.test/api/me | jq -r '.user.isAdmin // .isAdmin')" = true ] || { echo "FAILED: not signed in to Berlina as an admin"; exit 1; }
[ "$(C -o /dev/null -w '%{http_code}' https://berlina.example.test/api/host)" = 200 ] || { echo "FAILED: /api/host"; exit 1; }
echo "OK: signed in with two factors"
