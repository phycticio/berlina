#!/bin/bash
# Berlina's modules on one clean Ubuntu 24.04 machine, as root (PLAN-product.md, phase 5):
#   install with Uptime Kuma (answers file) → Kuma set up (monitors, its login off) → signed in to Berlina with two
#   factors, Kuma opens with no second login → a backup reports to Kuma → `berlina app add charlie` → Charlie signs
#   in through Berlina (OIDC), its provider and starter assistants loaded → Kuma watches Charlie too → install again
#   changes nothing → backup, lose Charlie's accounts, restore → app remove / add keeps the data, --purge doesn't.
# Charlie's provider is tests/install/fake-ai.mjs (no key, no real model): it calls the market's catalog tools, so
# the Market assistant is checked end to end (LibreChat → Berlina's catalog over MCP → an install request).
# Needs: $REL (scripts/release.sh output), $IMAGE_TAR (docker save of its app image), the test names in /etc/hosts.
#   sudo REL=/tmp/rel IMAGE_TAR=/tmp/rel/app.tar bash tests/install/modules.sh
set -euo pipefail
cd "$(dirname "$0")"
REL=${REL:?} IMAGE_TAR=${IMAGE_TAR:?}
CA=/var/lib/berlina/secrets/caddy/root.crt
UA='Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'   # LibreChat bans scripted clients
JAR=/root/session.jar
pass() { printf '\033[32mPASS\033[0m %s\n' "$*"; }
fail() { printf '\033[31mFAIL\033[0m %s\n' "$*"; exit 1; }
app_image() { docker inspect -f '{{.Config.Image}}' berlina_app; }
kuma_sql() { # SQL against Kuma's database (a read-only copy of the volume's file, while Kuma runs)
  docker run --rm --user 0 --network none -v berlina_kuma_data:/k:ro --entrypoint node "$(app_image)" --disable-warning=ExperimentalWarning -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync("/k/kuma.db", { readOnly: true });
    console.log(Object.values(db.prepare(process.argv[1]).get())[0])' "$1"
}
mongo() { docker exec berlina_charlie_mongodb mongosh --quiet LibreChat --eval "$1" </dev/null; }
chat() { curl -sS --cacert $CA -A "$UA" -b $JAR -c $JAR "$@"; }
totp() { python3 -I -c '
import base64,hmac,hashlib,struct,sys,time
k=base64.b32decode(sys.argv[1]+"="*(-len(sys.argv[1])%8)); c=int(time.time())//30
h=hmac.new(k,struct.pack(">Q",c),hashlib.sha1).digest(); o=h[-1]&15
print("%06d"%((struct.unpack(">I",h[o:o+4])[0]&0x7fffffff)%1000000))' "$1"; }
sign_in() { # again, with the password and the TOTP 2fa.sh registered (Authelia keeps sessions in memory: a restart ends them)
  local A=(curl -sS --cacert $CA -b $JAR -c $JAR -H 'Content-Type: application/json')
  jq -n --arg p "$(cat /root/admin.pw)" '{username:"tester",password:$p}' | "${A[@]}" --data-binary @- https://auth.example.test/api/firstfactor | jq -e '.status == "OK"' >/dev/null || fail "first factor"
  sleep $((31 - $(date +%s) % 30))   # a TOTP code is never accepted twice
  jq -n --arg t "$(totp "$(cat $JAR.totp)")" '{token:$t}' | "${A[@]}" --data-binary @- https://auth.example.test/api/secondfactor/totp | jq -e '.status == "OK"' >/dev/null || fail "second factor"
}

head -c 24 /dev/urandom | base64 | tr -d '/+=' >/root/admin.pw; chmod 600 /root/admin.pw
printf 'sk-test-%s' "$(head -c 12 /dev/urandom | base64 | tr -d '/+=')" >/root/ai.key; chmod 600 /root/ai.key
cat >/root/answers.env <<'EOT'
DOMAIN=example.test
EXPOSURE=private
TIMEZONE=UTC
ADMIN_USER=tester
ADMIN_NAME=Test Admin
ADMIN_EMAIL=tester@example.test
ADMIN_PASSWORD_FILE=/root/admin.pw
DRIVES=
BACKUP_REPO=/mnt/backup/berlina
MODULES=kuma
EOT

echo "== 1. install with Uptime Kuma"
curl -fsSL "file://$REL/install.sh" | BERLINA_RELEASE_URL="file://$REL" sh -s -- --answers /root/answers.env --image-tar "$IMAGE_TAR" >/tmp/m1.log 2>&1 || { tail -40 /tmp/m1.log; fail "install"; }
[ "$(docker inspect -f '{{.State.Health.Status}}' berlina_kuma)" = healthy ] && pass "berlina_kuma healthy"
[ "$(kuma_sql "SELECT count(*) FROM monitor")" = 3 ] && pass "Kuma has 3 monitors (Berlina, sign-in, backups)" || fail "monitors: $(kuma_sql "SELECT group_concat(name) FROM monitor")"
[ "$(kuma_sql "SELECT value FROM setting WHERE key = 'disableAuth'")" = true ] && pass "Kuma's own login is off" || fail "disableAuth"
grep -q 'kuma' /etc/berlina/berlina.yaml && pass "modules.kuma in the settings"

echo "== 2. Berlina's login in front of Kuma"
code=$(curl -sS --cacert $CA -o /dev/null -w '%{http_code} %{redirect_url}' https://status.example.test/)
[[ $code == 302\ https://auth.example.test/* ]] && pass "without a session: sent to Berlina's sign-in" || fail "without a session: $code"
JAR=$JAR bash ./2fa.sh tester /root/admin.pw >/tmp/m2.log 2>&1 || { cat /tmp/m2.log; fail "2FA"; }
page=$(curl -sS --cacert $CA -b $JAR -L -o /dev/null -w '%{http_code} %{url_effective}' https://status.example.test/)
[[ $page == "200 https://status.example.test/"* ]] && pass "signed in with two factors: Kuma's page opens ($page)" || fail "Kuma's page: $page"
cookie=$(awk '$6 == "authelia_session" {print "authelia_session=" $7}' $JAR)
said=$(docker run --rm --network host -v "$PWD:/t:ro" -v "$CA:/ca.crt:ro" -e NODE_EXTRA_CA_CERTS=/ca.crt --entrypoint node "$(app_image)" /t/kuma-socket.mjs wss://status.example.test "$cookie")
[ "$said" = autoLogin ] && pass "Kuma's live connection: autoLogin (no second login)" || fail "Kuma said: $said"
[ "$(curl -sS --cacert $CA -o /dev/null -w '%{http_code}' https://status.example.test/api/push/nothing)" = 404 ] && pass "push addresses need no login (404 for an unknown token, not a redirect)"

echo "== 3. a backup reports to Kuma"
berlina backup >/tmp/m3.log 2>&1 || { cat /tmp/m3.log; fail "backup"; }
grep -q 'Uptime Kuma' /tmp/m3.log && [ "$(kuma_sql "SELECT count(*) FROM heartbeat h JOIN monitor m ON m.id = h.monitor_id WHERE m.type = 'push' AND h.status = 1")" -ge 1 ] && pass "the backups monitor got its heartbeat" || fail "no heartbeat"

echo "== 4. berlina app add charlie"
berlina app add charlie --ai-provider openai-compatible --ai-url http://ai.example.test:8099/v1 --ai-model test-model --ai-key-file /root/ai.key >/tmp/m4.log 2>&1 || { tail -40 /tmp/m4.log; fail "app add charlie"; }
sign_in   # adding an app restarts Authelia (its configuration changed), which ends the sessions
for c in berlina_charlie berlina_charlie_mongodb; do [ "$(docker inspect -f '{{.State.Health.Status}}' $c)" = healthy ] || fail "$c not healthy"; done
pass "Charlie and its database healthy"
grep -rqF "$(cat /root/ai.key)" /etc/berlina /opt/berlina /var/lib/berlina/logs && fail "the AI key is in the settings or a log"
pass "the AI key is only in the secrets"
final=$(chat -o /dev/null -L -w '%{url_effective} %{http_code}' https://chat.example.test/oauth/openid)
[[ $final == https://chat.example.test/* ]] && [[ $final == *200 ]] && pass "Sign in with Berlina: back on Charlie ($final)" || fail "OIDC ended at $final"
refresh=$(chat -X POST https://chat.example.test/api/auth/refresh)
[ "$(jq -r .user.email <<<"$refresh")" = tester@example.test ] && [ "$(jq -r .user.provider <<<"$refresh")" = openid ] && pass "Charlie's account: tester@example.test, made by the OpenID sign-in (no password of its own)" || fail "refresh: $(head -c 300 <<<"$refresh")"
TOKEN=$(jq -r .token <<<"$refresh")
chat -H "Authorization: Bearer $TOKEN" https://chat.example.test/api/endpoints | jq -e 'has("AI")' >/dev/null && pass "the provider's endpoint is there" || fail "endpoints: $(chat -H "Authorization: Bearer $TOKEN" https://chat.example.test/api/endpoints | head -c 300)"
specs=$(chat -H "Authorization: Bearer $TOKEN" https://chat.example.test/api/config | jq -r '[.modelSpecs.list[].name] | join(",")')
[ "$specs" = assistant,documents,market ] && pass "starter assistants: $specs" || fail "modelSpecs: $specs"
[ "$(kuma_sql "SELECT count(*) FROM monitor WHERE name = 'Charlie'")" = 1 ] && pass "Kuma watches Charlie too"
[ "$(curl -sS --cacert $CA -o /dev/null -w '%{http_code}' -A "$UA" https://chat.example.test/api/convos)" = 401 ] && pass "no session, no Charlie (401)" || fail "Charlie answers without a session"

echo "== 4b. the Market assistant: Berlina's catalog over MCP"
[ "$(curl -sS --cacert $CA -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' https://berlina.example.test/mcp/catalog)" = 401 ] && pass "the catalog needs Charlie's token (401 without it)" || fail "the catalog answers without the token"
tools=$(chat -H "Authorization: Bearer $TOKEN" https://chat.example.test/api/mcp/tools)
grep -q search_apps <<<"$tools" && grep -q request_install <<<"$tools" && pass "Charlie sees the catalog's tools" || fail "MCP tools: $(head -c 400 <<<"$tools")"
# The "model": a small server on Charlie's network, by the name the provider settings use.
AI_LOG=/tmp/fake-ai; mkdir -p $AI_LOG; rm -f $AI_LOG/requests.jsonl
docker run -d --name fake-ai --user 0 --network berlina_charlie --network-alias ai.example.test -v "$PWD:/t:ro" -v $AI_LOG:/log --entrypoint node "$(app_image)" /t/fake-ai.mjs 8099 /log/requests.jsonl >/dev/null
sleep 2
market() { # TEXT: one message to the Market assistant, as Charlie's web page sends it
  jq -n --arg t "$1" --arg id "$(cat /proc/sys/kernel/random/uuid)" '{text:$t, sender:"User", isCreatedByUser:true, messageId:$id,
    parentMessageId:"00000000-0000-0000-0000-000000000000", conversationId:null, endpoint:"AI", endpointType:"custom", model:"test-model", spec:"market"}' |
    chat -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' --data-binary @- https://chat.example.test/api/agents/chat/AI
}
wait_log() { # JQ-FILTER: until a request to the "model" matches it (60 s)
  for _ in $(seq 60); do [ -s $AI_LOG/requests.jsonl ] && jq -se "any(.[]; $1)" $AI_LOG/requests.jsonl >/dev/null && return 0; sleep 1; done; return 1
}
said=$(market 'Queremos saber cuándo se cae nuestra web; ahora usamos UptimeRobot')
wait_log '.tools | any(contains("search_apps"))' && pass "the Market assistant offers the model the catalog's tools" || { echo "$said"; cat $AI_LOG/requests.jsonl 2>/dev/null | tail -3; docker logs --tail 40 berlina_charlie; fail "no request with the catalog's tools"; }
wait_log '.system | contains("estimate_savings")' && pass "with the Market assistant's instructions" || fail "instructions: $(jq -r .system $AI_LOG/requests.jsonl | head -c 300)"
wait_log '.roles[-1] == "tool" and (.last | contains("Uptime Kuma"))' && pass "the model's search_apps call came back from Berlina's catalog with Uptime Kuma" || { tail -2 $AI_LOG/requests.jsonl; docker logs --tail 40 berlina_charlie; fail "no catalog result"; }
market 'INSTALL: Kuma, por favor' >/dev/null
lead() { docker exec berlina_app node --disable-warning=ExperimentalWarning -e '
  const { DatabaseSync } = require("node:sqlite");
  const r = new DatabaseSync("/data/berlina.sqlite", { readOnly: true }).prepare("SELECT email, apps_json FROM leads").all();
  console.log(r.map((x) => x.email + " " + x.apps_json).join("\n"))'; }
for _ in $(seq 60); do [ -n "$(lead)" ] && break; sleep 1; done
[ "$(lead)" = 'tester@example.test ["kuma"]' ] && pass "an install request reached Berlina, from tester@example.test (LibreChat says who asks)" || { lead; tail -2 $AI_LOG/requests.jsonl; fail "no install request in Berlina"; }
docker rm -f fake-ai >/dev/null

echo "== 5. install again: nothing changes"
snap() { docker ps -a --format '{{.Names}} {{.ID}}' | sort; sha256sum /opt/berlina/compose.override.yaml /opt/berlina/authelia/generated/configuration.yml /etc/berlina/berlina.yaml; find /opt/berlina/modules -path '*/generated/*' -type f -exec sha256sum {} + | sort; find /var/lib/berlina/secrets -type f -exec sha256sum {} + | sort; kuma_sql "SELECT count(*) FROM monitor"; }
snap >/tmp/before
berlina install >/tmp/m5.log 2>&1 || { tail -30 /tmp/m5.log; fail "install again"; }
snap >/tmp/after
diff /tmp/before /tmp/after && pass "same containers, files, secrets and monitors"

echo "== 6. backup, lose Charlie's accounts, restore"
berlina backup >/tmp/m6.log 2>&1 || { cat /tmp/m6.log; fail "backup"; }
grep -q 'Charlie: database dump' /tmp/m6.log && pass "Charlie's database dumped into the backup"
mongo 'db.users.deleteMany({})' >/dev/null
[ "$(mongo 'db.users.countDocuments()')" = 0 ] || fail "accounts not deleted"
berlina restore --yes >/tmp/m6b.log 2>&1 || { tail -30 /tmp/m6b.log; fail "restore"; }
[ "$(mongo 'db.users.countDocuments({ email: "tester@example.test" })')" = 1 ] && pass "Charlie's account is back" || fail "account not restored"
[ "$(kuma_sql "SELECT count(*) FROM monitor")" = 4 ] && pass "Kuma's monitors are there"

echo "== 7. app remove / add / remove --purge"
berlina app remove charlie >/tmp/m7.log 2>&1 || { cat /tmp/m7.log; fail "app remove"; }
[ -z "$(docker ps -aq --filter name=berlina_charlie)" ] && docker volume inspect berlina_charlie_mongo >/dev/null && pass "Charlie removed, its data kept"
! grep -q 'charlie:' /etc/berlina/berlina.yaml && grep -q 'kuma:' /etc/berlina/berlina.yaml && pass "settings: charlie out, kuma still in"
berlina app add charlie --ai-provider openai-compatible --ai-url http://ai.example.test:8099/v1 --ai-model test-model --ai-key-file /root/ai.key >/tmp/m7b.log 2>&1 || { tail -30 /tmp/m7b.log; fail "app add again"; }
[ "$(mongo 'db.users.countDocuments({ email: "tester@example.test" })')" = 1 ] && pass "added again: the account was kept"
berlina app remove kuma --purge >/tmp/m7c.log 2>&1 || { cat /tmp/m7c.log; fail "remove --purge"; }
! docker volume inspect berlina_kuma_data >/dev/null 2>&1 && [ ! -e /var/lib/berlina/secrets/kuma ] && pass "kuma --purge: its volume and secrets are gone"
berlina doctor >/tmp/m8.log 2>&1 || { cat /tmp/m8.log; fail "doctor"; }
pass "doctor: no problems"
echo "ALL PASSED"
