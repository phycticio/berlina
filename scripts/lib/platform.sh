# What differs between the two systems Berlina installs on, sourced by bin/berlina (after CODE is set):
#   Linux (Ubuntu 24.04): run as root; Docker Engine; systemd timers; /etc/berlina and /var/lib/berlina.
#   macOS (14 or newer):  run as the Mac's own user (never sudo); Docker inside a Colima VM (profile "berlina",
#                         Homebrew's colima, docker and docker-compose); launchd jobs; ~/berlina-control.
# Everything else in bin/berlina and lifecycle.sh calls the helpers below instead of a system's own command.

OS=$(uname -s)
is_mac() { [ "$OS" = Darwin ]; }

if is_mac; then
  # Homebrew's tools first: bash 5, OpenSSL 3, colima, docker. (launchd jobs start with a bare PATH.)
  for _p in /opt/homebrew/bin /usr/local/bin; do [ -x "$_p/brew" ] && PATH="$_p:$PATH"; done
  export PATH
  # Another control folder or Colima profile (tests, a second Berlina): given once to `berlina install` in the
  # environment, kept in $CODE/.mac-dirs for the commands after it, and passed on to the jobs and to updates.
  if [ -f "$CODE/.mac-dirs" ]; then
    [ -n "${BERLINA_CONTROL_DIR:-}" ] || BERLINA_CONTROL_DIR=$(sed -n 's/^BERLINA_CONTROL_DIR=//p' "$CODE/.mac-dirs")
    [ -n "${BERLINA_COLIMA_PROFILE:-}" ] || BERLINA_COLIMA_PROFILE=$(sed -n 's/^BERLINA_COLIMA_PROFILE=//p' "$CODE/.mac-dirs")
  fi
  CONTROL=${BERLINA_CONTROL_DIR:-$HOME/berlina-control}
  ETC=$CONTROL/etc
  COLIMA_PROFILE=${BERLINA_COLIMA_PROFILE:-berlina}
  export BERLINA_CONTROL_DIR=$CONTROL BERLINA_COLIMA_PROFILE=$COLIMA_PROFILE
  # Berlina's own Colima, whatever docker context the person uses for other things.
  export DOCKER_HOST="unix://$HOME/.colima/$COLIMA_PROFILE/docker.sock"
  CMD_LINK="$(brew --prefix 2>/dev/null || echo /opt/homebrew)/bin/berlina"
  AS=""   # how the messages say to run berlina
else
  CONTROL=/var/lib/berlina
  ETC=/etc/berlina
  COLIMA_PROFILE=""
  CMD_LINK=/usr/local/bin/berlina
  AS="sudo "
fi

# Root on Linux; the Mac's user on macOS (Homebrew and Colima refuse root).
need_admin() {
  if is_mac; then
    [ "$(id -u)" != 0 ] || die "$(t 'En un Mac, sin sudo: berlina' 'On a Mac, without sudo: berlina') $*"
  else
    [ "$(id -u)" = 0 ] || die "$(t 'Ejecútalo con sudo: sudo berlina' 'Run it with sudo: sudo berlina') $*"
  fi
}

# Messages are written for Linux ("sudo berlina", /etc/berlina…); on a Mac they name the Mac's command and folders.
localise() {
  local s="$1"
  if is_mac; then
    s=${s//sudo berlina/berlina}
    s=${s//| sudo sh/| sh}
    s=${s//\/etc\/berlina/$ETC}
    s=${s//\/var\/lib\/berlina/$CONTROL}
    s=${s//\/opt\/berlina/$CODE}
  fi
  printf '%s' "$s"
}

os_name() {
  if is_mac; then printf 'macOS %s' "$(sw_vers -productVersion)"
  else (. /etc/os-release 2>/dev/null; printf '%s' "${PRETTY_NAME:-Linux}"); fi
}
os_supported() { # Ubuntu 24.04, or macOS 14 and newer
  if is_mac; then [ "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 ]
  else (. /etc/os-release 2>/dev/null; [ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = 24.04 ]); fi
}
arch_name() { case "$(uname -m)" in x86_64 | amd64) echo x86_64 ;; aarch64 | arm64) echo "$(uname -m)" ;; *) return 1 ;; esac; }
mem_mb() {
  if is_mac; then echo $(($(sysctl -n hw.memsize) / 1048576))
  else awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo; fi
}
cpu_count() { if is_mac; then sysctl -n hw.ncpu; else nproc; fi; }
free_gb() { df -Pk "$1" 2>/dev/null | awk 'NR==2 {print int($4 / 1048576)}'; }
same_disk() { [ "$(df -P "$1" 2>/dev/null | awk 'NR==2 {print $1}')" = "$(df -P "$2" 2>/dev/null | awk 'NR==2 {print $1}')" ]; }

clock_in_sync() {
  if is_mac; then
    # sntp asks a time server without changing anything; more than 30 s off breaks 2FA codes.
    local off; off=$(sntp -t 5 time.apple.com 2>/dev/null | awk '{print $1}' | tr -d '+-' | head -1)
    [ -n "$off" ] && awk -v o="$off" 'BEGIN { exit !(o < 30) }'
  else
    [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]
  fi
}
default_timezone() {
  if is_mac; then readlink /etc/localtime | sed 's|.*/zoneinfo/||'
  else timedatectl show -p Timezone --value 2>/dev/null || echo UTC; fi
}

port_owner() { # PORT: prints who listens on it (or "?"), fails when nobody does
  local p="$1" who=""
  if is_mac; then
    who=$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1}')
    # lsof only sees this user's programs: a connection tells whether anything else listens.
    [ -n "$who" ] || nc -z -G 2 127.0.0.1 "$p" >/dev/null 2>&1 || return 1
  else
    ss -ltnH "sport = :$p" 2>/dev/null | grep -q . || return 1
    who=$(ss -ltnpH "sport = :$p" | head -1 | sed 's/.*users:((\("[^"]*"\).*/\1/')
  fi
  printf '%s' "${who:-?}"
}

my_ips() { if is_mac; then ifconfig | awk '/inet / && $2 != "127.0.0.1" {print $2}' | tr '\n' ' '; else hostname -I 2>/dev/null; fi; }
resolve_v4() { # HOST: its IPv4 addresses, space-separated
  python3 -I -c 'import socket,sys
try: print(" ".join(sorted({a[4][0] for a in socket.getaddrinfo(sys.argv[1], None, socket.AF_INET)})))
except OSError: pass' "$1"
}

file_mtime() { date -r "$1" +%s 2>/dev/null || echo 0; }   # GNU and BSD date both take -r FILE
to_epoch() { # a date as OpenSSL prints it ("Mar  1 12:00:00 2027 GMT") or ISO 8601 UTC → seconds
  python3 -I -c 'import sys, datetime as d
s = sys.argv[1].strip()
for f in ("%b %d %H:%M:%S %Y %Z", "%Y-%m-%dT%H:%M:%SZ"):
    try:
        print(int(d.datetime.strptime(s, f).replace(tzinfo=d.timezone.utc).timestamp())); break
    except ValueError: pass
else: sys.exit(1)' "$1"
}

sha256_ok() { # DIR NAME: NAME matches its line in DIR/SHA256SUMS
  (cd "$1" && grep " $2\$" SHA256SUMS | if command -v sha256sum >/dev/null; then sha256sum -c --status; else shasum -a 256 -c -s; fi)
}
edit_file() { # FILE SED-SCRIPT: sed -i that works with GNU and BSD sed (and keeps the file's owner and mode)
  local f="$1"
  sed "$2" "$f" >"$f.edit" && cat "$f.edit" >"$f" && rm -f "$f.edit"
}
openssl3() { # OpenSSL 3 (macOS's own LibreSSL can't check Ed25519 signatures)
  local o
  for o in "$(brew --prefix openssl@3 2>/dev/null)/bin/openssl" /opt/homebrew/opt/openssl@3/bin/openssl /usr/local/opt/openssl@3/bin/openssl openssl; do
    if [ -x "$o" ] || command -v "$o" >/dev/null 2>&1; then "$o" version 2>/dev/null | grep -q '^OpenSSL [3-9]' && { "$o" "$@"; return; }; fi
  done
  die "$(t 'Falta OpenSSL 3 (brew install openssl@3)' 'OpenSSL 3 is missing (brew install openssl@3)')"
}
with_timeout() { # SECONDS COMMAND…
  local s="$1"; shift
  if command -v timeout >/dev/null; then timeout "$s" "$@"; else perl -e 'alarm shift; exec @ARGV' "$s" "$@"; fi
}

take_lock() { # NAME: fails when another berlina holds it (flock on Linux; a folder with the holder's pid on macOS)
  if command -v flock >/dev/null; then
    exec 9>"/run/berlina-$1.lock"; flock -n 9
  else
    local d="$CONTROL/$1.lock"
    if ! mkdir "$d" 2>/dev/null; then
      kill -0 "$(cat "$d/pid" 2>/dev/null)" 2>/dev/null && return 1
      rm -rf "$d"; mkdir "$d" || return 1   # the last holder died without letting go
    fi
    echo $$ >"$d/pid"
    # shellcheck disable=SC2064
    trap "rm -rf '$d'" EXIT
  fi
}

drive_connected() { # PATH: the drive is there (Linux: its .berlina-drive marker; macOS: its volume is mounted)
  if is_mac; then
    case "$1" in
      /Volumes/*) local v; v=$(printf '%s' "$1" | cut -d/ -f1-3); mount | grep -qF " on $v (" && [ -r "$1" ] ;;
      *) [ -d "$1" ] ;;
    esac
  else
    [ -f "$1/.berlina-drive" ]
  fi
}
drive_suggestions() {
  if is_mac; then find /Volumes -mindepth 1 -maxdepth 1 ! -type l 2>/dev/null | tr '\n' ' '
  else findmnt -rn -o TARGET | grep -E '^(/mnt|/media|/srv)/' | tr '\n' ' ' || true; fi
}

# ---------------------------------------------------------------- macOS: Homebrew and Colima

colima_running() { colima status -p "$COLIMA_PROFILE" >/dev/null 2>&1; }

mac_packages() { # Homebrew's colima, docker, docker-compose and openssl@3 (bash is already there: we run in it)
  command -v brew >/dev/null || die "$(t 'Falta Homebrew: instálalo desde https://brew.sh y vuelve a ejecutar install.sh' 'Homebrew is missing: install it from https://brew.sh and run install.sh again')"
  local need=() p
  for p in colima docker docker-compose openssl@3; do brew list --formula "$p" >/dev/null 2>&1 || need+=("$p"); done
  if [ ${#need[@]} -gt 0 ]; then
    step "$(t 'Instalando con Homebrew' 'Installing with Homebrew'): ${need[*]}"
    HOMEBREW_NO_AUTO_UPDATE=1 HOMEBREW_NO_INSTALL_CLEANUP=1 brew install --quiet "${need[@]}" 2>&1 | tail -3 | sed 's/^/  /'
    for p in "${need[@]}"; do brew list --formula "$p" >/dev/null 2>&1 || die "$(t "No se pudo instalar $p" "Could not install $p")"; done
  fi
}

# The folders Colima shares with its VM: the home folder (code, settings, secrets, backups) and each drive outside it.
colima_mounts_wanted() {
  local entry id name path rw
  printf '%s:w\n' "$HOME"
  IFS=';' read -ra entries <<<"${DRIVES:-}"
  for entry in "${entries[@]}"; do
    [ -n "$entry" ] || continue
    IFS='|' read -r id name path rw <<<"$entry"
    case "$path" in "$HOME"/*) continue ;; esac
    if [ "$rw" = ro ]; then printf '%s\n' "$path"; else printf '%s:w\n' "$path"; fi
  done
}

colima_vm_size() { # CPU and memory (GB) for the VM: half the Mac, between 2 and 8 GB (BERLINA_VM_CPUS / _MEMORY override)
  local mem=$(($(mem_mb) / 2048)) cpu=$(($(cpu_count) / 2))
  [ $mem -lt 2 ] && mem=2; [ $mem -gt 8 ] && mem=8; [ $cpu -lt 2 ] && cpu=2
  printf '%s %s\n' "${BERLINA_VM_CPUS:-$cpu}" "${BERLINA_VM_MEMORY:-$mem}"
}

colima_up() { # [early]: Berlina's VM running, with the shares it needs; restarted only when they changed
  # early: before the wizard knows the drives; then a running VM is left as it is, a stopped one gets its last shares.
  local file="$CONTROL/colima-mounts.txt" wanted have="" args=() m
  [ -f "$file" ] && have=$(cat "$file")
  if [ "${1:-}" = early ]; then
    if colima_running; then ok "Colima ($COLIMA_PROFILE)"; return; fi
    wanted=${have:-$HOME:w}
  else
    wanted=$(colima_mounts_wanted)
  fi
  if colima_running && [ "$wanted" = "$have" ]; then ok "Colima ($COLIMA_PROFILE)"; return; fi
  local m2
  for m2 in $(printf '%s\n' "$wanted" | sed 's/:w$//'); do
    [ -d "$m2" ] || die "$(t "$m2 no está: conecta el disco y vuelve a ejecutar berlina install" "$m2 is not there: connect the drive and run berlina install again")"
  done
  while IFS= read -r m; do args+=(--mount "$m"); done <<<"$wanted"
  if colima_running; then
    step "$(t 'Colima: cambian las carpetas compartidas, reinicio' 'Colima: the shared folders changed, restarting')"
    colima stop -p "$COLIMA_PROFILE" >/dev/null 2>&1 || true
  fi
  if [ -d "$HOME/.colima/$COLIMA_PROFILE" ] || [ -d "$HOME/.config/colima/$COLIMA_PROFILE" ]; then
    step "$(t 'Arrancando Colima' 'Starting Colima') ($COLIMA_PROFILE)"
    colima start -p "$COLIMA_PROFILE" --activate=false "${args[@]}" 2>&1 | tail -3 | sed 's/^/  /'
  else
    local cpu mem; read -r cpu mem < <(colima_vm_size)
    step "$(t "Creando la máquina virtual de Docker (Colima: $cpu CPU, $mem GB)" "Creating Docker's virtual machine (Colima: $cpu CPUs, $mem GB)")"
    colima start -p "$COLIMA_PROFILE" --activate=false --vm-type vz --mount-type virtiofs \
      --cpus "$cpu" --memory "$mem" --disk "${BERLINA_VM_DISK:-60}" "${args[@]}" 2>&1 | tail -3 | sed 's/^/  /'
  fi
  colima_running || die "$(t 'Colima no arrancó: colima start -p' 'Colima did not start: colima start -p') $COLIMA_PROFILE"
  mkdir -p "$CONTROL"; printf '%s\n' "$wanted" >"$file"
  ok "Colima ($COLIMA_PROFILE): Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null)"
}

colima_login_job() { # starts Berlina's Colima when the Mac's user logs in, once the drives are mounted
  local label=berlina.colima dest="$HOME/Library/LaunchAgents/berlina.colima.plist" new
  mkdir -p "$HOME/Library/LaunchAgents" "$CONTROL/logs"
  new=$(sed -e "s|__CODE__|$CODE|g" -e "s|__CONTROL__|$CONTROL|g" -e "s|__PROFILE__|$COLIMA_PROFILE|g" \
    -e "s|__PATH__|$(dirname "$(command -v colima)"):/usr/bin:/bin:/usr/sbin:/sbin|g" "$CODE/local/macos/berlina.colima.plist")
  if [ -f "$dest" ] && [ "$new" = "$(cat "$dest")" ]; then ok "$(t 'Colima arranca al iniciar sesión' 'Colima starts at login')"; return; fi
  printf '%s\n' "$new" >"$dest"
  plutil -lint "$dest" >/dev/null
  launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
  # Loaded now, it would start Colima again: it is already up, so the job just finds it running.
  launchctl bootstrap "gui/$(id -u)" "$dest"
  ok "$(t 'Colima arranca al iniciar sesión' 'Colima starts at login') (~/Library/LaunchAgents/$label.plist)"
}

docker_socket_gid() { # the group that owns Docker's socket where the containers see it
  if is_mac; then colima ssh -p "$COLIMA_PROFILE" -- stat -c %g /var/run/docker.sock 2>/dev/null | tr -d '\r'
  else stat -c %g /var/run/docker.sock; fi
}

mac_server_checks() { # what a Mac needs to be a server: no sleep, back up after a power cut, a session to log into
  local sleep autologin
  sleep=$(pmset -g 2>/dev/null | awk '$1 == "sleep" {print $2}')
  if [ "${sleep:-1}" = 0 ]; then ok "$(t 'El Mac no se duerme' "The Mac doesn't sleep")"
  else warn "$(t 'El Mac se duerme y Berlina deja de responder: Ajustes > Energía > Evitar el reposo automático (o sudo pmset -a sleep 0)' 'The Mac sleeps and Berlina stops answering: Settings > Energy > Prevent automatic sleeping (or sudo pmset -a sleep 0)')"; fi
  if [ "$(pmset -g 2>/dev/null | awk '$1 == "autorestart" {print $2}')" = 1 ]; then ok "$(t 'Arranca solo tras un corte de luz' 'Starts by itself after a power cut')"
  else warn "$(t 'Tras un corte de luz no arranca solo: Ajustes > Energía > Arrancar automáticamente tras un corte (o sudo pmset -a autorestart 1)' "After a power cut it won't start by itself: Settings > Energy > Start up automatically after a power failure (or sudo pmset -a autorestart 1)")"; fi
  autologin=$(defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>/dev/null || true)
  if [ "$autologin" = "$(id -un)" ]; then ok "$(t 'Inicio de sesión automático' 'Automatic login'): $autologin"
  else warn "$(t "Berlina arranca cuando $(id -un) inicia sesión: activa el inicio de sesión automático (Ajustes > Usuarios y grupos; con FileVault no se puede, y tras reiniciar habrá que desbloquearlo)" "Berlina starts when $(id -un) logs in: turn on automatic login (Settings > Users & Groups; not possible with FileVault, which then needs unlocking after each restart)")"; fi
}
