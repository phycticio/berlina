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

# Charlie (LibreChat): its client secret and the session secret LibreChat's OpenID login needs.
C="$BASE/charlie"
mkdir -p "$C"; chmod 700 "$C"
client_secret charlie "$C"
make "$C/openid-session.secret" 64
chmod 600 "$C"/*

# Immich: its client secret (scripts/sso-immich.sh puts it into Immich's settings).
I="$BASE/immich"
mkdir -p "$I"; chmod 700 "$I"
client_secret immich "$I"
chmod 600 "$I"/*

# Jellyfin: its client secret (scripts/sso-jellyfin.sh puts it into the SSO plugin's settings).
JF="$BASE/jellyfin"
mkdir -p "$JF"; chmod 700 "$JF"
client_secret jellyfin "$JF"
chmod 600 "$JF"/*

chmod 600 "$A"/* "$P"/*
