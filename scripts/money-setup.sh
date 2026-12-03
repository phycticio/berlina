#!/bin/bash
# Puts the money apps on the internet behind Berlina's login (PLAN-money.md), and adds their Kuma monitors.
#   investments.mody.es -> host.docker.internal:8430 (Ghostfolio)   } wildcard certificate *.mody.es (#11)
#   money.mody.es       -> host.docker.internal:8431 (Firefly III)  }
# Every path goes through Authelia first (forward-auth: admins and money-write, second factor), then the app's
# own login. Nothing is exempt: Berlina and Kuma talk to the apps directly (host.docker.internal), never via NPM.
# Run on the server, after scripts/money-up.sh and after deploying Authelia's rules for both hosts:
#   bash <project_dir>/scripts/money-setup.sh          create or update the hosts and monitors (Kuma down ~40 s)
#   bash <project_dir>/scripts/money-setup.sh --undo   delete the two hosts and the two monitors
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS APP_UPTIME_KUMA
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
NPM_URL=http://127.0.0.1:81
CREDS="$BERLINA_SECRETS/npm/credentials.json"
WILDCARD_MODY_ES=11
UA="berlina-money-setup"
HOSTS=("investments.mody.es 8430 Ghostfolio /api/v1/health" "money.mody.es 8431 Firefly /health")
UNDO=0; [ "${1:-}" = --undo ] && UNDO=1
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
die() { echo "ERROR: $*" >&2; exit 1; }

# --- NPM API (same login flow as scripts/npm-setup.sh)
api() {
  local method="$1" path="$2" code; shift 2
  code=$(curl -sS -m 300 -o "$WORK/body" -w '%{http_code}' -X "$method" "$@" "$NPM_URL/api$path") || die "cannot reach NPM"
  case "$code" in 2*) cat "$WORK/body" ;; *) die "$method $path returned HTTP $code: $(jq -r '.error.message // .' "$WORK/body" 2>/dev/null | head -c 300)" ;; esac
}
[ -r "$CREDS" ] || die "missing $CREDS"
TOKEN=$(jq '{identity: .email, secret: .password}' "$CREDS" | api POST /tokens -H 'Content-Type: application/json' --data-binary @- | jq -r '.token // empty')
[ -n "$TOKEN" ] || die "NPM login did not return a token"
AUTH=(-H "Authorization: Bearer $TOKEN")
host_id() { api GET /nginx/proxy-hosts "${AUTH[@]}" | jq -r --arg d "$1" '[.[] | select(.domain_names | index($d))][0].id // empty'; }

# --- Kuma (stopped while its database is changed; its monitors have no retries)
KUMA="$APP_UPTIME_KUMA"
KUMA_IMAGE=$(docker inspect uptime_kuma --format '{{.Config.Image}}')
kuma_sql() { docker run --rm --user 1000:1000 --entrypoint sqlite3 -v uptime-kuma_data:/app/data "$KUMA_IMAGE" /app/data/kuma.db "$1"; }
kuma_start() {
  (cd "$KUMA" && docker compose up -d 2>&1 | tail -1)
  for _ in $(seq 1 45); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' uptime_kuma 2>/dev/null)" = healthy ] && { echo "[kuma] healthy again"; return 0; }
    sleep 2
  done
  die "Kuma did not become healthy within 90 s: docker logs uptime_kuma"
}

if [ $UNDO = 1 ]; then
  for h in "${HOSTS[@]}"; do
    read -r domain _ _ _ <<<"$h"; id=$(host_id "$domain")
    [ -n "$id" ] && { api DELETE "/nginx/proxy-hosts/$id" "${AUTH[@]}" >/dev/null; echo "[npm] deleted $domain (host #$id)"; } || echo "[npm] $domain: no host"
  done
  (cd "$KUMA" && docker compose stop >/dev/null 2>&1)
  kuma_sql "DELETE FROM monitor_notification WHERE monitor_id IN (SELECT id FROM monitor WHERE name IN ('Ghostfolio','Firefly III'));
            DELETE FROM monitor WHERE name IN ('Ghostfolio','Firefly III');"
  echo "[kuma] monitors removed"
  kuma_start
  exit 0
fi

# --- preconditions
api GET "/nginx/certificates/$WILDCARD_MODY_ES" "${AUTH[@]}" | jq -e '.domain_names | index("*.mody.es")' >/dev/null \
  || die "certificate #$WILDCARD_MODY_ES is not the *.mody.es wildcard any more; update WILDCARD_MODY_ES"
for h in "${HOSTS[@]}"; do
  read -r domain port _ path <<<"$h"
  c=$(curl -s -o /dev/null -m 10 -w '%{http_code}' "http://127.0.0.1:$port$path" || true)
  [[ $c == 200 ]] || die "$domain's app doesn't answer on 127.0.0.1:$port$path ($c); run scripts/money-up.sh first"
done
docker exec berlina_authelia grep -q 'money.mody.es' /config/configuration.yml \
  || die "Authelia has no rule for the money hosts yet: deploy Berlina and restart Authelia first (see README → Money)"

# --- 1. NPM hosts
# One login (PLAN-money.md → Login): after Authelia, NPM
#   - sends Firefly the gate's secret, so the gate (money/gate/) signs in the household Firefly account;
#   - signs Ghostfolio in with the household security token: https://investments.mody.es/ serves a small page that
#     asks /berlina-sso/token for a fresh session token (NPM swaps the security token for it, server side) and
#     stores it where Ghostfolio keeps its own ("auth-token"), then opens /es/. Ghostfolio's own login still works.
# Both secrets end up in NPM's database and generated config, next to the certificates' private keys.
GATE_SECRET=$(sed -n 's/^MONEY_GATE_SECRET=//p' "$BERLINA_SECRETS/money/gate.env" 2>/dev/null || true)
[[ $GATE_SECRET =~ ^[A-Za-z0-9]{32,}$ ]] || die "no gate secret in $BERLINA_SECRETS/money/gate.env; run scripts/money-up.sh first"
GF_TOKEN=$(tr -d '[:space:]' <"$BERLINA_SECRETS/money/ghostfolio-security.token" 2>/dev/null || true)
[[ $GF_TOKEN =~ ^[A-Za-z0-9]{16,}$ ]] || die "no Ghostfolio security token in $BERLINA_SECRETS/money/ghostfolio-security.token"

read -r -d '' AUTHZ <<'NGINX' || true
# Berlina forward-auth (scripts/money-setup.sh): every path goes through Authelia (admins and money-write,
# second factor) first. Berlina and Kuma reach the app directly, never this way.
location = /internal/authelia/authz {
    internal;
    proxy_pass http://host.docker.internal:9091/api/authz/auth-request;
    proxy_pass_request_body off;
    proxy_set_header Content-Length "";
    proxy_set_header Connection "";
    proxy_set_header X-Original-Method $request_method;
    proxy_set_header X-Original-URL https://$http_host$request_uri;
    proxy_set_header X-Forwarded-For $remote_addr;
}
NGINX
GATED='    auth_request /internal/authelia/authz;
    auth_request_set $berlina_redirect $upstream_http_location;
    error_page 401 =302 $berlina_redirect;'

# Ghostfolio: the sign-in page (no "$" in it: nginx would read it as a variable) and the token swap.
GF_PAGE='<!doctype html><meta charset=utf-8><title>Ghostfolio</title><p style=font-family:sans-serif>Entrando…</p><script>fetch("/berlina-sso/token",{headers:{"X-Berlina-SSO":"1"},cache:"no-store"}).then(function(r){if(!r.ok)throw r.status;return r.json()}).then(function(d){localStorage.setItem("auth-token",d.authToken);sessionStorage.setItem("auth-token",d.authToken)}).catch(function(){}).then(function(){location.replace("/es/")})</script>'
ADV_GHOSTFOLIO="$AUTHZ

# Opening the site signs in the household account (one login, see above).
location = / {
$GATED
    # \"return\" would answer before Authelia is asked; try_files runs after it, then hands over to the page.
    try_files /berlina-sso-no-such-file @berlina_sso_page;
}
location @berlina_sso_page {
    add_header Cache-Control \"no-store\" always;
    add_header Strict-Transport-Security \$hsts_header always;
    default_type text/html;
    return 200 '$GF_PAGE';
}

location = /berlina-sso/token {
$GATED
    # Only the page above asks (a custom header can't be sent cross-site without CORS allowing it).
    if (\$http_x_berlina_sso != \"1\") { return 403; }
    proxy_method POST;
    proxy_set_header Content-Type application/json;
    proxy_set_header Cookie \"\";
    proxy_set_header Authorization \"\";
    proxy_set_body '{\"accessToken\":\"$GF_TOKEN\"}';
    proxy_pass http://host.docker.internal:8430/api/v1/auth/anonymous;
    proxy_hide_header Access-Control-Allow-Origin;
    proxy_hide_header Access-Control-Allow-Credentials;
    add_header Cache-Control \"no-store\" always;
}

location / {
$GATED
    add_header Strict-Transport-Security \$hsts_header always;
    # Ghostfolio imports can be a few MB.
    client_max_body_size 32m;
    include conf.d/include/proxy.conf;
}"

ADV_FIREFLY="$AUTHZ

location / {
$GATED
    add_header Strict-Transport-Security \$hsts_header always;
    # The gate signs in the household account only when this secret comes with the request (one login).
    proxy_set_header X-Berlina-Gate \"$GATE_SECRET\";
    # Bank CSV files can be a few MB.
    client_max_body_size 32m;
    include conf.d/include/proxy.conf;
}"

for h in "${HOSTS[@]}"; do
  read -r domain port _ _ <<<"$h"
  id=$(host_id "$domain")
  if [ "$domain" = money.mody.es ]; then ADVANCED="$ADV_FIREFLY"; else ADVANCED="$ADV_GHOSTFOLIO"; fi
  payload=$(jq -n --arg d "$domain" --argjson p "$port" --argjson c "$WILDCARD_MODY_ES" --arg a "$ADVANCED" \
    '{domain_names: [$d], forward_scheme: "http", forward_host: "host.docker.internal", forward_port: $p,
      certificate_id: $c, ssl_forced: true, http2_support: true, hsts_enabled: true, hsts_subdomains: false,
      block_exploits: true, allow_websocket_upgrade: true, caching_enabled: false, access_list_id: 0,
      advanced_config: $a, meta: {}, locations: []}')
  if [ -n "$id" ]; then
    api PUT "/nginx/proxy-hosts/$id" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$payload" >/dev/null
    echo "[npm] $domain: updated host #$id -> :$port"
  else
    id=$(api POST /nginx/proxy-hosts "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$payload" | jq -r .id)
    echo "[npm] $domain: created host #$id -> :$port"
  fi
  api GET "/nginx/proxy-hosts/$id" "${AUTH[@]}" | jq -e '.meta.nginx_online != false' >/dev/null \
    || die "NPM rejected the config for $domain: $(api GET "/nginx/proxy-hosts/$id" "${AUTH[@]}" | jq -r '.meta.nginx_err')"
done

# --- 2. Kuma monitors: copies of the Akaunting monitor (same group, interval and notifications), checking the
#        apps directly. Skipped when a monitor with that name exists.
need=0
for h in "${HOSTS[@]}"; do read -r _ _ name _ <<<"$h"; [ "$name" = Firefly ] && name="Firefly III"
  [ "$(docker run --rm --user 1000:1000 --entrypoint sqlite3 -v uptime-kuma_data:/app/data "$KUMA_IMAGE" -readonly /app/data/kuma.db "SELECT count(*) FROM monitor WHERE name = '$name'")" = 0 ] && need=1
done
if [ $need = 1 ]; then
  (cd "$KUMA" && docker compose stop >/dev/null 2>&1)
  for h in "${HOSTS[@]}"; do
    read -r _ port name path <<<"$h"; [ "$name" = Firefly ] && name="Firefly III"
    [ "$(kuma_sql "SELECT count(*) FROM monitor WHERE name = '$name'")" = 0 ] || { echo "[kuma] $name: exists"; continue; }
    src=$(kuma_sql "SELECT id FROM monitor WHERE name = 'Akaunting' AND type = 'http' LIMIT 1")
    [ -n "$src" ] || { (cd "$KUMA" && docker compose up -d >/dev/null 2>&1); die "no Akaunting monitor to copy"; }
    kuma_sql "CREATE TEMP TABLE t AS SELECT * FROM monitor WHERE id = $src;
              UPDATE t SET id = NULL, name = '$name', url = 'http://host.docker.internal:$port$path', headers = NULL, description = 'Added by Berlina scripts/money-setup.sh';
              INSERT INTO monitor SELECT * FROM t;
              INSERT INTO monitor_notification (monitor_id, notification_id)
                SELECT (SELECT max(id) FROM monitor WHERE name = '$name'), notification_id FROM monitor_notification WHERE monitor_id = $src;"
    echo "[kuma] $name: monitor added (http://host.docker.internal:$port$path)"
  done
  kuma_start
else
  echo "[kuma] both monitors exist"
fi

# --- checks (from outside, through NPM)
sleep 2
fail=0
check() { if [ "$2" = ok ]; then echo "[check] $1"; else echo "[check] FAILED: $1 ($3)" >&2; fail=1; fi; }
for h in "${HOSTS[@]}"; do
  read -r domain _ _ _ <<<"$h"
  for p in / /api/v1/health /login /api/v1/about /register /berlina-sso/token; do
    r=$(curl -s -o /dev/null -A "$UA" -H 'X-Berlina-SSO: 1' -m 20 -w '%{http_code} %{redirect_url}' "https://$domain$p")
    [[ $r == "302 https://auth.mody.es/"* ]] && check "https://$domain$p asks for the Berlina login" ok || check "$domain$p gated" no "$r"
  done
  r=$(curl -s -o /dev/null -A "$UA" -m 20 -w '%{http_code} %{redirect_url}' -X POST -d 'x=1' "https://$domain/api/v1/auth/anonymous")
  [[ $r == "302 https://auth.mody.es/"* ]] && check "POST https://$domain/api/… is behind the Berlina login" ok || check "POST gated" no "$r"
done
[ $fail = 0 ] || die "some checks failed; undo with: $0 --undo"
echo "Done."
