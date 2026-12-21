#!/usr/bin/env bash
# `berlina apps check` on a fresh install (install-test): a connected app's level, what Berlina knows of the
# server, and a file with a mistake. Run as root after the install.
set -euo pipefail
fail() { echo "FAIL: $1" >&2; exit 1; }
D=/etc/berlina/apps.d
cleanup() { docker rm -f demo-web >/dev/null 2>&1 || true; rm -f "$D/demo.yaml" "$D/broken.yaml"; }
trap cleanup EXIT

# An app Berlina doesn't run: its own container, published on the host's loopback.
docker run -d --name demo-web --label com.docker.compose.project=demo -p 127.0.0.1:8099:80 nginx:1.27-alpine >/dev/null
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

printf 'name: Broken\nruns: sometimes\n' >"$D/broken.yaml"
if berlina apps check >/tmp/apps.txt 2>&1; then fail "a bad file should make it exit 1"; fi
grep -q 'broken.yaml: runs must be one of' /tmp/apps.txt || { cat /tmp/apps.txt; fail "the bad file isn't named"; }
echo "apps check: all good"
