# Charlie's secrets, made once (sourced by scripts/gen-secrets.sh, which defines make and BASE, and has already
# made the OIDC client secret, charlie/oidc-client-charlie.secret). LibreChat reads secrets only from its
# environment, so librechat.env (Compose's env_file for it) is rebuilt from these files every time:
#   creds.key, creds.iv            encrypt the keys people save in LibreChat
#   jwt.secret, jwt-refresh.secret  LibreChat's own sessions
#   openid-session.secret           the OpenID sign-in's session
#   ai.key                          the AI provider's key (the installer writes it; none for ollama or none)
#   ../app/market.token             Charlie's token for Berlina's catalog (the market agent)
C="$BASE/charlie"
mkdir -p "$C"; chmod 700 "$C"
hex() { if [ -s "$1" ]; then echo "keep   $1"; else openssl rand -hex "$2" | tr -d '\n' >"$1"; echo "create $1"; fi; }
hex "$C/creds.key" 32
hex "$C/creds.iv" 16
make "$C/jwt.secret" 64
make "$C/jwt-refresh.secret" 64
make "$C/openid-session.secret" 64
# The market: Charlie asks Berlina's app for the catalog with this token (app/server/market.ts reads it there).
make "$P/market.token" 48
key_line=""
if [ -n "${CHARLIE_AI_KEY_VAR:-}" ]; then
  if [ -s "$C/ai.key" ]; then
    k=$(cat "$C/ai.key")
    [[ $k =~ ^[!-~]+$ ]] && [[ $k != *[\"\'\#\$]* ]] || { echo "ERROR: $C/ai.key must be one line without spaces, quotes, # or \$" >&2; exit 1; }
    key_line="$CHARLIE_AI_KEY_VAR=$k"
  else
    echo "WARNING: no AI key in $C/ai.key: Charlie starts, but can't answer until it is there (then: sudo berlina install)" >&2
  fi
fi
{
  echo "# Made by modules/charlie/hooks/secrets.sh from the files beside it; rebuilt on every install."
  echo "CREDS_KEY=$(cat "$C/creds.key")"
  echo "CREDS_IV=$(cat "$C/creds.iv")"
  echo "JWT_SECRET=$(cat "$C/jwt.secret")"
  echo "JWT_REFRESH_SECRET=$(cat "$C/jwt-refresh.secret")"
  echo "OPENID_CLIENT_SECRET=$(cat "$C/oidc-client-charlie.secret")"
  echo "OPENID_SESSION_SECRET=$(cat "$C/openid-session.secret")"
  echo "BERLINA_MARKET_TOKEN=$(cat "$P/market.token")"
  [ -z "$key_line" ] || echo "$key_line"
} >"$C/librechat.env.tmp"
chmod 600 "$C/librechat.env.tmp"
if cmp -s "$C/librechat.env.tmp" "$C/librechat.env"; then rm "$C/librechat.env.tmp"; echo "keep   $C/librechat.env"
else mv "$C/librechat.env.tmp" "$C/librechat.env"; echo "write  $C/librechat.env"; fi
unset k key_line
chmod 600 "$C"/*
