#!/bin/bash
# Two NPM fixes on phycticio.com. Run on the server (no restarts, no downtime):
#   bash <project_dir>/scripts/fix-phycticio.sh          apply
#   bash <project_dir>/scripts/fix-phycticio.sh --undo   both hosts as before
#
# 1. https://phycticio.com (no www) gave Cloudflare error 526: NPM host #25 (phycticio.com and
#    www.phycticio.com) used certificate #32, which covers www only, so Cloudflare (Full strict) rejected the
#    bare domain. Cause: mody.cloud's ProxyManager::add() (mu-plugins/mody-domains) asked for a certificate for
#    www.phycticio.com alone on 2026-11-14 and put it on the existing host, replacing certificate #26, which
#    covers both names (Let's Encrypt, DNS challenge through Cloudflare, renewed by NPM). The host gets #26
#    back. add() only runs while a domain is being set up, so it won't undo this.
#    With the certificate fixed, WordPress (multisite) sent the bare domain to mody.cloud's sign-up page,
#    since only www.phycticio.com is mapped to the site; NPM now redirects phycticio.com to
#    www.phycticio.com (same path) itself. mody.cloud's PUT on the host never touches advanced_config.
# 2. manage.phycticio.com (host #1) was a second way into NPM's admin, without the Berlina login that
#    npm.mody.cloud has (scripts/sso-npm.sh). It now only redirects to the same path on npm.mody.cloud.
# The old host settings are saved in <control_dir>/backups/npm-host-<id>.json (the undo uses them).
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS BERLINA_CONTROL
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
NPM_URL=http://127.0.0.1:81
CREDS="$BERLINA_SECRETS/npm/credentials.json"
BACKUPS="$BERLINA_CONTROL/backups"
SITE_HOST=25 GOOD_CERT=26 MANAGE_HOST=1
UNDO=0; [ "${1:-}" = --undo ] && UNDO=1
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
die() { echo "ERROR: $*" >&2; exit 1; }

npm_api() {
  local method="$1" path="$2" code; shift 2
  code=$(curl -sS -m 120 -o "$WORK/body" -w '%{http_code}' -X "$method" "$@" "$NPM_URL/api$path") || die "cannot reach NPM"
  case "$code" in 2*) cat "$WORK/body" ;; *) die "$method $path returned HTTP $code: $(jq -r '.error.message // .' "$WORK/body" 2>/dev/null | head -c 300)" ;; esac
}
[ -r "$CREDS" ] || die "missing $CREDS"
TOKEN=$(jq '{identity: .email, secret: .password}' "$CREDS" | npm_api POST /tokens -H 'Content-Type: application/json' --data-binary @- | jq -r '.token // empty')
[ -n "$TOKEN" ] || die "NPM login did not return a token"
AUTH=(-H "Authorization: Bearer $TOKEN")
get_host() { npm_api GET "/nginx/proxy-hosts/$1" "${AUTH[@]}"; }
set_host() { # ID JSON-PATCH
  npm_api PUT "/nginx/proxy-hosts/$1" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$2" >/dev/null
  get_host "$1" | jq -e '.meta.nginx_online != false' >/dev/null || die "NPM rejected the config of host #$1: $(get_host "$1" | jq -r '.meta.nginx_err')"
  echo "[npm] host #$1 ($(get_host "$1" | jq -r '.domain_names | join(", ")')) updated"
}
save() { # ID
  local f="$BACKUPS/npm-host-$1.json"
  mkdir -p "$BACKUPS"; chmod 700 "$BACKUPS"
  [ -s "$f" ] || { get_host "$1" >"$f"; chmod 600 "$f"; echo "[npm] saved host #$1 to $f"; }
}

# Guard: the hosts are the ones this script was written for.
get_host $SITE_HOST | jq -e '.domain_names | index("phycticio.com") and index("www.phycticio.com")' >/dev/null || die "host #$SITE_HOST is not phycticio.com + www"
get_host $MANAGE_HOST | jq -e '.domain_names == ["manage.phycticio.com"]' >/dev/null || die "host #$MANAGE_HOST is not manage.phycticio.com"

if [ $UNDO = 1 ]; then
  for id in $SITE_HOST $MANAGE_HOST; do
    f="$BACKUPS/npm-host-$id.json"; [ -s "$f" ] || die "no $f to restore from"
    set_host $id "$(jq '{certificate_id, forward_scheme, forward_host, forward_port, advanced_config}' "$f")"
  done
  echo "Done: both hosts as before."
  exit 0
fi

# 1. phycticio.com: the certificate that covers both names.
npm_api GET "/nginx/certificates/$GOOD_CERT" "${AUTH[@]}" | jq -e '
  (.domain_names | index("phycticio.com") and index("www.phycticio.com"))
  and ((.expires_on | sub(" .*$"; "") | strptime("%Y-%m-%d") | mktime) > now)' >/dev/null \
  || die "certificate #$GOOD_CERT doesn't cover phycticio.com and www.phycticio.com, or has expired"
save $SITE_HOST
set_host $SITE_HOST "$(jq -n --argjson c $GOOD_CERT --arg a '# Berlina scripts/fix-phycticio.sh: the bare domain goes to www (only www is mapped in WordPress).
if ($host = phycticio.com) { return 301 https://www.phycticio.com$request_uri; }' '{certificate_id: $c, advanced_config: $a}')"

# 2. manage.phycticio.com: a redirect only.
save $MANAGE_HOST
set_host $MANAGE_HOST "$(jq -n --arg a '# Berlina scripts/fix-phycticio.sh: NPM admin only at npm.mody.cloud (behind the Berlina login).
location / { return 301 https://npm.mody.cloud$request_uri; }' '{advanced_config: $a}')"

# --- checks
sleep 2
fail=0
check() { if [ "$2" = ok ]; then echo "[check] $1"; else echo "[check] FAILED: $1 ($3)" >&2; fail=1; fi; }
r=$(echo | openssl s_client -connect 127.0.0.1:443 -servername phycticio.com 2>/dev/null | openssl x509 -noout -text 2>/dev/null | grep -o -w 'DNS:phycticio.com' | head -1 || true)
[ "$r" = DNS:phycticio.com ] && check "NPM serves a certificate for phycticio.com" ok || check "origin certificate for phycticio.com" no "${r:-not found}"
r=$(curl -s -o /dev/null -m 20 -w '%{http_code} %{redirect_url}' https://phycticio.com/some/page?x=1)
[ "$r" = "301 https://www.phycticio.com/some/page?x=1" ] && check "https://phycticio.com redirects to www (same path)" ok || check "phycticio.com redirect" no "$r"
r=$(curl -s -o /dev/null -m 20 -w '%{http_code}' https://www.phycticio.com/)
[ "$r" = 200 ] && check "https://www.phycticio.com answers (200)" ok || check "www.phycticio.com" no "$r"
r=$(curl -s -o /dev/null -m 10 -w '%{http_code} %{redirect_url}' https://manage.phycticio.com/login)
[ "$r" = "301 https://npm.mody.cloud/login" ] && check "manage.phycticio.com only redirects to npm.mody.cloud" ok || check "manage.phycticio.com redirect" no "$r"
r=$(curl -s -o /dev/null -m 10 -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' https://manage.phycticio.com/api/tokens)
[ "$r" = 301 ] && check "NPM's login API is no longer reachable on manage.phycticio.com" ok || check "manage.phycticio.com /api/tokens" no "$r"
[ $fail = 0 ] || die "some checks failed; undo with: $0 --undo"
echo "Done."
