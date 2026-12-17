#!/bin/bash
# Creates Berlina's secrets on the server, once. It never overwrites a secret that exists.
# Run on the server:  bash <project_dir>/scripts/gen-secrets.sh
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

AUTHELIA_IMAGE=authelia/authelia:4.39.20
BASE="$BERLINA_SECRETS"
A="$BASE/authelia"; P="$BASE/app"
docker image inspect "$AUTHELIA_IMAGE" >/dev/null 2>&1 || docker pull -q "$AUTHELIA_IMAGE" >/dev/null
umask 077
mkdir -p "$A" "$P"
chmod 700 "$BASE" "$A" "$P"

rand() { python3 -c 'import secrets,string,sys; a=string.ascii_letters+string.digits; print("".join(secrets.choice(a) for _ in range(int(sys.argv[1]))), end="")' "$1"; }
make() { # FILE LENGTH
  if [ -s "$1" ]; then echo "keep   $1"; else rand "$2" >"$1"; echo "create $1"; fi
}

make "$A/session.secret" 64
make "$A/storage.key" 64
make "$A/reset-jwt.secret" 64
make "$A/oidc-hmac.secret" 64

if [ -s "$A/oidc-jwks-rsa.pem" ]; then echo "keep   $A/oidc-jwks-rsa.pem"; else
  tmp="$(mktemp -d "$HOME/.berlina-keygen.XXXXXX")"; trap 'rm -rf "$tmp"' EXIT   # under ~ so Colima can see it
  docker run --rm -v "$tmp:/k" "$AUTHELIA_IMAGE" authelia crypto pair rsa generate --bits 2048 --directory /k >/dev/null
  mv "$tmp/private.pem" "$A/oidc-jwks-rsa.pem"
  echo "create $A/oidc-jwks-rsa.pem"
fi

# OIDC client secrets: the app gets the secret, Authelia only its PBKDF2 digest.
client_secret() { # NAME DIR-FOR-THE-PLAIN-SECRET
  local name="$1" dir="$2" out
  if [ -s "$dir/oidc-client-$name.secret" ] && [ -s "$A/oidc-client-$name.digest" ]; then
    echo "keep   oidc client secret ($name)"
    return
  fi
  out="$(docker run --rm "$AUTHELIA_IMAGE" authelia crypto hash generate pbkdf2 --variant sha512 --random --random.length 72 --random.charset rfc3986)"
  printf '%s' "$(sed -n 's/^Random Password: //p' <<<"$out")" >"$dir/oidc-client-$name.secret"
  printf '%s' "$(sed -n 's/^Digest: //p' <<<"$out")" >"$A/oidc-client-$name.digest"
  [ -s "$dir/oidc-client-$name.secret" ] && [ -s "$A/oidc-client-$name.digest" ] || { echo "ERROR: could not parse the client secret" >&2; exit 1; }
  echo "create oidc client secret ($name)"
}
client_secret berlina "$P"

# Every other OIDC client in berlina.yaml (sso.oidc_clients, listed in BERLINA_OIDC_CLIENTS): the plain secret in
# <secrets>/<client>/ for the script that sets the app up, the digest beside Authelia's other secrets.
for c in ${BERLINA_OIDC_CLIENTS:-}; do
  mkdir -p "$BASE/$c"; chmod 700 "$BASE/$c"
  client_secret "$c" "$BASE/$c"
  # Charlie (LibreChat) also needs a session secret for its OpenID login.
  if [ "$c" = charlie ]; then make "$BASE/$c/openid-session.secret" 64; fi
  chmod 600 "$BASE/$c"/*
done

# The market for a LibreChat Berlina doesn't run (market: in berlina.yaml): its token for Berlina's catalog.
if [ -n "${BERLINA_MARKET:-}" ]; then make "$P/market.token" 48; fi

# Each module's own secrets (modules/<id>/hooks/secrets.sh, sourced: they use make and BASE).
for m in ${BERLINA_MODULES:-}; do
  f="$(dirname "$0")/../modules/$m/hooks/secrets.sh"
  # shellcheck source=/dev/null
  if [ -f "$f" ]; then . "$f"; fi
done

chmod 600 "$A"/* "$P"/*
# Caddy with proxy.tls internal: Berlina's own certificate authority. Caddy signs each site's certificate with
# it; the app trusts root.crt (public), and people install it on their devices for a private network.
if [ "${BERLINA_PROXY:-}" = caddy ] && [ "${BERLINA_PROXY_TLS:-}" = internal ]; then
  CA="$BASE/caddy"
  mkdir -p "$CA"; chmod 711 "$CA"
  if [ -s "$CA/root.key" ] && [ -s "$CA/root.crt" ]; then echo "keep   $CA/root.crt"; else
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 \
      -subj "/CN=Berlina local CA $(hostname -s)" \
      -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign \
      -keyout "$CA/root.key" -out "$CA/root.crt" 2>/dev/null
    echo "create $CA/root.crt"
  fi
  chmod 600 "$CA/root.key"; chmod 644 "$CA/root.crt"
fi

# Backups (backup.repository): restic's password. Without it the copies can't be read; the recovery kit shows it.
if [ -n "${BACKUP_REPO:-}" ]; then
  mkdir -p "$BASE/backup"; chmod 700 "$BASE/backup"
  make "$BASE/backup/restic.password" 48
  chmod 600 "$BASE/backup/restic.password"
fi

# On Linux the app and Authelia run as uid 1000 and read these through read-only mounts; on a Mac, Colima's
# file sharing maps the owner instead.
if [ "${BERLINA_PLATFORM:-}" = linux ] && [ "$(id -u)" = 0 ]; then
  chown -R 1000:1000 "$A" "$P"
  chmod 711 "$BASE"
fi
