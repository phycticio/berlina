#!/usr/bin/env bash
# Read-only facts about this server for scripts/apps-check.mjs (connected apps): which containers there are, the
# proxy's routes, Uptime Kuma's monitors, and how each probe target answers. It changes nothing.
#
#   bash scripts/apps-facts.sh [--status DIR] TARGET...      each target one argument:
#     "R host /path"        through the proxy on this server (https, resolved to 127.0.0.1: never out to the internet)
#     "U url [host]"        from the server itself (an app on the host, or another machine)
#     "C name:port/path [host]"   from inside the proxy's container (an app on a Docker network), or else from
#                           inside that container itself (an app no proxy reaches)
#   With a host, it goes as the Host header, as the proxy sends it.
#   --status: Berlina's status folder (<control_dir>/status), for how each app's last nightly copy went.
#
# Prints one tab-separated line per fact:
#   container NAME STATE PROJECT IPS IMAGE | proxy npm|caddy|none NAME | npm FILE:LINE (proxy host lines) |
#   monitor TYPE ACTIVE URL HOSTNAME PORT | kuma none|unreadable | probe KIND TARGET CODE REDIRECT |
#   appbackup ID LAST-OK STATE MESSAGE | appbackups none|unreadable
# Never prints environment values or secrets: monitor URLs lose their query and any user:password.
# scripts/apps-check.mjs runs it over ssh (server.ssh) or bin/berlina runs it on the server.
set -uo pipefail
status_dir=""
if [ "${1:-}" = --status ]; then status_dir=${2:-}; shift 2; fi
export PATH="/Applications/Docker.app/Contents/Resources/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
T=$'\t'

if ! command -v docker >/dev/null 2>&1 || ! docker info >/dev/null 2>&1 </dev/null; then
  echo "proxy${T}none${T}"
  echo "kuma${T}unreadable"
  echo "docker${T}unreachable"
else
  ids=$(docker ps -aq </dev/null)
  if [ -n "$ids" ]; then
    # shellcheck disable=SC2086
    docker inspect --format '{{.Name}}{{"\t"}}{{.State.Status}}{{"\t"}}{{index .Config.Labels "com.docker.compose.project"}}{{"\t"}}{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}{{"\t"}}{{.Config.Image}}' $ids </dev/null \
      | sed 's#^/##' | while IFS= read -r l; do printf 'container\t%s\n' "$l"; done
  fi

  running=$(docker ps --format '{{.Names}} {{.Image}}' </dev/null)
  proxy=$(printf '%s\n' "$running" | awk '$2 ~ /nginx-proxy-manager/ {print $1; exit}')
  if [ -n "$proxy" ]; then
    echo "proxy${T}npm${T}$proxy"
    docker exec "$proxy" sh -c 'grep -HE "server_name|set .(server|port|forward_scheme) |location |return 30[1278] |authelia" /data/nginx/proxy_host/*.conf' </dev/null 2>/dev/null \
      | while IFS= read -r l; do printf 'npm\t%s\n' "$l"; done
  elif printf '%s\n' "$running" | awk '{print $1}' | grep -qx berlina_caddy; then
    proxy=berlina_caddy
    echo "proxy${T}caddy${T}$proxy"
  else
    echo "proxy${T}none${T}"
  fi

  kuma=$(printf '%s\n' "$running" | awk '$2 ~ /uptime-kuma/ {print $1; exit}')
  if [ -z "$kuma" ]; then
    echo "kuma${T}none"
  elif out=$(docker exec "$kuma" sqlite3 -readonly -separator "$T" /app/data/kuma.db \
      "select type, active, coalesce(url,''), coalesce(hostname,''), coalesce(port,'') from monitor" </dev/null 2>/dev/null); then
    printf '%s\n' "$out" | while IFS="$T" read -r type active url hostname port; do
      url=${url%%\?*}
      url=$(printf '%s' "$url" | sed -E 's#://[^/@]*@#://#')
      printf 'monitor\t%s\t%s\t%s\t%s\t%s\n' "$type" "$active" "$url" "$hostname" "$port"
    done
  else
    echo "kuma${T}unreadable"
  fi
fi

# How each connected app's last nightly copy went (`berlina backup` writes it; ids, dates and short messages only).
if [ -n "$status_dir" ]; then
  if [ ! -e "$status_dir/apps-backup.tsv" ]; then echo "appbackups${T}none"
  elif [ -r "$status_dir/apps-backup.tsv" ]; then while IFS= read -r l; do [ -n "$l" ] && printf 'appbackup\t%s\n' "$l"; done <"$status_dir/apps-backup.tsv"
  else echo "appbackups${T}unreadable"; fi
fi

inner='if command -v curl >/dev/null 2>&1; then curl -s -o /dev/null -w "%{http_code}\t%{redirect_url}" --max-time 10 ${2:+-H "Host: $2"} "$1"; else c=$(wget -S --spider -T 10 ${2:+--header "Host: $2"} "$1" 2>&1 | awk "/HTTP\\//{c=\$2} END{print c}"); printf "%s\t" "${c:-000}"; fi'
for t in "$@"; do
  kind=${t%% *}
  rest=${t#* }
  out=""
  case $kind in
    R)
      host=${rest%% *}
      path=${rest#* }
      out=$(curl -sk -o /dev/null -w '%{http_code}\t%{redirect_url}' --max-time 8 --resolve "$host:443:127.0.0.1" "https://$host$path" </dev/null 2>/dev/null) ;;
    U)
      url=${rest%% *}
      vhost=""; [ "$rest" != "$url" ] && vhost=${rest#* }
      out=$(curl -sk -o /dev/null -w '%{http_code}\t%{redirect_url}' --max-time 10 ${vhost:+-H "Host: $vhost"} "$url" </dev/null 2>/dev/null) ;;
    C)
      spec=${rest%% *}
      vhost=""; [ "$rest" != "$spec" ] && vhost=${rest#* }
      name=${spec%%:*}
      after=${spec#*:}
      port=${after%%/*}
      path=/${after#*/}
      [ "$after" = "$port" ] && path=/
      if [ -n "${proxy:-}" ]; then
        # By name first; then by the container's addresses (a proxy that shares its network but not its DNS).
        for addr in "$name" $(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$name" </dev/null 2>/dev/null); do
          out=$(docker exec "$proxy" sh -c "$inner" sh "http://$addr:$port$path" "$vhost" </dev/null 2>/dev/null)
          [ "${out%%"$T"*}" != "000" ] && [ -n "$out" ] && break
        done
      fi
      if [ -z "$out" ] || [ "${out%%"$T"*}" = "000" ]; then
        out=$(docker exec "$name" sh -c "$inner" sh "http://127.0.0.1:$port$path" "$vhost" </dev/null 2>/dev/null)
      fi ;;
  esac
  [ -z "$out" ] && out="000${T}"
  printf 'probe\t%s\t%s\t%s\n' "$kind" "$rest" "$out"
done
exit 0
