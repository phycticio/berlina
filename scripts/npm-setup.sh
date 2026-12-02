#!/bin/bash
# Creates or updates the Nginx Proxy Manager hosts for Berlina. Running it again updates them.
#   berlina.mody.es    -> host.docker.internal:8400  (Berlina)        } wildcard certificate *.mody.es
#   auth.mody.es       -> host.docker.internal:9091  (Authelia)       } (#11, renewed by NPM via Cloudflare DNS)
#   auth.mody.cloud    -> host.docker.internal:9091  (wildcard certificate *.mody.cloud, #30)
#   auth.phycticio.com -> host.docker.internal:9091  (Let's Encrypt, HTTP challenge)
#
# Run on the server:  bash <project_dir>/scripts/npm-setup.sh
# The NPM login comes from <control_dir>/secrets/npm/credentials.json ({"email","password"})
# when that file exists; otherwise it is asked for in the terminal.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"

NPM_URL="${NPM_URL:-http://127.0.0.1:81}"
WILDCARD_MODY_CLOUD=30
WILDCARD_MODY_ES=11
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
cert_for() { # DOMAIN -> id of a certificate that lists exactly this domain, or empty
  api GET /nginx/certificates "${AUTH[@]}" | jq -r --arg d "$1" '[.[] | select(.domain_names | index($d))][0].id // empty'
}

check_wildcard() { # ID DOMAIN
  api GET "/nginx/certificates/$1" "${AUTH[@]}" | jq -e --arg d "$2" '.domain_names | index($d)' >/dev/null \
    || die "certificate #$1 is not the $2 wildcard any more; update the number at the top of this script"
}
check_wildcard "$WILDCARD_MODY_ES" '*.mody.es'
MODY_ES_CERT=$WILDCARD_MODY_ES
check_wildcard "$WILDCARD_MODY_CLOUD" '*.mody.cloud'


PHYCTICIO_CERT=$(cert_for auth.phycticio.com)
if [ -n "$PHYCTICIO_CERT" ]; then
  echo "[cert] auth.phycticio.com: using existing certificate #$PHYCTICIO_CERT"
else
  echo "[cert] Requesting auth.phycticio.com through the HTTP challenge…"
  PHYCTICIO_CERT=$(jq -n '{provider: "letsencrypt", nice_name: "auth.phycticio.com", domain_names: ["auth.phycticio.com"], meta: {dns_challenge: false}}' \
    | api POST /nginx/certificates "${AUTH[@]}" -H 'Content-Type: application/json' --data-binary @- | jq -r .id)
  echo "[cert] Created certificate #$PHYCTICIO_CERT"
fi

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

upsert_host berlina.mody.es 8400 "$MODY_ES_CERT" "$BERLINA_ADVANCED"
upsert_host auth.mody.es 9091 "$MODY_ES_CERT" ''
upsert_host auth.mody.cloud 9091 "$WILDCARD_MODY_CLOUD" ''
upsert_host auth.phycticio.com 9091 "$PHYCTICIO_CERT" ''
# upsert_host clears the auth hosts' advanced config: put Berlina's look on the sign-in pages back.
bash "$(dirname "$0")/auth-theme.sh"

# --- check from outside (through Cloudflare)
sleep 3
for url in https://berlina.mody.es/healthz https://auth.mody.es/api/health https://auth.mody.cloud/api/health https://auth.phycticio.com/api/health; do
  code=$(curl -sS -m 20 -o /dev/null -w '%{http_code}' "$url" || echo "---")
  echo "[check] $url -> $code"
done
