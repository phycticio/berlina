#!/bin/bash
# Puts Berlina's login in front of the Nginx Proxy Manager admin (npm.mody.cloud) and closes NPM's admin
# port 81 to the LAN. NPM's own login stays, so you log in twice: Berlina (admins, second factor), then NPM.
# Run on the server:
#   bash <project_dir>/scripts/sso-npm.sh          apply (every site down ~5-10 s, Kuma ~30 s)
#   bash <project_dir>/scripts/sso-npm.sh --undo   as before: no Berlina login, port 81 open to the LAN
#
# What it does:
# 1. NPM host npm.mody.cloud: every path goes through Authelia first (forward-auth, admins only, 2FA);
#    the old host settings are saved in <control_dir>/backups/npm-host-npm.json (the undo uses them).
#    No NPM restart for this part.
# 2. Port 81 (NPM's admin and API) was published on every interface, so anyone on the home Wi-Fi reached
#    NPM's login at http://192.168.1.120:81 without Berlina. It is now published on 127.0.0.1 only
#    (apps.npm/compose.yml, backup compose.yml.before-berlina-npm) and NPM is recreated. Still works:
#    scripts on the Mac (127.0.0.1:81) and containers (host.docker.internal:81, e.g. mody.cloud's app);
#    tested with a throwaway container on 2026-11-27.
# 3. Kuma's "Nginx Proxy Manager" monitor checked https://npm.mody.cloud, which now ends on Berlina's
#    login page (green even with NPM's admin down). It now checks NPM's health endpoint directly,
#    http://10.253.54.2:81/api/, over kuma_auth.
# Kuma is stopped while NPM is recreated: its monitors have no retries, so a few seconds without NPM would
# mark every site DOWN and wake Charlie's Jellyfin alert agent.
# Nothing secret (the NPM login) is printed.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS BERLINA_CONTROL APP_UPTIME_KUMA APP_NPM
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
KUMA="$APP_UPTIME_KUMA"
NPMDIR="$APP_NPM"
NPM_URL=http://127.0.0.1:81
CREDS="$BERLINA_SECRETS/npm/credentials.json"
SAVED="$BERLINA_CONTROL/backups/npm-host-npm.json"
DOMAIN=npm.mody.cloud
OLD_MONITOR_URL=https://npm.mody.cloud
NEW_MONITOR_URL=http://10.253.54.2:81/api/   # NPM on kuma_auth (scripts/sso-kuma.sh)
OPEN_PORT="      - '81:81'"
LOCAL_PORT="      - '127.0.0.1:81:81'   # admin: loopback only (Berlina scripts/sso-npm.sh); containers use host.docker.internal:81"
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
set_monitor_url() { # FROM TO (Kuma stopped)
  local n; n=$(kuma_sql "SELECT count(*) FROM monitor WHERE url = '$1'")
  if [ "$n" = 1 ]; then kuma_sql "UPDATE monitor SET url = '$2' WHERE url = '$1'"; echo "[kuma] the NPM monitor now checks $2"
  else echo "[kuma] no monitor with url $1 (found $n); monitor left alone"; fi
}

# --- NPM's port 81
set_port_line() { # FROM TO; recreates NPM when the line changes
  grep -qxF "$2" "$NPMDIR/compose.yml" && { echo "[npm] port 81 already as wanted"; return 0; }
  [ "$(grep -cxF "$1" "$NPMDIR/compose.yml")" = 1 ] || die "expected exactly one line \"$1\" in $NPMDIR/compose.yml"
  [ -e "$NPMDIR/compose.yml.before-berlina-npm" ] || cp -p "$NPMDIR/compose.yml" "$NPMDIR/compose.yml.before-berlina-npm"
  /usr/bin/python3 -I - "$NPMDIR/compose.yml" "$1" "$2" <<'PY'
import sys
path, old, new = sys.argv[1:]
lines = open(path).read().split('\n')
lines = [new if l == old else l for l in lines]
open(path, 'w').write('\n'.join(lines))
PY
  (cd "$NPMDIR" && docker compose config -q) || { cp -p "$NPMDIR/compose.yml.before-berlina-npm" "$NPMDIR/compose.yml"; die "NPM compose.yml check failed; restored"; }
  echo "[npm] recreating NPM (every site down a few seconds)..."
  (cd "$NPMDIR" && docker compose up -d --pull never --no-deps app 2>&1 | tail -1)
  for _ in $(seq 1 60); do
    [ "$(curl -s -m 3 "$NPM_URL/api/" | jq -r '.status // empty' 2>/dev/null)" = OK ] \
      && [[ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' --resolve www.phycticio.com:443:127.0.0.1 https://www.phycticio.com/)" == [23]* ]] \
      && { echo "[npm] NPM is answering again"; return 0; }
    sleep 1
  done
  die "NPM did not answer within 60 s: docker logs proxy_app (undo: $0 --undo)"
}

if [ $UNDO = 1 ]; then
  [ -s "$SAVED" ] || die "no $SAVED to restore NPM from"
  set_host "$(jq '{forward_host, forward_port, access_list_id, advanced_config}' "$SAVED")"
  (cd "$KUMA" && docker compose stop >/dev/null 2>&1)
  set_monitor_url "$NEW_MONITOR_URL" "$OLD_MONITOR_URL"
  set_port_line "$LOCAL_PORT" "$OPEN_PORT"
  kuma_start
  echo "Done: $DOMAIN has only NPM's own login again, and port 81 is open to the LAN."
  exit 0
fi

# 0. Save the current host settings once (the undo uses them).
mkdir -p "$(dirname "$SAVED")"; chmod 700 "$(dirname "$SAVED")"
[ -s "$SAVED" ] || { npm_api GET "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" >"$SAVED"; chmod 600 "$SAVED"; echo "[npm] saved the current host settings to $SAVED"; }

# 1. The NPM host.
read -r -d '' ADVANCED <<'NGINX' || true
# Berlina forward-auth (scripts/sso-npm.sh): every path goes through Authelia (admins with 2FA)
# before NPM's own login.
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
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $http_connection;
    proxy_http_version 1.1;
    include conf.d/include/proxy.conf;
}
NGINX
set_host "$(jq -n --arg a "$ADVANCED" '{access_list_id: 0, advanced_config: $a}')"

# 2 and 3. With Kuma stopped: its NPM monitor, then port 81 (NPM recreated), then Kuma back.
(cd "$KUMA" && docker compose stop >/dev/null 2>&1)
set_monitor_url "$OLD_MONITOR_URL" "$NEW_MONITOR_URL"
set_port_line "$OPEN_PORT" "$LOCAL_PORT"
kuma_start

# --- checks
sleep 2
fail=0
check() { if [ "$2" = ok ]; then echo "[check] $1"; else echo "[check] FAILED: $1 ($3)" >&2; fail=1; fi; }
for p in / /login /api/ /api/nginx/proxy-hosts; do
  r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "https://$DOMAIN$p")
  [[ $r == "302 https://auth.mody.cloud/"* ]] && check "https://$DOMAIN$p asks for the Berlina login" ok || check "$p gated" no "$r"
done
r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -X POST -H 'Content-Type: application/json' -d '{}' "https://$DOMAIN/api/tokens")
[[ $r == "302 https://auth.mody.cloud/"* ]] && check "NPM's login API (POST /api/tokens) is behind the Berlina login" ok || check "POST /api/tokens gated" no "$r"
# Colima's forwarder may keep listening on *:81, but it only passes loopback connections through (LAN ones
# are reset), so test real connections to the Mac's LAN addresses rather than the listener.
r=""
for ip in $(ifconfig | awk '$1 == "inet" && $2 !~ /^127\./ {print $2}'); do
  [ "$(curl -s -o /dev/null -m 4 -w '%{http_code}' "http://$ip:81/api/")" = 200 ] && r="$r $ip"
done
[ -z "$r" ] && check "NPM's admin port 81 doesn't answer on the Mac's LAN addresses" ok || check "port 81 closed to the LAN" no "answers on$r"
r=$(curl -s -m 5 "$NPM_URL/api/" | jq -r '.status // empty' 2>/dev/null || true)
[ "$r" = OK ] && check "scripts on the Mac reach NPM's API (127.0.0.1:81)" ok || check "Mac to NPM API" no "${r:-no answer}"
r=$(docker exec mody_cloud_app sh -c 'wget -q -T 5 -O - http://host.docker.internal:81/api/ 2>/dev/null' | jq -r '.status // empty' 2>/dev/null || true)
[ "$r" = OK ] && check "mody.cloud's app still reaches NPM's API (host.docker.internal:81)" ok || check "mody.cloud app to NPM API" no "${r:-no answer}"
r=$(docker exec uptime_kuma node -e "fetch('$NEW_MONITOR_URL').then(r=>r.json()).then(j=>console.log(j.status)).catch(e=>console.log('ERR '+e.message))")
[ "$r" = OK ] && check "Kuma reaches NPM's health endpoint" ok || check "Kuma to NPM" no "$r"
for site in www.phycticio.com mody.cloud video.mody.cloud music.mody.cloud photos.mody.cloud charlie.mody.cloud monitor.mody.cloud/status/hosting berlina.mody.es; do
  r=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "https://$site")
  [[ $r == [23]* ]] && check "https://$site answers ($r)" ok || check "https://$site" no "$r"
done
[ $fail = 0 ] || die "some checks failed; undo with: $0 --undo"
echo "Done."
