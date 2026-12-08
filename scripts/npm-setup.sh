#!/bin/bash
# Creates or updates the Nginx Proxy Manager hosts for Berlina (proxy.type npm in berlina.yaml). Running it
# again updates them.
#   site.url             -> host.docker.internal:8400  (Berlina)
#   each site.sign_in url -> host.docker.internal:9091  (Authelia)
# Certificates: a wildcard certificate NPM already has for the parent domain (the one that lasts longest), else
# one for exactly that host, else a new Let's Encrypt certificate through the HTTP challenge.
#
# Run on the server:  bash <project_dir>/scripts/npm-setup.sh
# The NPM login comes from <control_dir>/secrets/npm/credentials.json ({"email","password"})
# when that file exists; otherwise it is asked for in the terminal.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS BERLINA_URL BERLINA_SIGN_IN_URLS
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

NPM_URL="${NPM_URL:-http://127.0.0.1:81}"
BERLINA_HOST=${BERLINA_URL#https://}
read -ra AUTH_HOSTS <<<"${BERLINA_SIGN_IN_URLS//https:\/\//}"
CREDS="$BERLINA_SECRETS/npm/credentials.json"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
die() { echo "ERROR: $*" >&2; exit 1; }

api() { # METHOD PATH [curl args...]; prints the body, fails on any non-2xx
  local method="$1" path="$2"; shift 2
  local code
  code=$(curl -sS -m 300 -o "$WORK/body" -w '%{http_code}' -X "$method" "$@" "$NPM_URL/api$path") || die "cannot reach NPM at $NPM_URL"
  case "$code" in
    2*) cat "$WORK/body" ;;
    *)  die "$method $path returned HTTP $code: $(jq -r '.error.message // .' "$WORK/body" 2>/dev/null | head -c 400)" ;;
  esac
}

for port in 8400 9091; do
  curl -s -m 5 -o /dev/null "http://127.0.0.1:$port/" || die "nothing answers on 127.0.0.1:$port; start Berlina first (docker compose up -d)"
done

# --- login (same flow as Charlie's scripts)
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

# --- certificates
cert_for() { # HOST -> id of a wildcard certificate for its parent domain, else one listing exactly this host, else empty
  api GET /nginx/certificates "${AUTH[@]}" | jq -r --arg d "$1" '
    ($d | sub("^[^.]+\\."; "*.")) as $w
    | ([.[] | select(.domain_names | index($w))] | sort_by(.expires_on) | last // empty | .id)
      // ([.[] | select(.domain_names | index($d))] | sort_by(.expires_on) | last // empty | .id)
      // empty'
}

certificate() { # HOST -> a certificate id, requesting one through the HTTP challenge when NPM has none
  local host="$1" id
  id=$(cert_for "$host")
  if [ -n "$id" ]; then
    echo "[cert] $host: using certificate #$id" >&2
  else
    echo "[cert] $host: requesting a certificate through the HTTP challenge…" >&2
    id=$(jq -n --arg d "$host" '{provider: "letsencrypt", nice_name: $d, domain_names: [$d], meta: {dns_challenge: false}}' \
      | api POST /nginx/certificates "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary @- | jq -r .id)
    echo "[cert] $host: created certificate #$id" >&2
  fi
  printf '%s' "$id"
}

# --- proxy hosts
# Berlina: long timeouts and no buffering, for live logs and large resumable uploads later.
BERLINA_ADVANCED='client_max_body_size 64m;
proxy_request_buffering off;
proxy_buffering off;
proxy_read_timeout 3600s;
proxy_send_timeout 3600s;'

upsert_host() { # DOMAIN PORT CERT_ID ADVANCED_CONFIG
  local domain="$1" port="$2" cert="$3" advanced="$4" id payload
  id=$(api GET /nginx/proxy-hosts "${AUTH[@]}" | jq -r --arg d "$domain" '[.[] | select(.domain_names | index($d))][0].id // empty')
  payload=$(jq -n --arg d "$domain" --argjson p "$port" --argjson c "$cert" --arg a "$advanced" \
    '{domain_names: [$d], forward_scheme: "http", forward_host: "host.docker.internal", forward_port: $p,
      certificate_id: $c, ssl_forced: true, http2_support: true, hsts_enabled: true, hsts_subdomains: false,
      block_exploits: true, allow_websocket_upgrade: true, caching_enabled: false, access_list_id: 0,
      advanced_config: $a, meta: {}, locations: []}')
  if [ -n "$id" ]; then
    api PUT "/nginx/proxy-hosts/$id" "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$payload" >/dev/null
    echo "[host] $domain: updated host #$id -> :$port (cert #$cert)"
  else
    id=$(api POST /nginx/proxy-hosts "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary "$payload" | jq -r .id)
    echo "[host] $domain: created host #$id -> :$port (cert #$cert)"
  fi
}

upsert_host "$BERLINA_HOST" 8400 "$(certificate "$BERLINA_HOST")" "$BERLINA_ADVANCED"
for h in "${AUTH_HOSTS[@]}"; do upsert_host "$h" 9091 "$(certificate "$h")" ''; done
# upsert_host clears the auth hosts' advanced config: put Berlina's look on the sign-in pages back.
bash "$(dirname "$0")/auth-theme.sh"

# --- check from outside (through Cloudflare)
sleep 3
for url in "$BERLINA_URL/healthz" $(for h in "${AUTH_HOSTS[@]}"; do echo "https://$h/api/health"; done); do
  code=$(curl -sS -m 20 -o /dev/null -w '%{http_code}' "$url" || echo "---")
  echo "[check] $url -> $code"
done
