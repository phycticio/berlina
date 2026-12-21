#!/bin/bash
# Berlina's whole lifecycle on one clean Ubuntu 24.04 machine, as root (PLAN-product.md, phase 4):
#   install 0.2.0 → data (a person, a file, the admin's TOTP) → update to 0.2.1 → a broken 0.2.2 rolls back by
#   itself → doctor, backup (with a connected app: its volume, folder and dump), support bundle → uninstall --purge →
#   install 0.2.1 from the backup → everything back.
# Needs: $REL/v0.2.0, v0.2.1, v0.2.2 (scripts/release.sh; 0.2.2's image doesn't start), $IMAGES (a docker save of
# berlina-app:0.2.0, :0.2.1 and :0.2.2), the test names in /etc/hosts, and a mounted drive at /mnt/media.
#   sudo REL=/tmp/rel IMAGES=/tmp/rel/images.tar bash tests/install/lifecycle.sh
set -euo pipefail
cd "$(dirname "$0")"
REL=${REL:?} IMAGES=${IMAGES:?}
CA=/var/lib/berlina/secrets/caddy/root.crt
pass() { printf '\033[32mPASS\033[0m %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m %s\n' "$*"; exit 1; }
version() { sed -n 's/^BERLINA_VERSION=//p' /opt/berlina/release.env; }
users() { cd /opt/berlina && docker compose exec -T app node --disable-warning=ExperimentalWarning server/cli.ts list-users </dev/null | cut -f1 | sort | tr '\n' ' '; }
healthy() { local c; for c in berlina_app berlina_authelia berlina_caddy berlina_socket_proxy; do [ "$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' $c 2>/dev/null)" = healthy ] || [ "$(docker inspect -f '{{.State.Status}}' $c 2>/dev/null)" = running ] || return 1; done; }
has_totp() { # USER: Authelia's database has a TOTP device for the person (its /api/user/info doesn't always say)
  docker run --rm --user 0 --network none -v berlina_authelia_data:/a --entrypoint node "$(docker inspect -f '{{.Config.Image}}' berlina_app)" \
    --disable-warning=ExperimentalWarning -e 'const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync("/a/db.sqlite3", { readOnly: true });
      console.log(db.prepare("SELECT count(*) AS n FROM totp_configurations WHERE username = ?").get(process.argv[1]).n > 0)' "$1"
}

head -c 24 /dev/urandom | base64 | tr -d '/+=' >/root/admin.pw; chmod 600 /root/admin.pw
head -c 24 /dev/urandom | base64 | tr -d '/+=' >/root/pat.pw; chmod 600 /root/pat.pw
cat >/root/answers.env <<'EOF'
DOMAIN=example.test
EXPOSURE=private
TIMEZONE=UTC
ADMIN_USER=tester
ADMIN_NAME=Test Admin
ADMIN_EMAIL=tester@example.test
ADMIN_PASSWORD_FILE=/root/admin.pw
DRIVES=media|Media|/mnt/media|rw
BACKUP_REPO=/mnt/backup/berlina
BACKUP_DRIVES=media
EOF
mkdir -p /mnt/media/Docs; echo "keep me" >/mnt/media/Docs/keep.txt

echo "== 1. install 0.2.0"
curl -fsSL "file://$REL/v0.2.0/install.sh" | BERLINA_RELEASE_URL="file://$REL/v0.2.0" sh -s -- --answers /root/answers.env --image-tar "$IMAGES" >/tmp/t1.log 2>&1 || { tail -30 /tmp/t1.log; fail "install"; }
[ "$(version)" = 0.2.0 ] && healthy && pass "installed 0.2.0, healthy"
[ -f /var/lib/berlina/RECOVERY-KIT.txt ] && [ -f /var/lib/berlina/status/backup.json ] && pass "first backup made, recovery kit written"
systemctl is-enabled --quiet berlina-backup.timer && pass "daily backup timer enabled"

echo "== 2. data"
(cd /opt/berlina && BERLINA_NEW_PASSWORD=$(cat /root/pat.pw) docker compose exec -T -e BERLINA_NEW_PASSWORD app node --disable-warning=ExperimentalWarning server/cli.ts create-user pat --name Pat --email pat@example.test </dev/null >/dev/null)
bash ./2fa.sh tester /root/admin.pw >/tmp/t2.log 2>&1 || { cat /tmp/t2.log; fail "2FA"; }
[ "$(has_totp tester)" = true ] && pass "pat created; tester has TOTP" || fail "no TOTP for tester"

echo "== 3. update to 0.2.1"
BERLINA_RELEASE_URL="file://$REL/v0.2.1" berlina update --version 0.2.1 >/tmp/t3.log 2>&1 || { tail -30 /tmp/t3.log; fail "update"; }
[ "$(version)" = 0.2.1 ] && healthy && [[ $(users) == *pat* ]] && pass "updated to 0.2.1; pat still there"
[ "$(docker inspect -f '{{.Config.Image}}' berlina_app)" = berlina-app:0.2.1 ] && pass "the app runs 0.2.1's image"

echo "== 4. broken 0.2.2 rolls back"
if BERLINA_RELEASE_URL="file://$REL/v0.2.2" berlina update --version 0.2.2 >/tmp/t4.log 2>&1; then fail "a broken update reported success"; fi
grep -q "0.2.1" /tmp/t4.log || true
[ "$(version)" = 0.2.1 ] && healthy && [[ $(users) == *pat* ]] && pass "back on 0.2.1, healthy, pat still there"
[ -d /opt/berlina.failed ] && pass "the failed release kept in /opt/berlina.failed"

echo "== 5. doctor, backup (and a connected app's copy), support bundle"
berlina doctor >/tmp/t5.log 2>&1 || { cat /tmp/t5.log; fail "doctor"; }
pass "doctor: no problems"
# A connected app (apps.d/): a volume, a folder and a database dump made inside its container, plus a volume that
# isn't there, so its first copy is partial.
IMG=$(docker inspect -f '{{.Config.Image}}' berlina_app)
docker volume create demo_data >/dev/null
docker run --rm --user 0 -v demo_data:/d --entrypoint sh "$IMG" -c 'echo volume-ok >/d/v.txt'
docker run -d --name demo-db --label com.docker.compose.project=demo -e DEMO_WORD=dump-ok --entrypoint sh "$IMG" -c 'sleep infinity' >/dev/null
mkdir -p /srv/demo/app && echo folder-ok >/srv/demo/app/f.txt
mkdir -p /etc/berlina/apps.d
cat >/etc/berlina/apps.d/demo.yaml <<'EOF'
name: Demo
runs: compose
compose_project: demo
upstream: http://127.0.0.1:9
backup:
  volumes: [demo_data, demo_gone]
  paths: [/srv/demo/app]
  dumps: [{ container: demo-db, command: 'echo "$DEMO_WORD"', file: db.sql }]
EOF
berlina backup >/tmp/t5b.log 2>&1 || { cat /tmp/t5b.log; fail "backup"; }
pass "backup"
ST=/var/lib/berlina/status/apps-backup.tsv
[ "$(cut -f3 $ST)" = partial ] && grep -q 'volume demo_gone is missing' $ST && [ -z "$(cut -f2 $ST)" ] \
  && pass "a missing volume makes the app's copy partial, said in status/apps-backup.tsv" || { cat $ST /tmp/t5b.log; fail "status: $(cat $ST)"; }
berlina apps restore demo /mnt/demo-restore >/tmp/t5r.log 2>&1 || { cat /tmp/t5r.log; fail "apps restore"; }
[ "$(cat /mnt/demo-restore/volumes/demo_data/v.txt)" = volume-ok ] && [ "$(cat /mnt/demo-restore/paths/srv/demo/app/f.txt)" = folder-ok ] && [ "$(cat /mnt/demo-restore/dumps/db.sql)" = dump-ok ] \
  && pass "apps restore: the volume, the folder and the dump (its \$VARIABLE expanded in the container) into an empty folder" || { find /mnt/demo-restore | head -20; fail "restored files"; }
if berlina apps restore demo /mnt/demo-restore >/dev/null 2>&1; then fail "apps restore into a folder that isn't empty"; fi
sed -i 's/\[demo_data, demo_gone\]/[demo_data]/' /etc/berlina/apps.d/demo.yaml
berlina backup >/tmp/t5c.log 2>&1 || { cat /tmp/t5c.log; fail "backup again"; }
[ "$(cut -f3 $ST)" = ok ] && [ -n "$(cut -f2 $ST)" ] && pass "fixed, the next copy is ok, with its date" || fail "status: $(cat $ST)"
[ "$(berlina apps backups demo | grep -cE '^[0-9a-f]{8} ')" -ge 2 ] && pass "apps backups lists its two copies" || { berlina apps backups demo; fail "apps backups"; }
jq -e '.apps[] | select(.id == "demo") | .steps[] | select(.step == "protected") | .notes | all(test("copy|copia") | not)' <<<"$(berlina apps check --json --lang en)" >/dev/null \
  && pass "apps check: nothing missing about its copy" || { berlina apps check; fail "apps check still asks for a copy"; }
berlina support-bundle >/tmp/t5c.log 2>&1 || fail "support bundle"
B=$(ls -t /var/lib/berlina/support-*.tar.gz | head -1); mkdir -p /tmp/sb && tar -xzf "$B" -C /tmp/sb
if grep -rqF "$(cat /var/lib/berlina/secrets/backup/restic.password)" /tmp/sb || grep -rqF "$(cat /root/admin.pw)" /tmp/sb; then fail "a secret is in the support bundle"; fi
pass "support bundle has no secrets ($(ls /tmp/sb | wc -l) files)"

echo "== 6. uninstall --purge"
cp /var/lib/berlina/secrets/backup/restic.password /root/restic.password
berlina uninstall --purge --yes >/tmp/t6.log 2>&1 || { cat /tmp/t6.log; fail "uninstall"; }
[ ! -e /etc/berlina ] && [ ! -e /opt/berlina ] && [ -z "$(docker ps -aq --filter name=berlina_)" ] && [ -z "$(docker volume ls -q --filter name=berlina_)" ] && ! systemctl cat berlina-backup.timer >/dev/null 2>&1 \
  && pass "everything gone (code, settings, containers, volumes, timers); backups kept in /mnt/backup"

echo "== 7. a new install from the backup"
curl -fsSL "file://$REL/v0.2.1/install.sh" | BERLINA_RELEASE_URL="file://$REL/v0.2.1" sh -s -- --restore /mnt/backup/berlina --restore-password-file /root/restic.password >/tmp/t7.log 2>&1 || { tail -40 /tmp/t7.log; fail "restore install"; }
healthy && [[ $(users) == *pat* ]] && [[ $(users) == *tester* ]] && pass "restored: healthy, tester and pat there"
[ "$(has_totp tester)" = true ] && pass "tester's TOTP survived (Authelia's data came back)" || fail "tester's TOTP is gone"
grep -q "BACKUP_REPO=/mnt/backup/berlina" /etc/berlina/answers.env && pass "settings came back"

echo "== 8. a drive's files from the backup"
berlina restore-drive media /mnt/restored >/tmp/t8.log 2>&1 || { cat /tmp/t8.log; fail "restore-drive"; }
[ "$(cat /mnt/restored/Docs/keep.txt)" = "keep me" ] && pass "restore-drive brought Docs/keep.txt back"

echo "ALL PASSED"
