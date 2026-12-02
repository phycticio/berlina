#!/bin/bash
# Puts Uptime Kuma (monitor.mody.cloud) behind Berlina's login and turns off Kuma's own login.
# Run on the server:
#   bash <project_dir>/scripts/sso-kuma.sh          apply (Kuma ~15 s down; mody.cloud's backup container recreated)
#   bash <project_dir>/scripts/sso-kuma.sh --undo   Kuma's own login and the old network and IP limit back
#
# With Kuma's login off, anything that reaches Kuma directly is admin. So Kuma leaves proxy_default
# (shared with the WordPress containers) and NPM reaches it on kuma_auth, an internal Docker network
# with only NPM (10.253.54.2) and Kuma (10.253.54.3). Kuma keeps charlie_alerts (Charlie's relay) and
# gets its own network for going out to the sites it checks.
#
# What it does:
# 1. Network kuma_auth; proxy_app joins it live (no NPM restart); NPM's compose.yml lists it for later.
# 2. mody.cloud's backup container pinged Kuma as http://uptime_kuma:3001/api/push/...; it now uses
#    https://monitor.mody.cloud/api/push/... (.env backup .env.before-berlina-kuma), and is recreated
#    (not while a backup runs). Ofelia is restarted so its jobs find the new container.
# 3. Kuma (apps.uptime_kuma, backup compose.yml.before-sso): stopped; in its database disableAuth and
#    trustProxy on, and the "Music" monitor moves to music.mody.cloud's Subsonic ping; recreated on
#    the new networks.
# 4. NPM monitor.mody.cloud: forwards to 10.253.54.3:3001; Authelia (admins, 2FA) in front of the app;
#    status pages, badges and pushes stay public; the IP allowlist is removed (the old host settings are
#    saved in <control_dir>/backups/npm-host-monitor.json).
# Nothing secret (the NPM login, push tokens) is printed.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS BERLINA_CONTROL APP_UPTIME_KUMA APP_NPM APP_MODY_CLOUD
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
KUMA="$APP_UPTIME_KUMA"
NPMDIR="$APP_NPM"
MODY="$APP_MODY_CLOUD"
NET=kuma_auth SUBNET=10.253.54.0/29 NPM_IP=10.253.54.2 KUMA_IP=10.253.54.3
KUMA_OUT_SUBNET=10.253.55.0/28   # Kuma's own network, for going out to the sites it checks
KUMA_IMAGE=$(docker inspect uptime_kuma --format '{{.Config.Image}}')
NPM_URL=http://127.0.0.1:81
CREDS="$BERLINA_SECRETS/npm/credentials.json"
SAVED="$BERLINA_CONTROL/backups/npm-host-monitor.json"
MUSIC_URL='https://music.mody.cloud/rest/ping.view?v=1.16.1&c=uptime-kuma&f=json'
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
HOST_ID=$(npm_api GET /nginx/proxy-hosts "${AUTH[@]}" | jq -r '[.[] | select(.domain_names | index("monitor.mody.cloud"))][0].id // empty')
[ -n "$HOST_ID" ] || die "no NPM proxy host for monitor.mody.cloud"
set_host() { # JSON-PATCH
  npm_api PUT "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$1" >/dev/null
  npm_api GET "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" | jq -e '.meta.nginx_online != false' >/dev/null \
    || die "NPM rejected the config: $(npm_api GET "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" | jq -r '.meta.nginx_err')"
  echo "[npm] monitor.mody.cloud (host #$HOST_ID) updated"
}

kuma_sql() { # SQL, with Kuma stopped
  docker run --rm --user 1000:1000 --entrypoint sqlite3 -v uptime-kuma_data:/app/data "$KUMA_IMAGE" /app/data/kuma.db "$1"
}
kuma_setting() { # KEY JSON-VALUE
  kuma_sql "INSERT INTO setting (key, value, type) VALUES ('$1', '$2', NULL) ON CONFLICT(key) DO UPDATE SET value = excluded.value;"
}
kuma_up() {
  (cd "$KUMA" && docker compose up -d --force-recreate 2>&1 | tail -1)
  for _ in $(seq 1 45); do
    [ "$(docker inspect -f '{{.State.Health.Status}}' uptime_kuma 2>/dev/null)" = healthy ] && { echo "[kuma] healthy again"; return; }
    sleep 2
  done
  die "Kuma did not become healthy within 90 s: docker logs uptime_kuma"
}
backup_busy() { docker exec mody_cloud_backup sh -c 'ps -o args | grep -v grep | grep -q -E "mody-backup|restic|mysqldump|mariadb-dump"'; }
recreate_backup() {
  backup_busy && die "a mody.cloud backup is running right now; run this again in a few minutes"
  (cd "$MODY" && docker compose -f compose.yml -f compose.prod.yml up -d --no-deps --force-recreate backup 2>&1 | tail -1)
  docker restart ofelia >/dev/null && echo "[mody.cloud] backup container recreated; ofelia restarted"
}
set_ping_url() { # FROM-PREFIX TO-PREFIX
  /usr/bin/python3 -I - "$MODY/.env" "$1" "$2" <<'PY'
import sys
path, old, new = sys.argv[1:]
lines = open(path).read().split('\n')
hits = [i for i, l in enumerate(lines) if l.startswith('BACKUP_PING_URL=' + old)]
if len(hits) != 1:
    raise SystemExit(f'expected one BACKUP_PING_URL={old}... line, found {len(hits)}')
lines[hits[0]] = 'BACKUP_PING_URL=' + new + lines[hits[0]][len('BACKUP_PING_URL=' + old):]
open(path, 'w').write('\n'.join(lines))
print('[mody.cloud] BACKUP_PING_URL now starts with ' + new)
PY
}

if [ $UNDO = 1 ]; then
  [ -s "$SAVED" ] || die "no $SAVED to restore NPM from"
  set_host "$(jq '{forward_host, forward_port, access_list_id, advanced_config}' "$SAVED")"
  (cd "$KUMA" && docker compose stop >/dev/null 2>&1)
  kuma_setting disableAuth false
  kuma_setting trustProxy false
  [ -s "$KUMA/compose.yml.before-sso" ] && cp -p "$KUMA/compose.yml.before-sso" "$KUMA/compose.yml"
  kuma_up
  set_ping_url https://monitor.mody.cloud/api/push/ http://uptime_kuma:3001/api/push/ || true
  recreate_backup
  [ -s "$NPMDIR/compose.yml.before-berlina-kuma" ] && cp -p "$NPMDIR/compose.yml.before-berlina-kuma" "$NPMDIR/compose.yml"
  echo "Done: Kuma has its own login, the IP limit and proxy_default again (the Music monitor keeps its new address)."
  exit 0
fi

# 0. Save the current NPM host settings once (the undo uses them).
mkdir -p "$(dirname "$SAVED")"; chmod 700 "$(dirname "$SAVED")"
[ -s "$SAVED" ] || { npm_api GET "/nginx/proxy-hosts/$HOST_ID" "${AUTH[@]}" >"$SAVED"; chmod 600 "$SAVED"; echo "[npm] saved the current host settings to $SAVED"; }
backup_busy && die "a mody.cloud backup is running right now; run this again in a few minutes"

# 1. The private network, and NPM on it (live).
docker network inspect "$NET" >/dev/null 2>&1 || {
  docker network create --internal --subnet "$SUBNET" --gateway 10.253.54.1 "$NET" >/dev/null; echo "[docker] created $NET ($SUBNET, internal)"; }
docker inspect proxy_app --format '{{json .NetworkSettings.Networks}}' | jq -e --arg n "$NET" 'has($n)' >/dev/null || {
  docker network connect --ip "$NPM_IP" "$NET" proxy_app; echo "[docker] proxy_app joined $NET as $NPM_IP"; }
if ! grep -q "$NET" "$NPMDIR/compose.yml"; then
  cp -p "$NPMDIR/compose.yml" "$NPMDIR/compose.yml.before-berlina-kuma"
  /usr/bin/python3 -I - "$NPMDIR/compose.yml" "$NET" "$NPM_IP" <<'PY'
import sys
path, net, ip = sys.argv[1:]
s = open(path).read()
old = "    volumes:\n      - proxy_data:/data\n"
assert s.count(old) == 1 and "\nnetworks:\n" in s, 'unexpected NPM compose.yml layout'
s = s.replace(old, f"      {net}:   # the only way to Uptime Kuma, whose own login is off (Berlina scripts/sso-kuma.sh)\n        ipv4_address: {ip}\n" + old)
s = s.rstrip('\n') + f"\n  {net}:\n    external: true\n"
open(path, 'w').write(s)
PY
  (cd "$NPMDIR" && docker compose config -q) || { cp -p "$NPMDIR/compose.yml.before-berlina-kuma" "$NPMDIR/compose.yml"; die "NPM compose.yml check failed; restored"; }
  echo "[npm] compose.yml lists $NET (takes effect at NPM's next recreate; nothing restarted)"
fi

# 2. mody.cloud's backup pings Kuma through NPM from now on.
if grep -q '^BACKUP_PING_URL=http://uptime_kuma:3001/api/push/' "$MODY/.env"; then
  [ -e "$MODY/.env.before-berlina-kuma" ] || cp -p "$MODY/.env" "$MODY/.env.before-berlina-kuma"
  set_ping_url http://uptime_kuma:3001/api/push/ https://monitor.mody.cloud/api/push/
  recreate_backup
fi

# 3. Kuma.
[ -e "$KUMA/compose.yml.before-sso" ] || cp -p "$KUMA/compose.yml" "$KUMA/compose.yml.before-sso"
if ! grep -q "$NET" "$KUMA/compose.yml"; then
  /usr/bin/python3 -I - "$KUMA/compose.yml" "$NET" "$KUMA_IP" <<'PY'
import sys
path, net, ip = sys.argv[1:]
s = open(path).read()
old_service = "    networks:\n      - proxy\n"
old_top = "networks:\n  proxy:\n    name: proxy_default\n    external: true\n"
assert s.count(old_service) == 1 and s.count(old_top) == 1, 'unexpected Kuma compose.yml layout'
s = s.replace(old_service, (
    "    networks:\n"
    "      # Its own network to reach the sites it checks. Not proxy_default: Kuma's login is off, so only\n"
    f"      # NPM may reach it, on {net} (Berlina scripts/sso-kuma.sh puts Berlina's login in front).\n"
    "      default:\n"
    f"      {net}:\n"
    f"        ipv4_address: {ip}\n"))
s = s.replace("      - alerts\n", "      alerts:\n")
s = s.replace(old_top, f"networks:\n  {net}:\n    external: true\n")
s = s.replace("# - No published port: NPM reaches it as uptime_kuma:3001 on the proxy_default network, so it is\n#   not reachable directly from the LAN.",
              f"# - No published port: NPM reaches it at {ip}:3001 on the internal network {net}, so neither the LAN\n#   nor the WordPress containers reach it. Its own login is off (Berlina's login is in front).")
open(path, 'w').write(s)
PY
  (cd "$KUMA" && docker compose config -q) || { cp -p "$KUMA/compose.yml.before-sso" "$KUMA/compose.yml"; die "Kuma compose.yml check failed; restored"; }
fi
# Kuma's own network gets a fixed subnet: Docker's automatic address pools are all used up on this
# server (34 networks), so `docker compose up` cannot create uptime-kuma_default by itself.
if ! grep -q "$KUMA_OUT_SUBNET" "$KUMA/compose.yml"; then
  /usr/bin/python3 -I - "$KUMA/compose.yml" "$KUMA_OUT_SUBNET" <<'PY'
import sys
path, subnet = sys.argv[1:]
s = open(path).read()
top = "\nnetworks:\n"
assert s.count(top) == 1, 'unexpected Kuma compose.yml layout (top-level networks)'
s = s.replace(top, top + (
    "  default:   # fixed subnet: Docker's automatic address pools are full on this server\n"
    "    ipam:\n"
    "      config:\n"
    f"        - subnet: {subnet}\n"))
open(path, 'w').write(s)
PY
  (cd "$KUMA" && docker compose config -q) || die "Kuma compose.yml check failed after adding the default subnet"
  echo "[kuma] its own network uses $KUMA_OUT_SUBNET"
fi
(cd "$KUMA" && docker compose stop >/dev/null 2>&1)
kuma_setting disableAuth true
kuma_setting trustProxy true
kuma_sql "UPDATE monitor SET url = '$MUSIC_URL' WHERE url = 'https://music.phycticio.com';"
echo "[kuma] own login off, trusts NPM's forwarded client IP, Music monitor -> music.mody.cloud"
kuma_up

# 4. NPM host.
read -r -d '' ADVANCED <<'NGINX' || true
# Berlina forward-auth (scripts/sso-kuma.sh). Kuma's own login is off: every path that is not public
# below goes through Authelia (admins with 2FA).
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

# Public: status pages (they don't use socket.io), their data, badges, push heartbeats, static files.
location ~ ^/(status|status-page|api/status-page|api/badge|api/push|assets|upload)(/|$) {
    add_header Strict-Transport-Security $hsts_header always;
    include conf.d/include/proxy.conf;
}
location ~ ^/(icon\.svg|favicon\.ico|apple-touch-icon[^/]*\.png|manifest\.json|robots\.txt)$ {
    include conf.d/include/proxy.conf;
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
set_host "$(jq -n --arg ip "$KUMA_IP" --arg a "$ADVANCED" '{forward_host: $ip, forward_port: 3001, access_list_id: 0, advanced_config: $a}')"

# --- checks
sleep 2
fail=0
check() { if [ "$2" = ok ]; then echo "[check] $1"; else echo "[check] FAILED: $1 ($3)" >&2; fail=1; fi; }
r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://monitor.mody.cloud/dashboard)
[[ $r == "302 https://auth.mody.cloud/"* ]] && check "the dashboard asks for the Berlina login" ok || check "dashboard login" no "$r"
r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' 'https://monitor.mody.cloud/socket.io/?EIO=4&transport=polling')
[[ $r == "302 https://auth.mody.cloud/"* ]] && check "socket.io (the admin channel) asks for the Berlina login" ok || check "socket.io gated" no "$r"
for slug in $(docker exec uptime_kuma sqlite3 -readonly /app/data/kuma.db "select slug from status_page where published = 1"); do
  r=$(curl -s -o /dev/null -w '%{http_code}' "https://monitor.mody.cloud/api/status-page/$slug")
  [ "$r" = 200 ] && check "status page $slug is public" ok || check "status page $slug" no "$r"
done
r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://monitor.mody.cloud/api/push/berlina-check)
[[ $r != *auth.mody.cloud* ]] && check "push URLs skip the login (HTTP ${r% })" ok || check "push URLs" no "$r"
r=$(docker exec mody_cloud_backup sh -c 'wget -q -T 5 -O /dev/null http://uptime_kuma:3001/ 2>/dev/null && echo reachable || echo blocked')
[ "$r" = blocked ] && check "the WordPress network can't reach Kuma directly" ok || check "Kuma isolated from proxy_default" no "$r"
r=$(docker exec mody_cloud_backup sh -c 'wget -q -T 10 -O /dev/null https://monitor.mody.cloud/status/hosting && echo ok || echo no')
check "mody.cloud's backup container reaches monitor.mody.cloud" "$r" "$r"
r=$(docker exec charlie_kuma_relay node -e "require('dns').lookup('uptime_kuma',{family:4},(e,a)=>console.log(e?'none':a))")
[[ $r == 192.168.* || $r == 172.* || $r == 10.* ]] && check "Charlie's relay still finds Kuma ($r)" ok || check "relay DNS" no "$r"
[ $fail = 0 ] || die "some checks failed; undo with: $0 --undo"
echo "Done."
