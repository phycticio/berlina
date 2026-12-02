#!/bin/bash
# Puts Berlina's login in front of Akaunting (crm.mody.es) and closes Akaunting's port 8080 to the LAN.
# Akaunting's own login stays, so you log in twice: Berlina (admins, second factor), then Akaunting.
# Run on the server:
#   bash <project_dir>/scripts/sso-akaunting.sh          apply (Akaunting down ~10-20 s, Kuma ~40 s)
#   bash <project_dir>/scripts/sso-akaunting.sh --undo   as before: no Berlina login, port 8080 open to the LAN
#
# What it does:
# 1. NPM host crm.mody.es: every path goes through Authelia first (forward-auth, admins only, 2FA). Nothing
#    is exempt: Charlie's Akaunting MCP talks to http://host.docker.internal:8080 directly (never through
#    NPM), and the NPM logs since October show no customer portal, signed-invoice or API use from outside
#    (only scanners). Old host settings saved in <control_dir>/backups/npm-host-crm.json.
# 2. Port 8080 was published on every interface, so anyone on the home Wi-Fi reached Akaunting without
#    Berlina. It is now on 127.0.0.1 only (apps.akaunting/compose.yml, backup
#    compose.yml.before-berlina-akaunting) and the Akaunting container is recreated (the database is not).
#    NPM and the MCP keep reaching it at host.docker.internal:8080.
# 3. Kuma's "Akaunting" monitor checked https://crm.mody.es, which now ends on Berlina's login page. It
#    now checks Akaunting's login page directly: http://host.docker.internal:8080/auth/login with the
#    headers Host: crm.mody.es and X-Forwarded-Proto: https (Akaunting answers 404 without them).
# Kuma is stopped meanwhile (its monitors have no retries). Nothing secret is printed.
#
# Careful when testing Akaunting by hand: its firewall blocks an IP after 5 requests without a
# User-Agent, and every container that goes through host.docker.internal:8080 (the MCP too) arrives from
# the same address (172.28.0.1). Always send a User-Agent.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS BERLINA_CONTROL APP_UPTIME_KUMA APP_AKAUNTING
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
KUMA="$APP_UPTIME_KUMA"
AKDIR="$APP_AKAUNTING"
NPM_URL=http://127.0.0.1:81
CREDS="$BERLINA_SECRETS/npm/credentials.json"
SAVED="$BERLINA_CONTROL/backups/npm-host-crm.json"
DOMAIN=crm.mody.es
UA="berlina-sso-akaunting"
OLD_MONITOR_URL=https://crm.mody.es
NEW_MONITOR_URL=http://host.docker.internal:8080/auth/login
NEW_MONITOR_HEADERS='{"Host": "crm.mody.es", "X-Forwarded-Proto": "https"}'
OPEN_PORT="      - '8080:80'"
LOCAL_PORT="      - '127.0.0.1:8080:80'   # loopback only (Berlina scripts/sso-akaunting.sh); NPM and Charlie's MCP use host.docker.internal:8080"
UNDO=0; [ "${1:-}" = --undo ] && UNDO=1
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
die() { echo "ERROR: $*" >&2; exit 1; }

# --- NPM API (same login flow as scripts/npm-setup.sh)
npm_api() {
  local method="$1" path="$2" code; shift 2
  code=$(curl -sS -m 120 -o "$WORK/body" -w '%{http_code}' -X "$method" "$@" "$NPM_URL/api$path") || die "cannot reach NPM"
  case "$code" in 2*) cat "$WORK/body" ;; *) die "$method $path returned HTTP $code: $(jq -r '.error.message // .' "$WORK/body" 2>/dev/null | head -c 300)" ;; esac
}
[ -r "$CREDS" ] || die "missing $CREDS"
TOKEN=$(jq '{identity: .email, secret: .password}' "$CREDS" | npm_api POST /tokens -H 'Content-Type: application/json' --data-binary @- | jq -r '.token // empty')
[ -n "$TOKEN" ] || die "NPM login did not return a token"
AUTH=(-H "Authorization: Bearer $TOKEN")
HOST_ID=$(npm_api GET /nginx/proxy-hosts "${AUTH[@]}" | jq -r --arg d "$DOMAIN" '[.[] | select(.domain_names | index($d))][0].id // empty')
[ -n "$HOST_ID" ] || die "no NPM proxy host for $DOMAIN"
set_host() { # JSON-PATCH
  npm_api PUT "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$1" >/dev/null
  npm_api GET "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" | jq -e '.meta.nginx_online != false' >/dev/null \
    || die "NPM rejected the config: $(npm_api GET "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" | jq -r '.meta.nginx_err')"
  echo "[npm] $DOMAIN (host #$HOST_ID) updated"
}

# --- Akaunting answering directly (with a User-Agent: see the firewall note above)
ak_login_code() { curl -s -o /dev/null -m 10 -w '%{http_code}' -A "$UA" -H "Host: $DOMAIN" -H 'X-Forwarded-Proto: https' "http://$1:8080/auth/login" || true; }

# --- Kuma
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
set_monitor() { # FROM-URL TO-URL TO-HEADERS-SQL (Kuma stopped)
  local n; n=$(kuma_sql "SELECT count(*) FROM monitor WHERE url = '$1'")
  if [ "$n" = 1 ]; then kuma_sql "UPDATE monitor SET url = '$2', headers = $3 WHERE url = '$1'"; echo "[kuma] the Akaunting monitor now checks $2"
  else echo "[kuma] no monitor with url $1 (found $n); monitor left alone"; fi
}

# --- Akaunting's port 8080
set_port_line() { # FROM TO; recreates the Akaunting container when the line changes
  grep -qxF "$2" "$AKDIR/compose.yml" && { echo "[akaunting] port 8080 already as wanted"; return 0; }
  [ "$(grep -cxF "$1" "$AKDIR/compose.yml")" = 1 ] || die "expected exactly one line \"$1\" in $AKDIR/compose.yml"
  [ -e "$AKDIR/compose.yml.before-berlina-akaunting" ] || cp -p "$AKDIR/compose.yml" "$AKDIR/compose.yml.before-berlina-akaunting"
  /usr/bin/python3 -I - "$AKDIR/compose.yml" "$1" "$2" <<'PY'
import sys
path, old, new = sys.argv[1:]
lines = open(path).read().split('\n')
lines = [new if l == old else l for l in lines]
open(path, 'w').write('\n'.join(lines))
PY
  (cd "$AKDIR" && docker compose config -q) || { cp -p "$AKDIR/compose.yml.before-berlina-akaunting" "$AKDIR/compose.yml"; die "Akaunting compose.yml check failed; restored"; }
  echo "[akaunting] recreating the Akaunting container (its database keeps running)..."
  (cd "$AKDIR" && docker compose up -d --pull never --no-deps akaunting 2>&1 | tail -1)
  for _ in $(seq 1 90); do
    [ "$(ak_login_code 127.0.0.1)" = 200 ] && { echo "[akaunting] answering again"; return 0; }
    sleep 1
  done
  die "Akaunting did not answer within 90 s: docker logs akaunting-akaunting-1 (undo: $0 --undo)"
}

if [ $UNDO = 1 ]; then
  [ -s "$SAVED" ] || die "no $SAVED to restore NPM from"
  set_host "$(jq '{forward_host, forward_port, access_list_id, advanced_config}' "$SAVED")"
  (cd "$KUMA" && docker compose stop >/dev/null 2>&1)
  set_monitor "$NEW_MONITOR_URL" "$OLD_MONITOR_URL" NULL
  set_port_line "$LOCAL_PORT" "$OPEN_PORT"
  kuma_start
  echo "Done: $DOMAIN has only Akaunting's own login again, and port 8080 is open to the LAN."
  exit 0
fi

# 0. Save the current host settings once (the undo uses them).
mkdir -p "$(dirname "$SAVED")"; chmod 700 "$(dirname "$SAVED")"
[ -s "$SAVED" ] || { npm_api GET "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" >"$SAVED"; chmod 600 "$SAVED"; echo "[npm] saved the current host settings to $SAVED"; }

# 1. The NPM host.
read -r -d '' ADVANCED <<'NGINX' || true
# Berlina forward-auth (scripts/sso-akaunting.sh): every path goes through Authelia (admins with 2FA)
# before Akaunting's own login. Charlie's Akaunting MCP doesn't come this way (host.docker.internal:8080).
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

location / {
    auth_request /internal/authelia/authz;
    auth_request_set $berlina_redirect $upstream_http_location;
    error_page 401 =302 $berlina_redirect;
    add_header Strict-Transport-Security $hsts_header always;
    include conf.d/include/proxy.conf;
}
NGINX
set_host "$(jq -n --arg a "$ADVANCED" '{access_list_id: 0, advanced_config: $a}')"

# 2 and 3. With Kuma stopped: its Akaunting monitor, then port 8080 (Akaunting recreated), then Kuma back.
(cd "$KUMA" && docker compose stop >/dev/null 2>&1)
set_monitor "$OLD_MONITOR_URL" "$NEW_MONITOR_URL" "'$NEW_MONITOR_HEADERS'"
set_port_line "$OPEN_PORT" "$LOCAL_PORT"
kuma_start

# --- checks
sleep 2
fail=0
check() { if [ "$2" = ok ]; then echo "[check] $1"; else echo "[check] FAILED: $1 ($3)" >&2; fail=1; fi; }
for p in / /auth/login /1/banking/transactions /api/ping /livewire/update /1/signed/invoices/1; do
  r=$(curl -s -o /dev/null -A "$UA" -w '%{http_code} %{redirect_url}' "https://$DOMAIN$p")
  [[ $r == "302 https://auth.mody.es/"* ]] && check "https://$DOMAIN$p asks for the Berlina login" ok || check "$p gated" no "$r"
done
r=$(curl -s -o /dev/null -A "$UA" -w '%{http_code} %{redirect_url}' -X POST -d 'email=x' "https://$DOMAIN/auth/login")
[[ $r == "302 https://auth.mody.es/"* ]] && check "Akaunting's login form (POST) is behind the Berlina login" ok || check "POST /auth/login gated" no "$r"
# Port 8080: real connections to the Mac's LAN addresses (Colima's forwarder may still list *:8080).
r=""
for ip in $(ifconfig | awk '$1 == "inet" && $2 !~ /^127\./ {print $2}'); do
  [[ "$(ak_login_code "$ip")" == [1-5]* ]] && r="$r $ip"
done
[ -z "$r" ] && check "Akaunting's port 8080 doesn't answer on the Mac's LAN addresses" ok || check "port 8080 closed to the LAN" no "answers on$r"
r=$(ak_login_code 127.0.0.1)
[ "$r" = 200 ] && check "Akaunting answers on 127.0.0.1:8080" ok || check "Mac to Akaunting" no "$r"
r=$(docker exec charlie_akaunting_mcp node -e "require('http').get({host:'host.docker.internal',port:8080,path:'/auth/login',headers:{Host:'$DOMAIN','X-Forwarded-Proto':'https','User-Agent':'$UA'}},r=>{console.log(r.statusCode);r.resume()}).on('error',e=>console.log('ERR '+e.message))")
[ "$r" = 200 ] && check "Charlie's Akaunting MCP container still reaches Akaunting (host.docker.internal:8080)" ok || check "MCP to Akaunting" no "$r"
r=$(docker exec -w /app uptime_kuma node -e "require('axios').get('$NEW_MONITOR_URL',{headers:{Host:'$DOMAIN','X-Forwarded-Proto':'https','User-Agent':'Uptime-Kuma'},maxRedirects:0,validateStatus:()=>true}).then(r=>console.log(r.status)).catch(e=>console.log('ERR '+e.message))")
[ "$r" = 200 ] && check "Kuma reaches Akaunting's login page" ok || check "Kuma to Akaunting" no "$r"
[ $fail = 0 ] || die "some checks failed; undo with: $0 --undo"
echo "Done."
