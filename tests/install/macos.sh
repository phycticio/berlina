#!/usr/bin/env bash
# Berlina on a Mac, end to end, as the Mac's own user (PLAN-product.md, phase 7): install from a signed release with
# install.sh → run it again (nothing may change) → sign in with two factors → a drive on an external volume (a disk
# image under /Volumes) → backup and doctor → uninstall (the data stays) → install again (everything back) →
# uninstall --purge (Colima's VM, the jobs and the folders go).
# Everything lives in folders of its own and a Colima profile of its own (BERLINA_COLIMA_PROFILE, default
# berlina-test), so it can run on a Mac that is used for other things; ports 80 and 443 must be free.
# Needs: Homebrew, jq; $REL (scripts/release.sh) whose image is in $IMAGE_TAR (docker save).
#   REL=/tmp/rel IMAGE_TAR=/tmp/rel/app.tar bash tests/install/macos.sh
set -euo pipefail
cd "$(dirname "$0")"
REL=${REL:?} IMAGE_TAR=${IMAGE_TAR:?}
export BERLINA_COLIMA_PROFILE=${BERLINA_COLIMA_PROFILE:-berlina-test}
T=${T:-$HOME/berlina-mac-test}                    # inside $HOME: Colima shares it with the VM
export BERLINA_DIR=$T/code BERLINA_CONTROL_DIR=$T/control
export BERLINA_VM_CPUS=${BERLINA_VM_CPUS:-2} BERLINA_VM_MEMORY=${BERLINA_VM_MEMORY:-3}
VOL=BerlinaTestDrive
CA=$BERLINA_CONTROL_DIR/secrets/caddy/root.crt
export PATH="$(brew --prefix)/bin:$PATH"
export DOCKER_HOST="unix://$HOME/.colima/$BERLINA_COLIMA_PROFILE/docker.sock"
started=$SECONDS checks=0
pass() { checks=$((checks + 1)); printf '\033[32mPASS\033[0m %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m %s\n' "$*"; exit 1; }
healthy() { local c; for c in berlina_app berlina_authelia berlina_caddy berlina_socket_proxy; do [ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' $c 2>/dev/null)" = healthy ] || [ "$(docker inspect -f '{{.State.Status}}' $c 2>/dev/null)" = running ] || return 1; done; }
agents() { ls "$HOME/Library/LaunchAgents" | grep '^berlina\.' | tr '\n' ' '; }
curlb() { curl -sS --cacert "$CA" --resolve berlina.example.test:443:127.0.0.1 --resolve auth.example.test:443:127.0.0.1 "$@"; }

[ ! -e "$T" ] || fail "$T is there from an earlier run: remove it first (and colima delete -f -p $BERLINA_COLIMA_PROFILE)"
[ -z "$(agents)" ] || fail "this Mac already has Berlina's jobs: $(agents)"
for p in 80 443; do ! nc -z -G 2 127.0.0.1 $p 2>/dev/null || fail "port $p is in use"; done
mkdir -p "$T/media"; echo "hola" >"$T/media/hola.txt"
head -c 24 /dev/urandom | base64 | tr -d '/+=' >"$T/admin.pw"; chmod 600 "$T/admin.pw"

echo "== 1. a drive on its own volume (a disk image, as a USB disk would be)"
hdiutil create -quiet -size 200m -fs APFS -volname "$VOL" "$T/drive.dmg"
hdiutil attach -quiet "$T/drive.dmg"
trap 'hdiutil detach -quiet "/Volumes/$VOL" 2>/dev/null || true' EXIT
echo "datos" >"/Volumes/$VOL/fichero.txt"
mount | grep -q " on /Volumes/$VOL (" && pass "/Volumes/$VOL mounted" || fail "the disk image did not mount"

cat >"$T/answers.env" <<EOF
DOMAIN=example.test
EXPOSURE=private
TIMEZONE=Europe/Madrid
ADMIN_USER=tester
ADMIN_NAME=Mac Tester
ADMIN_EMAIL=tester@example.test
ADMIN_PASSWORD_FILE=$T/admin.pw
DRIVES=media|Media|$T/media|rw;usb|USB|/Volumes/$VOL|rw
BACKUP_DRIVES=media,usb
EOF

echo "== 2. install with one command (no sudo)"
# Colima first, so the image can be loaded before the install needs it (a real install pulls it instead).
brew list --formula colima >/dev/null 2>&1 || brew install --quiet colima docker docker-compose openssl@3
curl -fsSL "file://$REL/install.sh" | BERLINA_RELEASE_URL="file://$REL" sh -s -- --answers "$T/answers.env" --image-tar "$IMAGE_TAR" --lang es --skip-dns-check \
  || fail "install"
healthy && pass "the four services are healthy" || fail "not healthy"
command -v berlina >/dev/null && pass "berlina is in Homebrew's bin" || fail "no berlina command"
[ "$(agents)" = "berlina.backup.plist berlina.colima.plist berlina.host-status.plist " ] && pass "launchd jobs: $(agents)" || fail "jobs: $(agents)"
grep -qx "/Volumes/$VOL:w" "$BERLINA_CONTROL_DIR/colima-mounts.txt" && pass "Colima shares /Volumes/$VOL" || fail "Colima doesn't share the drive"
[ "$(docker inspect -f '{{.Config.Image}}' berlina_app)" = "$(sed -n 's/^BERLINA_APP_IMAGE=//p' "$BERLINA_DIR/release.env")" ] && pass "the release's image runs" || fail "image"
grep -q '^  platform: macos-colima$' "$BERLINA_CONTROL_DIR/etc/berlina.yaml" && grep -q "^  colima_profile: $BERLINA_COLIMA_PROFILE\$" "$BERLINA_CONTROL_DIR/etc/berlina.yaml" \
  && pass "settings: macos-colima, profile $BERLINA_COLIMA_PROFILE" || fail "settings"

echo "== 3. run it again: nothing may change"
snap() { docker ps -a --format '{{.Names}} {{.ID}}' | sort; shasum -a 256 "$BERLINA_DIR/compose.override.yaml" "$BERLINA_DIR/authelia/generated/configuration.yml" "$BERLINA_CONTROL_DIR/etc/berlina.yaml"; find "$BERLINA_CONTROL_DIR/secrets" -type f -exec shasum -a 256 {} + | sort; colima list -j | jq -r "select(.name == \"$BERLINA_COLIMA_PROFILE\") | .status"; }
snap >"$T/before"
berlina install >"$T/rerun.log" 2>&1 || { tail -20 "$T/rerun.log"; fail "second install"; }
snap >"$T/after"
diff "$T/before" "$T/after" && pass "second run changed nothing" || fail "the second run changed something"

echo "== 4. sign in with two factors; the drives"
CA=$CA RESOLVE_TO=127.0.0.1 JAR=$T/jar bash ./2fa.sh tester "$T/admin.pw" || fail "2FA sign-in"
pass "signed in with two factors through Caddy on 127.0.0.1:443"
roots=$(curl -sS --cacert "$CA" --resolve berlina.example.test:443:127.0.0.1 -b "$T/jar" https://berlina.example.test/api/files/roots | jq -c '[.roots[] | {id, connected}]')
[ "$roots" = '[{"id":"media","connected":true},{"id":"usb","connected":true}]' ] && pass "drives connected: $roots" || fail "drives: $roots"
names=$(curl -sS --cacert "$CA" --resolve berlina.example.test:443:127.0.0.1 -b "$T/jar" "https://berlina.example.test/api/files/list?root=usb&p=" | jq -r '[.entries[].name] | join(",")')
[[ ,$names, == *,fichero.txt,* ]] && pass "Berlina reads the USB volume: $names" || fail "usb listing: $names"
python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); assert d.get("colima"), d' "$BERLINA_CONTROL_DIR/status/host.json" && pass "host status written by launchd" || fail "host.json"

echo "== 5. backup and doctor"
berlina backup >"$T/backup.log" 2>&1 || { tail -20 "$T/backup.log"; fail "backup"; }
grep -q '"last_ok"' "$BERLINA_CONTROL_DIR/status/backup.json" && pass "backup (Berlina and both drives)" || fail "backup.json"
[ -s "$BERLINA_CONTROL_DIR/RECOVERY-KIT.txt" ] && grep -q '| sh -s -- --restore' "$BERLINA_CONTROL_DIR/RECOVERY-KIT.txt" && pass "recovery kit for a Mac" || fail "recovery kit"
berlina doctor >"$T/doctor.log" 2>&1; grep -E '✗' "$T/doctor.log" | grep -vE 'Puerto|Port' && fail "doctor: $(grep '✗' "$T/doctor.log" | head -3)"
pass "doctor: no problems"
berlina support-bundle >/dev/null 2>&1 && ls "$BERLINA_CONTROL_DIR"/support-*.tar.gz >/dev/null && pass "support bundle" || fail "support bundle"

echo "== 6. uninstall keeps the data; installing again brings it back"
berlina uninstall --yes >"$T/uninstall.log" 2>&1 || { cat "$T/uninstall.log"; fail "uninstall"; }
[ -z "$(agents)" ] && pass "jobs gone" || fail "jobs left: $(agents)"
[ "$(colima list -j | jq -r "select(.name == \"$BERLINA_COLIMA_PROFILE\") | .status")" = Stopped ] && pass "Colima stopped, kept" || fail "Colima"
"$BERLINA_DIR/bin/berlina" install >"$T/reinstall.log" 2>&1 || { tail -20 "$T/reinstall.log"; fail "install again"; }
healthy && pass "healthy again" || fail "not healthy after reinstall"
users=$(cd "$BERLINA_DIR" && docker-compose exec -T app node --disable-warning=ExperimentalWarning server/cli.ts list-users </dev/null | cut -f1 | tr '\n' ' ')
[ "$users" = "tester " ] && pass "the admin is still there" || fail "users: $users"

echo "== 7. uninstall --purge"
berlina uninstall --purge --yes >"$T/purge.log" 2>&1 || { cat "$T/purge.log"; fail "purge"; }
[ -z "$(agents)" ] && ! colima list -j | jq -e "select(.name == \"$BERLINA_COLIMA_PROFILE\")" >/dev/null && [ ! -e "$BERLINA_DIR" ] \
  && pass "purged: no jobs, no Colima profile, no code" || fail "left behind after purge"
[ -f "/Volumes/$VOL/fichero.txt" ] && [ -f "$T/media/hola.txt" ] && pass "the drives' files are untouched" || fail "drive files"
hdiutil detach -quiet "/Volumes/$VOL"; trap - EXIT
rm -rf "$T"
echo "ALL PASSED: $checks checks in $((SECONDS - started)) s"
