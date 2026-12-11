#!/bin/bash
# Immich as a Berlina module on one clean Ubuntu 24.04 machine, as root (PLAN-product.md, phase 10):
#   install with Immich (answers file; the photos in a folder of a drive) → healthy, Immich's password login off →
#   an admin signs in through Berlina with two factors and is Immich's admin → someone in "family" signs in with a
#   password and is a plain user → someone in no group is refused → an upload lands in the drive's folder →
#   backup (database dump) → another upload → restore: the first photo is there, the second isn't → install again
#   changes nothing → app remove keeps the database and the photos.
# Needs: $REL (scripts/release.sh output), $IMAGE_TAR (docker save of its app image), the test names in /etc/hosts and
# a writable drive at /mnt/media.
#   sudo REL=/tmp/rel IMAGE_TAR=/tmp/rel/app.tar bash tests/install/immich.sh
set -euo pipefail
cd "$(dirname "$0")"
REL=${REL:?} IMAGE_TAR=${IMAGE_TAR:?}
CA=/var/lib/berlina/secrets/caddy/root.crt
P=https://photos.example.test
AUTH=https://auth.example.test
pass() { printf '\033[32mPASS\033[0m %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m %s\n' "$*"; exit 1; }
app_image() { sed -n 's/^BERLINA_APP_IMAGE=//p' /opt/berlina/release.env; }
new_user() { # USER PASSWORD-FILE ARGS…: a person, through Berlina's own command line
  (cd /opt/berlina && BERLINA_NEW_PASSWORD=$(cat "$2") docker compose exec -T -e BERLINA_NEW_PASSWORD app node --disable-warning=ExperimentalWarning server/cli.ts create-user "$1" "${@:3}" </dev/null >/dev/null)
}
healthy() { [ "$(docker inspect -f '{{.State.Health.Status}}' "$1" 2>/dev/null)" = healthy ]; }
wait_healthy() { local i; for i in $(seq 90); do healthy "$1" && return 0; sleep 2; done; return 1; }

# Immich's web sign-in, as the browser does it: authorize (Immich keeps the state and PKCE verifier in cookies) →
# Berlina's sign-in (the session in the jar) → back on /auth/login?code=… → callback. Prints the callback's answer.
immich_sign_in() { # JAR
  local C=(curl -sS --cacert $CA -b "$1" -c "$1") url final
  url=$("${C[@]}" -H 'Content-Type: application/json' --data "{\"redirectUri\":\"$P/auth/login\"}" $P/api/oauth/authorize | jq -r .url)
  [[ $url == $AUTH/* ]] || { echo "authorize: $url" >&2; return 1; }
  final=$("${C[@]}" -L -o /dev/null -w '%{url_effective}' "$url")
  echo "$final" >"$1.final"
  "${C[@]}" -H 'Content-Type: application/json' --data "$(jq -n --arg u "$final" '{url:$u}')" $P/api/oauth/callback
}
first_factor() { # JAR USER PASSWORD-FILE
  jq -n --arg u "$2" --arg p "$(cat "$3")" '{username:$u,password:$p}' \
    | curl -sS --cacert $CA -b "$1" -c "$1" -H 'Content-Type: application/json' --data-binary @- $AUTH/api/firstfactor | jq -e '.status == "OK"' >/dev/null
}
upload() { # TOKEN FILE NAME → asset id
  curl -sS --cacert $CA -H "Authorization: Bearer $1" -F "assetData=@$2;filename=$3" -F fileCreatedAt=2026-12-11T12:00:00Z -F fileModifiedAt=2026-12-11T12:00:00Z $P/api/assets | jq -r .id
}
asset_status() { curl -sS --cacert $CA -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $1" "$P/api/assets/$2"; }

for u in admin pat sam; do head -c 24 /dev/urandom | base64 | tr -d '/+=' >/root/$u.pw; chmod 600 /root/$u.pw; done
cat >/root/answers.env <<'EOT'
DOMAIN=example.test
EXPOSURE=private
TIMEZONE=Europe/Madrid
ADMIN_USER=tester
ADMIN_NAME=Test Admin
ADMIN_EMAIL=tester@example.test
ADMIN_PASSWORD_FILE=/root/admin.pw
DRIVES=media|Media|/mnt/media|rw
BACKUP_REPO=/mnt/backup/berlina
BACKUP_DRIVES=media
MODULES=immich
IMMICH_DRIVE=media
IMMICH_FOLDER=Fotos
IMMICH_ML=no
EOT

echo "== 1. install with Immich"
t0=$(date +%s)
curl -fsSL "file://$REL/install.sh" | BERLINA_RELEASE_URL="file://$REL" sh -s -- --answers /root/answers.env --image-tar "$IMAGE_TAR" >/tmp/i1.log 2>&1 || { tail -40 /tmp/i1.log; fail "install"; }
pass "installed in $(( $(date +%s) - t0 )) s"
for c in berlina_immich berlina_immich_postgres berlina_immich_redis; do wait_healthy $c || { docker logs --tail 40 $c; fail "$c not healthy"; }; done
pass "Immich, its database and Valkey healthy"
grep -q 'immich:' /etc/berlina/berlina.yaml && grep -q 'library: { drive: media, folder: "Fotos" }' /etc/berlina/berlina.yaml && pass "modules.immich in the settings, photos on media/Fotos" || fail "settings: $(grep -A4 'immich:' /etc/berlina/berlina.yaml)"
cfg=$(curl -sS --cacert $CA $P/api/server/config)
feat=$(curl -sS --cacert $CA $P/api/server/features)
[ "$(jq -r .passwordLogin <<<"$feat")" = false ] && [ "$(jq -r .oauth <<<"$feat")" = true ] && [ "$(jq -r .oauthAutoLaunch <<<"$feat")" = true ] && pass "Immich: password login off, Berlina's sign-in on and automatic" || fail "features: $feat"
[ "$(jq -r .oauthButtonText <<<"$cfg")" = "Sign in with Berlina" ] || [ "$(jq -r .oauthButtonText <<<"$cfg")" = "Entrar con Berlina" ] && pass "the button says Berlina" || fail "config: $cfg"
grep -rqF "$(cat /var/lib/berlina/secrets/immich/oidc-client-immich.secret)" /etc/berlina /opt/berlina /var/lib/berlina/logs && fail "the client secret is in the settings, the code or a log"
pass "the client secret is only in the secrets"

echo "== 2. an admin: two factors, Immich's admin"
JAR=/root/admin.jar
JAR=$JAR bash ./2fa.sh tester /root/admin.pw >/tmp/i2.log 2>&1 || { cat /tmp/i2.log; fail "2FA"; }
login=$(immich_sign_in $JAR) || fail "sign-in: $(cat $JAR.final 2>/dev/null)"
TOKEN=$(jq -r .accessToken <<<"$login")
[ "$(jq -r .userEmail <<<"$login")" = tester@example.test ] && [ "$(jq -r .isAdmin <<<"$login")" = true ] && pass "Sign in with Berlina: tester@example.test, Immich's admin (immich_role from Berlina's admins)" || fail "callback: $login"
[ "$(curl -sS --cacert $CA -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' --data '{"email":"tester@example.test","password":"x"}' $P/api/auth/login)" != 201 ] && pass "Immich's own password login refuses" || fail "password login worked"

echo "== 3. family: a password is enough, a plain user; someone in no group: refused"
new_user pat /root/pat.pw --name Pat --email pat@example.test --groups family || fail "create pat"
new_user sam /root/sam.pw --name Sam --email sam@example.test --groups "" || fail "create sam"
first_factor /root/pat.jar pat /root/pat.pw || fail "pat's first factor"
login=$(immich_sign_in /root/pat.jar) || fail "pat's sign-in: $(cat /root/pat.jar.final)"
[ "$(jq -r .userEmail <<<"$login")" = pat@example.test ] && [ "$(jq -r .isAdmin <<<"$login")" = false ] && pass "pat (family) signs in with a password: a plain Immich user" || fail "pat: $login"
first_factor /root/sam.jar sam /root/sam.pw || fail "sam's first factor"
login=$(immich_sign_in /root/sam.jar || true)
[ "$(jq -r '.accessToken // empty' <<<"$login" 2>/dev/null)" = "" ] && grep -q 'error=access_denied' /root/sam.jar.final && pass "sam (in no group) is refused by Berlina" || fail "sam: $(cat /root/sam.jar.final) $login"

echo "== 4. uploads land in the drive's folder"
docker run --rm --entrypoint node "$(app_image)" -e "require('sharp')({create:{width:640,height:480,channels:3,background:'#fca311'}}).jpeg().toBuffer().then(b=>process.stdout.write(b))" >/root/one.jpg
docker run --rm --entrypoint node "$(app_image)" -e "require('sharp')({create:{width:640,height:480,channels:3,background:'#14213d'}}).jpeg().toBuffer().then(b=>process.stdout.write(b))" >/root/two.jpg
ONE=$(upload "$TOKEN" /root/one.jpg one.jpg)
[[ $ONE =~ ^[0-9a-f-]{36}$ ]] || fail "upload: $ONE"
sleep 3
find /mnt/media/Fotos -name '*.jpg' | grep -q . && pass "the photo is in /mnt/media/Fotos ($(find /mnt/media/Fotos -name '*.jpg' | wc -l) file(s))" || fail "nothing in /mnt/media/Fotos: $(find /mnt/media/Fotos | head)"

echo "== 5. backup, another photo, restore"
berlina backup >/tmp/i5.log 2>&1 || { cat /tmp/i5.log; fail "backup"; }
grep -q 'Immich: database dump' /tmp/i5.log && pass "the backup has Immich's database ($(grep -o 'Immich: database dump ([^)]*)' /tmp/i5.log))" || fail "no dump: $(cat /tmp/i5.log)"
TWO=$(upload "$TOKEN" /root/two.jpg two.jpg)
[ "$(asset_status "$TOKEN" "$TWO")" = 200 ] || fail "second upload"
berlina restore --yes >/tmp/i5b.log 2>&1 || { tail -30 /tmp/i5b.log; fail "restore"; }
grep -q 'Immich: database restored' /tmp/i5b.log || { tail -30 /tmp/i5b.log; fail "Immich's restore hook didn't run"; }
wait_healthy berlina_immich || fail "Immich after the restore"
# Immich answers 400 ("Not found or no asset.read access") for an asset it doesn't have.
[ "$(asset_status "$TOKEN" "$ONE")" = 200 ] && [[ $(asset_status "$TOKEN" "$TWO") =~ ^40[04]$ ]] && pass "restored: the photo from before the backup is there, the later one isn't" || fail "after restore: one $(asset_status "$TOKEN" "$ONE"), two $(asset_status "$TOKEN" "$TWO")"

echo "== 6. install again changes nothing"
snap() { docker ps -a --format '{{.Names}} {{.ID}}' | sort; sha256sum /opt/berlina/compose.override.yaml /var/lib/berlina/secrets/immich/immich.json /etc/berlina/berlina.yaml; }
snap >/tmp/b; berlina install >/tmp/i6.log 2>&1 || { tail -20 /tmp/i6.log; fail "install again"; }; snap >/tmp/a
diff /tmp/b /tmp/a && pass "no container recreated, no file changed" || fail "install again changed something"
berlina doctor >/tmp/i6b.log 2>&1; grep -q '✗' /tmp/i6b.log && { cat /tmp/i6b.log; fail "doctor"; } || pass "doctor: no problems"

echo "== 7. app remove keeps the data"
berlina app remove immich >/tmp/i7.log 2>&1 || { cat /tmp/i7.log; fail "app remove"; }
[ -z "$(docker ps -aq --filter name=berlina_immich)" ] && docker volume inspect berlina_immich_postgres >/dev/null && find /mnt/media/Fotos -name '*.jpg' | grep -q . && pass "Immich removed; its database and the photos kept" || fail "after remove"
echo "ALL PASSED"
