#!/bin/bash
# Puts Navidrome's web UI behind Berlina's login (Authelia forward-auth) on music.mody.cloud only.
# Run on the server:
#   bash <project_dir>/scripts/sso-navidrome.sh          apply (Navidrome is recreated: ~10 s down)
#   bash <project_dir>/scripts/sso-navidrome.sh --undo   back to Navidrome's own login on both hostnames
#
# How it stays safe: Navidrome trusts the Remote-User header ONLY from NPM's address on a private
# Docker network that has just NPM and Navidrome on it (navidrome_auth, internal, 10.253.53.0/29).
# Everything else that reaches Navidrome (the LAN through port 4533, other containers through
# host.docker.internal) comes from another address, so a forged header is ignored there.
# On music.mody.cloud, NPM always overwrites Remote-User: with Authelia's answer for the web UI, and
# with an empty value for /rest/ (Subsonic apps, which keep their passwords) and /share/ (public shares).
#
# What it does:
# 1. Creates the network and attaches proxy_app to it live (no NPM restart). NPM's compose.yml
#    (apps.npm, backup compose.yml.before-berlina-navidrome) lists it too, for the next recreate.
# 2. Navidrome (apps.navidrome; backups compose.yml/.env/navidrome.db .before-sso): joins the network
#    at 10.253.53.3, trusts 10.253.53.2 (NPM), ND_BASEURL becomes https://music.mody.cloud, logging out
#    goes to Authelia's logout, and the account "javotroya" is renamed "javo" (its Berlina name).
# 3. NPM: music.mody.cloud forwards to 10.253.53.3:4533 with the forward-auth config below;
#    music.phycticio.com answers with a permanent redirect to music.mody.cloud.
# The NPM login comes from <control_dir>/secrets/npm/credentials.json; nothing secret is printed.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS APP_NAVIDROME APP_NPM
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
ND="$APP_NAVIDROME"
NPMDIR="$APP_NPM"
NET=navidrome_auth SUBNET=10.253.53.0/29 NPM_IP=10.253.53.2 ND_IP=10.253.53.3
NPM_URL=http://127.0.0.1:81
CREDS="$BERLINA_SECRETS/npm/credentials.json"
OLD_USER=javotroya NEW_USER=javo
UNDO=0; [ "${1:-}" = --undo ] && UNDO=1
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
die() { echo "ERROR: $*" >&2; exit 1; }

# --- NPM API (same login flow as scripts/npm-setup.sh)
npm_api() { # METHOD PATH [curl args...]
  local method="$1" path="$2" code; shift 2
  code=$(curl -sS -m 120 -o "$WORK/body" -w '%{http_code}' -X "$method" "$@" "$NPM_URL/api$path") || die "cannot reach NPM"
  case "$code" in 2*) cat "$WORK/body" ;; *) die "$method $path returned HTTP $code: $(jq -r '.error.message // .' "$WORK/body" 2>/dev/null | head -c 300)" ;; esac
}
[ -r "$CREDS" ] || die "missing $CREDS"
TOKEN=$(jq '{identity: .email, secret: .password}' "$CREDS" | npm_api POST /tokens -H 'Content-Type: application/json' --data-binary @- | jq -r '.token // empty')
[ -n "$TOKEN" ] || die "NPM login did not return a token (2FA on the NPM account?)"
AUTH=(-H "Authorization: Bearer $TOKEN")
host_id() { npm_api GET /nginx/proxy-hosts "${AUTH[@]}" | jq -r --arg d "$1" '[.[] | select(.domain_names | index($d))][0].id // empty'; }
set_host() { # DOMAIN JSON-PATCH
  local id; id=$(host_id "$1"); [ -n "$id" ] || die "no NPM proxy host for $1"
  npm_api PUT "/nginx/proxy-hosts/$id" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$2" >/dev/null
  npm_api GET "/nginx/proxy-hosts/$id" "${AUTH[@]}" | jq -e '.meta.nginx_online != false' >/dev/null \
    || die "NPM rejected the config for $1: $(npm_api GET "/nginx/proxy-hosts/$id" "${AUTH[@]}" | jq -r '.meta.nginx_err')"
  echo "[npm] $1 (host #$id) updated"
}

# --- Navidrome .env / compose edits
set_env() { # KEY VALUE ...: replaces every line for KEY, or appends it
  /usr/bin/python3 -I - "$ND/.env" "$@" <<'PY'
import re, sys
path, pairs = sys.argv[1], sys.argv[2:]
lines = open(path).read().split('\n')
for key, value in zip(pairs[::2], pairs[1::2]):
    found = False
    for i, l in enumerate(lines):
        if re.match(rf'^{key}=', l):
            if found: lines[i] = None; continue
            lines[i] = f'{key}={value}'; found = True
    lines = [l for l in lines if l is not None]
    if not found:
        if lines and lines[-1] == '': lines.pop()
        lines += [f'{key}={value}', '']
open(path, 'w').write('\n'.join(lines))
PY
}
rename_user() { # FROM TO, with Navidrome stopped
  local n; n=$(sqlite3 "$ND/data/navidrome.db" "SELECT count(*) FROM user WHERE user_name = '$2'")
  [ "$n" = 0 ] || { echo "[navidrome] account $2 already exists; $1 not renamed"; return; }
  n=$(sqlite3 "$ND/data/navidrome.db" "UPDATE user SET user_name = '$2', updated_at = datetime('now') WHERE user_name = '$1'; SELECT changes();")
  echo "[navidrome] renamed account $1 -> $2 ($n)"
}
navidrome_recreate() {
  (cd "$ND" && docker compose up -d --force-recreate 2>&1 | tail -1)
  for _ in $(seq 1 30); do curl -sf -o /dev/null http://127.0.0.1:4533/ping && { echo "[navidrome] answers again"; return; }; sleep 2; done
  die "Navidrome did not answer within a minute: docker logs navidrome-navidrome-1"
}

if [ $UNDO = 1 ]; then
  set_host music.mody.cloud '{"forward_host":"host.docker.internal","forward_port":4533,"advanced_config":""}'
  set_host music.phycticio.com '{"advanced_config":""}'
  (cd "$ND" && docker compose stop >/dev/null 2>&1)
  rename_user "$NEW_USER" "$OLD_USER"
  for f in compose.yml .env; do [ -s "$ND/$f.before-sso" ] && cat "$ND/$f.before-sso" >"$ND/$f"; done
  navidrome_recreate
  [ -s "$NPMDIR/compose.yml.before-berlina-navidrome" ] && cp -p "$NPMDIR/compose.yml.before-berlina-navidrome" "$NPMDIR/compose.yml"
  echo "Done: Navidrome uses its own login again on both hostnames (proxy_app stays on $NET until its next recreate)."
  exit 0
fi

# 1. The private network, and NPM on it (live).
docker network inspect "$NET" >/dev/null 2>&1 || {
  docker network create --internal --subnet "$SUBNET" --gateway 10.253.53.1 "$NET" >/dev/null; echo "[docker] created $NET ($SUBNET, internal)"; }
docker inspect proxy_app --format '{{json .NetworkSettings.Networks}}' | jq -e --arg n "$NET" 'has($n)' >/dev/null || {
  docker network connect --ip "$NPM_IP" "$NET" proxy_app; echo "[docker] proxy_app joined $NET as $NPM_IP"; }
[ "$(docker inspect proxy_app --format "{{(index .NetworkSettings.Networks \"$NET\").IPAddress}}")" = "$NPM_IP" ] || die "proxy_app is on $NET with the wrong address"
if ! grep -q "$NET" "$NPMDIR/compose.yml"; then
  cp -p "$NPMDIR/compose.yml" "$NPMDIR/compose.yml.before-berlina-navidrome"
  /usr/bin/python3 -I - "$NPMDIR/compose.yml" "$NET" "$NPM_IP" <<'PY'
import sys
path, net, ip = sys.argv[1:]
s = open(path).read()
old = "    volumes:\n      - proxy_data:/data\n"
assert s.count(old) == 1, 'unexpected NPM compose.yml layout'
s = s.replace(old, f"    networks:\n      default:\n      {net}:   # Navidrome trusts Remote-User only from this address (Berlina scripts/sso-navidrome.sh)\n        ipv4_address: {ip}\n" + old)
s = s.rstrip('\n') + f"\n\nnetworks:\n  {net}:\n    external: true\n"
open(path, 'w').write(s)
PY
  (cd "$NPMDIR" && docker compose config -q) || { cp -p "$NPMDIR/compose.yml.before-berlina-navidrome" "$NPMDIR/compose.yml"; die "NPM compose.yml check failed; restored"; }
  echo "[npm] compose.yml lists $NET (takes effect at NPM's next recreate; nothing restarted)"
fi

# 2. Navidrome.
for f in compose.yml .env; do [ -e "$ND/$f.before-sso" ] || cp -p "$ND/$f" "$ND/$f.before-sso"; done
if ! grep -q "$NET" "$ND/compose.yml"; then
  /usr/bin/python3 -I - "$ND/compose.yml" "$NET" "$ND_IP" <<'PY'
import sys
path, net, ip = sys.argv[1:]
s = open(path).read()
old = "    restart: unless-stopped\n"
assert s.count(old) == 1, 'unexpected Navidrome compose.yml layout'
s = s.replace(old, old + f"    networks:\n      default:\n      {net}:   # NPM reaches it here; see ND_EXTAUTH_TRUSTEDSOURCES\n        ipv4_address: {ip}\n")
s = s.rstrip('\n') + f"\n\nnetworks:\n  {net}:\n    external: true\n"
open(path, 'w').write(s)
PY
  (cd "$ND" && docker compose config -q) || die "Navidrome compose.yml check failed (backup: compose.yml.before-sso)"
fi
set_env ND_BASEURL https://music.mody.cloud \
        ND_EXTAUTH_TRUSTEDSOURCES "$NPM_IP/32" \
        ND_EXTAUTH_USERHEADER Remote-User \
        ND_EXTAUTH_LOGOUTURL https://auth.mody.cloud/logout
echo "[navidrome] .env: base URL music.mody.cloud, Remote-User trusted only from $NPM_IP"
(cd "$ND" && docker compose stop >/dev/null 2>&1)
[ -e "$ND/data/navidrome.db.before-sso" ] || cp -p "$ND/data/navidrome.db" "$ND/data/navidrome.db.before-sso"
rename_user "$OLD_USER" "$NEW_USER"
navidrome_recreate

# 3. NPM hosts.
read -r -d '' ADVANCED <<'NGINX' || true
# Berlina forward-auth (scripts/sso-navidrome.sh). Navidrome trusts Remote-User only from NPM,
# so every location below sets it: Authelia's user, or empty.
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

# Subsonic apps (their own passwords) and public share links: no Berlina login, no user header.
location ~ ^/(rest|share)(/|$) {
    add_header Strict-Transport-Security $hsts_header always;
    proxy_set_header Remote-User "";
    include conf.d/include/proxy.conf;
}

location / {
    auth_request /internal/authelia/authz;
    auth_request_set $berlina_user $upstream_http_remote_user;
    auth_request_set $berlina_redirect $upstream_http_location;
    error_page 401 =302 $berlina_redirect;
    add_header Strict-Transport-Security $hsts_header always;
    proxy_set_header Remote-User $berlina_user;
    include conf.d/include/proxy.conf;
}
NGINX
set_host music.mody.cloud "$(jq -n --arg ip "$ND_IP" --arg a "$ADVANCED" '{forward_host: $ip, forward_port: 4533, advanced_config: $a}')"
set_host music.phycticio.com "$(jq -n --arg a 'location / { return 301 https://music.mody.cloud$request_uri; }' '{advanced_config: $a}')"

# --- checks
sleep 2
fail=0
check() { if [ "$2" = ok ]; then echo "[check] $1"; else echo "[check] FAILED: $1 ($3)" >&2; fail=1; fi; }
r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://music.mody.cloud/)
[[ $r == "302 https://auth.mody.cloud/"* ]] && check "web UI asks for the Berlina login" ok || check "web UI asks for the Berlina login" no "$r"
ping='rest/ping.view?v=1.16.1&c=berlina-check&f=json'
r=$(curl -s -H 'Remote-User: javo' "https://music.mody.cloud/$ping" | jq -r '."subsonic-response".status')
[ "$r" = failed ] && check "forged Remote-User through music.mody.cloud/rest is ignored" ok || check "forged header via /rest" no "$r"
r=$(curl -s -H 'Remote-User: javo' "http://127.0.0.1:4533/$ping" | jq -r '."subsonic-response".status')
[ "$r" = failed ] && check "forged Remote-User on port 4533 is ignored" ok || check "forged header on :4533" no "$r"
r=$(docker exec proxy_app curl -s -H "Remote-User: $NEW_USER" "http://$ND_IP:4533/$ping" | jq -r '."subsonic-response".status')
[ "$r" = ok ] && check "Navidrome accepts the user from NPM's address ($NEW_USER)" ok || check "trusted path from NPM" no "$r"
r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' https://music.mody.cloud/share/berlina-check)
[[ $r != *auth.mody.cloud* ]] && check "share links skip the login (${r% })" ok || check "share links skip the login" no "$r"
r=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "https://music.phycticio.com/share/x?y=1")
[ "$r" = "301 https://music.mody.cloud/share/x?y=1" ] && check "music.phycticio.com redirects to music.mody.cloud" ok || check "phycticio redirect" no "$r"
[ $fail = 0 ] || die "some checks failed; undo with: $0 --undo"
echo "Done."
