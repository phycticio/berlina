#!/bin/bash
# Turns on "Sign in with Berlina" in Jellyfin (Jellyfin.app 10.10.7 at video.mody.cloud and stream.phycticio.com).
# Run on the server:
#   bash <project_dir>/scripts/sso-jellyfin.sh           apply
#   bash <project_dir>/scripts/sso-jellyfin.sh --force   restart Jellyfin even if someone is watching
#   bash <project_dir>/scripts/sso-jellyfin.sh --undo    remove the provider and the button
#
# What it does:
# 1. Installs the SSO-Auth plugin by 9p4 (3.5.2.4, the last one built for Jellyfin 10.9/10.10; zip
#    checksum pinned) and restarts Jellyfin once to load it, through Charlie's jellyfin-control job
#    (about 12 s). It refuses to restart while something is playing, unless --force.
# 2. Adds the OpenID provider "berlina": issuer auth.mody.es, client "jellyfin", only the Authelia groups
#    admins, family and jellyfin. The login is matched to the Jellyfin account with the same username (the
#    existing admin and family accounts). Permissions are left alone (no role sync), and accounts keep Jellyfin's own password
#    provider, so TV and phone apps keep logging in with passwords or Quick Connect.
# 3. Adds a "Sign in with Berlina" button under Jellyfin's login form (Branding > login disclaimer),
#    backing up branding.xml once as branding.xml.before-sso.
# To call Jellyfin's API it adds a temporary API key to Jellyfin's database and removes it again when
# the script ends, whatever happens. The key and the client secret are never printed.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need BERLINA_SECRETS APP_CHARLIE_CONTROL APP_JELLYFIN_DATA
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
J="$APP_JELLYFIN_DATA"
DB="$J/data/jellyfin.db"
JF=http://127.0.0.1:8096
SECRET_FILE="$BERLINA_SECRETS/jellyfin/oidc-client-jellyfin.secret"
CONTROL="$APP_CHARLIE_CONTROL/jellyfin"
PLUGIN_VERSION=3.5.2.4
PLUGIN_URL="https://github.com/9p4/jellyfin-plugin-sso/releases/download/v$PLUGIN_VERSION/sso-authentication_$PLUGIN_VERSION.zip"
PLUGIN_MD5=e325bcf4c60c5cae3e0cd4614faae07a   # from the plugin's release manifest
PLUGIN_DIR="$J/plugins/SSO Authentication_$PLUGIN_VERSION"
MODE=apply; case "${1:-}" in --undo) MODE=undo ;; --force) MODE=force ;; "") ;; *) echo "unknown option $1" >&2; exit 1 ;; esac

[ $MODE = undo ] || [ -s "$SECRET_FILE" ] || { echo "missing $SECRET_FILE: run scripts/gen-secrets.sh" >&2; exit 1; }
curl -sf -o /dev/null "$JF/health" || { echo "Jellyfin does not answer on $JF" >&2; exit 1; }

# Temporary API key (Jellyfin keeps API keys as plain 32-hex tokens).
KEY=$(/usr/bin/python3 -I -c 'import uuid; print(uuid.uuid4().hex)')
sqlite3 "$DB" ".timeout 10000" "INSERT INTO ApiKeys (DateCreated, DateLastActivity, Name, AccessToken) VALUES (strftime('%Y-%m-%d %H:%M:%f','now'), strftime('%Y-%m-%d %H:%M:%f','now'), 'berlina sso-jellyfin.sh (temporary)', '$KEY')"
trap 'sqlite3 "$DB" ".timeout 10000" "DELETE FROM ApiKeys WHERE AccessToken = '\''$KEY'\''" && echo "temporary API key removed"' EXIT

API_PY='
import os, sys, urllib.request
method, path = sys.argv[1], sys.argv[2]
body = sys.stdin.buffer.read() if len(sys.argv) > 3 else None
req = urllib.request.Request(os.environ["JF"] + path, method=method, data=body, headers={
    "Authorization": "MediaBrowser Token=\"%s\"" % os.environ["KEY"], "Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=30) as r:
    sys.stdout.write(r.read().decode())
'
api() { KEY="$KEY" JF="$JF" /usr/bin/python3 -I -c "$API_PY" "$@"; }   # METHOD PATH [- = JSON body on stdin]
plugin_status() { api GET /Plugins | /usr/bin/python3 -I -c 'import json,sys; print(next((p["Status"] for p in json.load(sys.stdin) if p["Id"].replace("-","").lower()=="505ce9d1d91642fa86ca673ef241d7df"), "missing"))'; }

if [ $MODE = undo ]; then
  [ "$(plugin_status)" = missing ] || api GET /sso/OID/Del/berlina >/dev/null
  echo "provider berlina removed"
  if [ -s "$J/config/branding.xml.before-sso" ]; then
    api GET /System/Configuration/branding | BACKUP="$J/config/branding.xml.before-sso" /usr/bin/python3 -I -c '
import json, os, sys, xml.etree.ElementTree as ET
b = json.load(sys.stdin); old = ET.parse(os.environ["BACKUP"]).getroot()
for k in ("LoginDisclaimer", "CustomCss"): b[k] = old.findtext(k) or ""
print(json.dumps(b))' | api POST /System/Configuration/branding -
    echo "login page button removed (branding as before)"
  fi
  echo "Done: Jellyfin is back to password login only (the plugin stays installed, unused)."
  exit 0
fi

# 1. The plugin.
if [ "$(plugin_status)" != Active ]; then
  if [ ! -s "$PLUGIN_DIR/SSO-Auth.dll" ]; then
    tmp=$(mktemp -d); zip="$tmp/sso.zip"
    curl -sfL "$PLUGIN_URL" -o "$zip"
    [ "$(md5 -q "$zip")" = "$PLUGIN_MD5" ] || { echo "plugin zip checksum mismatch" >&2; rm -rf "$tmp"; exit 1; }
    mkdir -p "$PLUGIN_DIR"; unzip -q -o "$zip" -d "$PLUGIN_DIR"; rm -rf "$tmp"
    echo "plugin $PLUGIN_VERSION copied to $PLUGIN_DIR"
  fi
  playing=$(api GET /Sessions | /usr/bin/python3 -I -c 'import json,sys; print(sum(1 for s in json.load(sys.stdin) if s.get("NowPlayingItem")))')
  if [ "$playing" != 0 ] && [ $MODE != force ]; then
    echo "Jellyfin needs a restart to load the plugin, but $playing session(s) are playing right now." >&2
    echo "Run again later, or with --force." >&2
    exit 2
  fi
  id="berlina-sso-$(/usr/bin/python3 -I -c 'import uuid; print(uuid.uuid4().hex[:12])')"
  : >"$CONTROL/requests/restart-$id.req"
  echo "restarting Jellyfin (request $id)..."
  for _ in $(seq 1 90); do
    sleep 2
    /usr/bin/python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); sys.exit(0 if d["id"]==sys.argv[2] else 1)' \
      "$CONTROL/status/last-restart.json" "$id" 2>/dev/null && break
  done
  /usr/bin/python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1])); print("restart: %s: %s" % (d["result"], d["message"])); sys.exit(0 if d["id"]==sys.argv[2] and d["result"]=="ok" else 1)' \
    "$CONTROL/status/last-restart.json" "$id" || { echo "Jellyfin restart did not finish well; check $CONTROL/control.log" >&2; exit 1; }
  for _ in $(seq 1 30); do [ "$(plugin_status 2>/dev/null)" = Active ] && break; sleep 2; done
fi
echo "plugin: $(plugin_status)"

# 2. The provider. Links made earlier (CanonicalLinks) are kept.
api GET /sso/OID/Get | SECRET_FILE="$SECRET_FILE" /usr/bin/python3 -I -c '
import json, os, sys
old = (json.load(sys.stdin) or {}).get("berlina") or {}
print(json.dumps({
    "OidEndpoint": "https://auth.mody.es",
    "OidClientId": "jellyfin",
    "OidSecret": open(os.environ["SECRET_FILE"]).read().strip(),
    "Enabled": True,
    "EnableAuthorization": False,        # never touch admin or library permissions
    "EnableAllFolders": False, "EnabledFolders": [], "EnableFolderRoles": False, "FolderRoleMapping": [],
    "AdminRoles": [],
    "Roles": ["admins", "family", "jellyfin"],   # Authelia groups allowed in (Authelia checks this too)
    "RoleClaim": "groups",
    "OidScopes": ["email", "groups"],
    "DefaultUsernameClaim": "preferred_username",
    # The plugin sets Live TV access and management on every login: access for everyone,
    # management only for admins and family (as the existing accounts have today).
    "EnableLiveTv": True, "EnableLiveTvManagement": False,
    "EnableLiveTvRoles": True, "LiveTvRoles": [], "LiveTvManagementRoles": ["admins", "family"],
    "DefaultProvider": "",               # keep Jellyfin password login for the TV and phone apps
    "SchemeOverride": "https",           # Jellyfin sees plain http from NPM
    "NewPath": True,
    "DisableHttps": False, "DoNotValidateEndpoints": False, "DoNotValidateIssuerName": False,
    "CanonicalLinks": old.get("CanonicalLinks") or {},
}))' | api POST /sso/OID/Add/berlina - >/dev/null
echo "provider berlina set (only Authelia groups admins, family and jellyfin)"

# 3. The button on the login page.
[ -e "$J/config/branding.xml.before-sso" ] || cp -p "$J/config/branding.xml" "$J/config/branding.xml.before-sso"
api GET /System/Configuration/branding | /usr/bin/python3 -I -c '
import json, sys
b = json.load(sys.stdin)
b["LoginDisclaimer"] = "<a class=\"raised block emby-button button-submit berlina-sso\" href=\"/sso/OID/start/berlina\">Sign in with Berlina</a>"
b["CustomCss"] = "a.berlina-sso { display: block; text-align: center; text-decoration: none; margin: 1em 0; }"
print(json.dumps(b))' | api POST /System/Configuration/branding - >/dev/null
echo "login page: Sign in with Berlina button added"

# Check: the button leads to Authelia on both hostnames, with the right client and callback.
for host in video.mody.cloud stream.phycticio.com; do
  loc=$(curl -s -o /dev/null -w '%{redirect_url}' "https://$host/sso/OID/start/berlina")
  cb="redirect_uri=https%3A%2F%2F$host%2Fsso%2FOID%2Fredirect%2Fberlina"
  res=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$loc")
  if [[ $loc == https://auth.mody.es/* && $loc == *client_id=jellyfin* && $loc == *"$cb"* && $loc == *code_challenge_method=S256* \
        && $res == 30[23]\ https://auth.mody.es/* && $res != *error=* ]]; then
    echo "$host: the button leads to Authelia, which accepts it"
  else
    echo "WARNING: $host: start ${loc%%\?*}, Authelia answered ${res%%\?*} ${res#*error=}" >&2; exit 1
  fi
done
