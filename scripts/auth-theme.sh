#!/bin/bash
# Berlina's look on Authelia's sign-in pages (each site.sign_in url in berlina.yaml), with proxy.type npm.
# Authelia has no colour settings, so NPM does it: on each auth host it
#   - adds <link rel="stylesheet" href="/berlina-theme/theme.css"> and <script src="/berlina-theme/theme.js"> before
#     </head> of Authelia's HTML (sub_filter), and
#   - serves /berlina-theme/* from Berlina's /auth-theme/* (app/web/public/auth-theme: theme.css, theme.js, logo.svg, fonts).
# Authelia's CSP allows styles, scripts, fonts and images from its own origin, so nothing in Authelia changes and
# it does not restart. theme.js only ticks "Remember me" (added 2026-12-04). Only the marked block in each host's advanced config is touched; anything else is kept.
#
# Run on the server (deploy Berlina first, so the files exist):
#   bash <project_dir>/scripts/auth-theme.sh          switch it on (running it again is harmless)
#   bash <project_dir>/scripts/auth-theme.sh --undo   Authelia's own look again
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS BERLINA_URL BERLINA_SIGN_IN_URLS
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

NPM_URL="${NPM_URL:-http://127.0.0.1:81}"
CREDS="$BERLINA_SECRETS/npm/credentials.json"
read -ra DOMAINS <<<"${BERLINA_SIGN_IN_URLS//https:\/\//}"
BEGIN='# >>> berlina-theme (scripts/auth-theme.sh)'
END='# <<< berlina-theme'
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
die() { echo "ERROR: $*" >&2; exit 1; }
UNDO=0; [ "${1:-}" = --undo ] && UNDO=1

# A version from the files' content: Cloudflare and browsers keep these files for hours, and a new ?v= makes
# them fetch the new ones at once (the nginx location matches the path only).
V=$(curl -s -m 5 http://127.0.0.1:8400/auth-theme/theme.css http://127.0.0.1:8400/auth-theme/theme.js | shasum | cut -c1-10)
BLOCK="$BEGIN
location ~ ^/berlina-theme/(theme\.css|theme\.js|logo\.svg|fonts/[a-z-]+\.woff2)\$ {
    rewrite ^/berlina-theme/(.*)\$ /auth-theme/\$1 break;
    proxy_pass http://host.docker.internal:8400;
    proxy_set_header Host ${BERLINA_URL#https://};
}
sub_filter '</head>' '<link rel=\"stylesheet\" href=\"/berlina-theme/theme.css?v=$V\"><script src=\"/berlina-theme/theme.js?v=$V\" defer></script></head>';
sub_filter_once on;
$END"

api() { # METHOD PATH [curl args...]; prints the body, fails on any non-2xx
  local method="$1" path="$2"; shift 2
  local code
  code=$(curl -sS -m 60 -o "$WORK/body" -w '%{http_code}' -X "$method" "$@" "$NPM_URL/api$path") || die "cannot reach NPM at $NPM_URL"
  case "$code" in
    2*) cat "$WORK/body" ;;
    *)  die "$method $path returned HTTP $code: $(jq -r '.error.message // .' "$WORK/body" 2>/dev/null | head -c 400)" ;;
  esac
}

if [ $UNDO = 0 ]; then
  for f in theme.css theme.js logo.svg fonts/open-sans-latin-wght-normal.woff2; do
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1:8400/auth-theme/$f")
    [ "$code" = 200 ] || die "Berlina does not serve /auth-theme/$f (HTTP $code); deploy Berlina first (scripts/deploy.sh)"
  done
fi

# --- login (same flow as npm-setup.sh)
if [ -z "${NPM_EMAIL:-}" ] && [ -r "$CREDS" ]; then
  NPM_EMAIL=$(jq -r .email "$CREDS"); NPM_PASSWORD=$(jq -r .password "$CREDS")
fi
if [ -z "${NPM_EMAIL:-}" ]; then read -rp "NPM admin email: " NPM_EMAIL </dev/tty; fi
if [ -z "${NPM_PASSWORD:-}" ]; then read -rsp "NPM admin password: " NPM_PASSWORD </dev/tty; echo; fi
export NPM_EMAIL NPM_PASSWORD
login=$(jq -n '{identity: env.NPM_EMAIL, secret: env.NPM_PASSWORD}' | api POST /tokens -H 'Content-Type: application/json' --data-binary @-)
unset NPM_PASSWORD
if [ "$(jq -r '.requires_2fa // false' <<<"$login")" = true ]; then
  read -rp "NPM 2FA code: " code </dev/tty
  login=$(jq -n --arg t "$(jq -r .challenge_token <<<"$login")" --arg c "$code" '{challenge_token: $t, code: $c}' \
    | api POST /tokens/2fa -H 'Content-Type: application/json' --data-binary @-)
fi
TOKEN=$(jq -r '.token // empty' <<<"$login")
[ -n "$TOKEN" ] || die "NPM login did not return a token"
AUTH=(-H "Authorization: Bearer $TOKEN")
echo "[npm] Logged in"

api GET /nginx/proxy-hosts "${AUTH[@]}" >"$WORK/hosts"
for domain in "${DOMAINS[@]}"; do
  id=$(jq -r --arg d "$domain" '[.[] | select(.domain_names | index($d))][0].id // empty' "$WORK/hosts")
  [ -n "$id" ] || die "no NPM host for $domain (run npm-setup.sh first)"
  current=$(jq -r --argjson i "$id" '.[] | select(.id == $i) | .advanced_config // ""' "$WORK/hosts")
  # Drop an earlier block (between the markers), keep everything else.
  kept=$(awk -v b="$BEGIN" -v e="$END" '$0 == b {skip = 1; next} $0 == e {skip = 0; next} !skip' <<<"$current")
  if [ $UNDO = 1 ]; then new="$kept"; else new="${kept:+$kept
}$BLOCK"; fi
  jq -n --arg a "$new" '{advanced_config: $a}' \
    | api PUT "/nginx/proxy-hosts/$id" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary @- >/dev/null
  echo "[host] $domain (#$id): $([ $UNDO = 1 ] && echo 'theme removed' || echo 'theme on')"
done

# --- check from outside (through Cloudflare)
sleep 2
fail=0
for domain in "${DOMAINS[@]}"; do
  html=$(curl -sS -m 20 -A 'Mozilla/5.0 berlina-check' "https://$domain/" || true)
  if grep -q 'berlina-theme/theme.css' <<<"$html"; then linked=1; else linked=0; fi
  css=$(curl -sS -m 20 -A 'Mozilla/5.0 berlina-check' -o /dev/null -w '%{http_code} %{content_type}' "https://$domain/berlina-theme/theme.css" || echo "---")
  if grep -q 'berlina-theme/theme.js' <<<"$html"; then js=1; else js=0; fi
  jsget=$(curl -sS -m 20 -A 'Mozilla/5.0 berlina-check' -o /dev/null -w '%{http_code} %{content_type}' "https://$domain/berlina-theme/theme.js" || echo "---")
  if [ $UNDO = 1 ]; then
    [ $linked = 0 ] && echo "[check] $domain: Authelia's own look" || { echo "[check] $domain: still linked to the theme"; fail=1; }
  else
    if [ $linked = 1 ] && [[ "$css" == 200\ text/css* ]] && [ $js = 1 ] && [[ "$jsget" == 200\ *javascript* ]]; then echo "[check] $domain: theme linked, theme.css $css, theme.js $jsget"
    else echo "[check] $domain: linked=$linked theme.css=$css script=$js theme.js=$jsget"; fail=1; fi
  fi
done
[ $fail = 0 ] || die "some checks failed; undo with: $0 --undo"
