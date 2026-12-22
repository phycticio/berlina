#!/usr/bin/env bash
# `berlina apps check` on a fresh install (install-test): a connected app's level, what Berlina knows of the
# server, and a file with a mistake; then `berlina install` puts the app on the home page and writes its rules into
# Authelia, which answers as the file says, and Berlina's Caddy publishes it (phase 11.5). Run as root after the
# install (and tests/install/2fa.sh).
set -euo pipefail
fail() { echo "FAIL: $1" >&2; exit 1; }
D=/etc/berlina/apps.d
cleanup() {
  docker rm -f demo-web >/dev/null 2>&1 || true
  docker network disconnect demo_net berlina_caddy >/dev/null 2>&1 || true
  docker network rm demo_net >/dev/null 2>&1 || true
  rm -f "$D/demo.yaml" "$D/broken.yaml" /root/demo-pat.pw /root/demo-pat.jar
}
trap cleanup EXIT

# An app Berlina doesn't run: its own container on its own network, published on the host's loopback. It answers
# every path with the request's headers, so the test sees what reaches the app.
docker network create demo_net >/dev/null
docker run -d --name demo-web --network demo_net --label com.docker.compose.project=demo -p 127.0.0.1:8099:80 traefik/whoami:v1.10.3 >/dev/null
for _ in $(seq 1 30); do curl -fs http://127.0.0.1:8099/ >/dev/null && break; sleep 1; done
mkdir -p "$D"
cat >"$D/demo.yaml" <<'EOF'
name: Demo
runs: compose
compose_project: demo
upstream: http://127.0.0.1:8099
health: /
backup: false
EOF

out=$(berlina apps check --json)
echo "$out"
[ "$(jq -r '.apps[] | select(.id == "demo") | .level' <<<"$out")" = 2 ] || fail "demo should be level 2 (watched needs Kuma)"
jq -e '.apps[] | select(.id == "demo") | .steps[] | select(.step == "watched") | .notes | any(test("Kuma"))' <<<"$out" >/dev/null || fail "the missing Kuma monitor isn't named"
[ "$(jq -r '.coverage.loose | length' <<<"$out")" = 0 ] || fail "every container should be Berlina's or the demo's"
berlina apps check | tee /tmp/apps.txt
grep -q '100%' /tmp/apps.txt || fail "the summary should say 100%"

docker stop demo-web >/dev/null
out=$(berlina apps check --json)
jq -e '.apps[] | select(.id == "demo") | .steps[] | select(.step == "watched") | .notes | any(test("Stopped containers: demo-web"))' <<<"$out" >/dev/null || fail "a stopped container isn't named"
docker start demo-web >/dev/null   # Caddy reaches it by name below

printf 'name: Broken\nruns: sometimes\n' >"$D/broken.yaml"
if berlina apps check >/tmp/apps.txt 2>&1; then fail "a bad file should make it exit 1"; fi
grep -q 'broken.yaml: runs must be one of' /tmp/apps.txt || { cat /tmp/apps.txt; fail "the bad file isn't named"; }
rm -f "$D/broken.yaml"

# On the home page: `berlina install` renders the settings again, the connected apps' entries with them.
echo 'launcher: { url: "http://127.0.0.1:8099", description: Demo site, order: 0 }' >>"$D/demo.yaml"
berlina install >/tmp/apps-install.log 2>&1 || { tail -30 /tmp/apps-install.log; fail "install with a connected app"; }
grep -qF '"id":"demo","name":"Demo","url":"http://127.0.0.1:8099"' /opt/berlina/compose.override.yaml || fail "the demo isn't in the launcher (BERLINA_APPS)"
# A bad file stops the install before anything changes, like a mistake in berlina.yaml.
printf 'name: Broken\nruns: sometimes\n' >"$D/broken.yaml"
before=$(sha256sum /opt/berlina/compose.override.yaml)
if berlina install >/tmp/apps-install.log 2>&1; then fail "install should stop at a bad app file"; fi
grep -q 'broken.yaml: runs must be one of' /tmp/apps-install.log || { tail -20 /tmp/apps-install.log; fail "install doesn't name the bad file"; }
[ "$(sha256sum /opt/berlina/compose.override.yaml)" = "$before" ] || fail "a bad app file changed the generated files"
rm -f "$D/broken.yaml"
berlina install >/tmp/apps-install.log 2>&1 || { tail -30 /tmp/apps-install.log; fail "install after removing the bad file"; }

# Berlina's login in front, from the file (phase 11.3): admins with two factors, family may only read, /share/ open.
# Caddy publishes it on its network (11.5), and its old address sends people on.
cat >"$D/demo.yaml" <<'EOF'
name: Demo
runs: compose
compose_project: demo
upstream: demo-web:80
health: /
backup: false
launcher: { url: "http://127.0.0.1:8099", description: Demo site, order: 0 }
hosts: [demo.example.test]
sign_in: { mode: forward-auth, read_groups: [family], public: [/share/] }
proxy: { network: demo_net, redirect_from: [old-demo.example.test] }
monitor: false
EOF
berlina install >/tmp/apps-install.log 2>&1 || { tail -30 /tmp/apps-install.log; fail "install with the demo behind the login"; }
grep -q 'demo.example.test' /opt/berlina/authelia/generated/configuration.yml || fail "the demo's rules aren't in Authelia's configuration"
# Authelia asked as a proxy asks it (auth-request): 200 lets the request through, 401 sends it to the login, 403 refuses.
authz() { # METHOD PATH [SESSION]
  (cd /opt/berlina && docker compose exec -T -e M="$1" -e U="https://demo.example.test$2" -e S="${3:-}" app node -e '
fetch("http://authelia:9091/api/authz/auth-request", { headers: { "X-Original-Method": process.env.M, "X-Original-URL": process.env.U, ...(process.env.S ? { Cookie: `authelia_session=${process.env.S}` } : {}) } })
  .then((r) => console.log(r.status), (e) => console.log(`error ${e.message}`))' </dev/null)
}
for _ in $(seq 1 30); do [ "$(authz GET /share/x)" = 200 ] && break; sleep 2; done
[ "$(authz GET /share/x)" = 200 ] || fail "a public path should open without the login (got $(authz GET /share/x))"
[ "$(authz GET /)" = 401 ] || fail "the demo should ask for the login (got $(authz GET /))"
# demopat, in family: one factor, then read but not write.
head -c 18 /dev/urandom | base64 | tr -d '/+=' >/root/demo-pat.pw
(cd /opt/berlina && BERLINA_NEW_PASSWORD=$(cat /root/demo-pat.pw) docker compose exec -T -e BERLINA_NEW_PASSWORD app node --disable-warning=ExperimentalWarning server/cli.ts create-user demopat --name 'Demo Pat' --email demopat@example.test --groups family </dev/null >/dev/null) || fail "create demopat"
sleep 2   # Authelia rereads the users file, and ignores changes within 0.5 s of the last one
jq -n --arg p "$(cat /root/demo-pat.pw)" '{username:"demopat",password:$p,keepMeLoggedIn:false}' |
  curl -sS --cacert /var/lib/berlina/secrets/caddy/root.crt -c /root/demo-pat.jar -H 'Content-Type: application/json' --data-binary @- https://auth.example.test/api/firstfactor >/dev/null
S=$(awk '$6 == "authelia_session" { print $7 }' /root/demo-pat.jar)
[ -n "$S" ] || fail "demopat couldn't sign in"
[ "$(authz GET / "$S")" = 200 ] || fail "family should read the demo (got $(authz GET / "$S"))"
[ "$(authz POST /form "$S")" = 403 ] || fail "family should not write to the demo (got $(authz POST /form "$S"))"

# Through Caddy, as a browser goes (phase 11.5).
web() { curl -sS --cacert /var/lib/berlina/secrets/caddy/root.crt --resolve demo.example.test:443:127.0.0.1 --resolve old-demo.example.test:443:127.0.0.1 "$@"; }
for _ in $(seq 1 30); do [ "$(web -o /dev/null -w '%{http_code}' https://demo.example.test/share/x)" = 200 ] && break; sleep 2; done
body=$(web -H 'Remote-User: mallory' -H 'Remote-Groups: admins' https://demo.example.test/share/x)
grep -q '^GET /share/x' <<<"$body" || { echo "$body"; fail "a public path should reach the demo without the login"; }
if grep -qi '^Remote-\(User\|Groups\): \(mallory\|admins\)' <<<"$body"; then echo "$body"; fail "a visitor's own Remote-User header reached the app"; fi
code=$(web -o /dev/null -w '%{http_code} %{redirect_url}' -H 'Remote-User: mallory' https://demo.example.test/)
case "$code" in 302\ https://auth.example.test/*) ;; *) fail "without a session the demo should send people to the login (got $code)";; esac
body=$(web -b "authelia_session=$S" -H 'Remote-User: mallory' https://demo.example.test/)
grep -qi '^Remote-User: demopat' <<<"$body" || { echo "$body"; fail "the signed-in user should reach the app as Remote-User"; }
grep -qi '^Remote-Groups: family' <<<"$body" || { echo "$body"; fail "the user's groups should reach the app"; }
[ "$(web -o /dev/null -w '%{http_code}' -b "authelia_session=$S" -X POST https://demo.example.test/form)" = 403 ] || fail "Caddy should refuse family's POST as Authelia says"
code=$(web -o /dev/null -w '%{http_code} %{redirect_url}' https://old-demo.example.test/a?b=1)
[ "$code" = '301 https://demo.example.test/a?b=1' ] || fail "the old address should send people on (got $code)"
docker exec berlina_app sh -c 'grep -c "\"host\":\"demo.example.test\"" /proxy-logs/caddy-app-demo_access.log' | grep -qv '^0$' || fail "Caddy's log for the demo should reach Berlina's app"
echo "apps check: all good"
