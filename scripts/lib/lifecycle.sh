# Berlina's lifecycle commands, sourced by bin/berlina (which defines CODE, ETC, SETTINGS, CONTROL, RELEASE_ENV,
# the output helpers t/step/ok/warn/die and compose/app_image).
#   backup, restore, update (with rollback), doctor, support-bundle, uninstall, and the recovery kit.
#
# What a Berlina snapshot holds (snapshot_to): its Docker volumes (app data, Authelia's data and users file,
# Caddy's certificates), copied consistently while running (scripts/snapshot.mjs); /etc/berlina (settings,
# answers); the secrets; release.env; each module's volumes (BERLINA_BACKUP_VOLUMES) and dumps (its hooks/backup.sh,
# e.g. Charlie's database). Not the drives: their files go in snapshots of their own (backup.drives).
# Connected apps (apps.d/, docs/connected-apps.md) get a snapshot each, tagged app:<id> (backup_connected_apps).

VOLUMES=(app_data authelia_data authelia_users caddy_data)
RESTIC_IMAGE=restic/restic:0.18.1
RELEASES_API=https://api.github.com/repos/phycticio/berlina/releases/latest

load_config_env() {
  [ -f "$CODE/.config.env" ] || die "$(t 'Falta la configuración generada: ejecuta sudo berlina install' 'The generated settings are missing: run sudo berlina install')"
  # shellcheck source=/dev/null
  . "$CODE/.config.env"
}
version() { sed -n 's/^BERLINA_VERSION=//p' "$RELEASE_ENV" 2>/dev/null; }

# ---------------------------------------------------------------- snapshots

snapshot_to() { # DIR: the volumes, settings, secrets and version, while Berlina keeps running
  local dir="$1" v m mounts=()
  load_config_env
  rm -rf "$dir"; mkdir -p "$dir/volumes" "$dir/etc" "$dir/secrets"; chmod 700 "$dir"
  # shellcheck disable=SC2206
  for v in "${VOLUMES[@]}" ${BERLINA_BACKUP_VOLUMES:-}; do docker volume inspect "berlina_$v" >/dev/null 2>&1 && mounts+=(-v "berlina_$v:/src/$v"); done
  docker run --rm --user 0 --network none "${mounts[@]}" -v "$dir/volumes:/out" -v "$CODE/scripts:/work/scripts:ro" \
    --entrypoint node "$(app_image)" --disable-warning=ExperimentalWarning /work/scripts/snapshot.mjs | sed 's/^/  /'
  cp -a "$ETC/." "$dir/etc/"
  cp -a "$CONTROL/secrets/." "$dir/secrets/"
  cp -p "$RELEASE_ENV" "$dir/release.env" 2>/dev/null || true
  for m in ${BERLINA_MODULES:-}; do
    [ -f "$CODE/modules/$m/hooks/backup.sh" ] || continue
    mkdir -p "$dir/modules/$m"
    module_hook "$m" backup "$dir/modules/$m" | sed 's/^/  /'
  done
}

restore_volumes_from() { # DIR: puts a snapshot's volumes back (Berlina stops for it; the caller starts it again)
  local dir="$1" v
  [ -d "$dir/volumes" ] || die "$(t "No hay volúmenes en $dir" "No volumes in $dir")"
  compose create --no-recreate >/dev/null 2>&1 || true   # the volumes, made by Compose
  compose stop >/dev/null 2>&1 || true
  for v in "$dir"/volumes/*/; do
    v=$(basename "$v")
    docker run --rm --user 0 --network none -v "berlina_$v:/dst" -v "$dir/volumes/$v:/src:ro" --entrypoint sh "$(app_image)" \
      -c 'find /dst -mindepth 1 -delete && cp -a /src/. /dst/'
    ok "$(t 'Volumen' 'Volume') $v"
  done
  # Modules' dumps (Charlie's database) go back once their services run again: bin/berlina's modules_after_start.
  rm -rf "$CONTROL/module-restore"
  if [ -d "$dir/modules" ]; then cp -a "$dir/modules" "$CONTROL/module-restore"; fi
}

# ---------------------------------------------------------------- restic

restic_run() { # [docker run options…] -- restic arguments…
  # Repository, password and S3 keys: the settings', or R_REPO / R_PW / R_ENV (a restore on a new server).
  local repo="${R_REPO:-${BACKUP_REPO:-}}" pw="${R_PW:-$CONTROL/secrets/backup/restic.password}" envf="${R_ENV:-$CONTROL/secrets/backup/s3.env}"
  local opts=()
  while [ $# -gt 0 ] && [ "$1" != -- ]; do opts+=("$1"); shift; done
  shift
  [ -n "$repo" ] || die "$(t 'No hay repositorio de copias (backup.repository)' 'No backup repository (backup.repository)')"
  [ -s "$pw" ] || die "$(t "Falta la contraseña de las copias: $pw" "The backup password is missing: $pw")"
  if [[ $repo == /* ]]; then mkdir -p "$repo"; opts+=(-v "$repo:$repo"); fi
  if [[ $repo == s3:* ]]; then [ -s "$envf" ] && opts+=(--env-file "$envf") || die "$(t "Faltan las claves S3: $envf" "The S3 keys are missing: $envf")"; fi
  mkdir -p "$CONTROL/restic-cache"
  docker run --rm -i --hostname "$(hostname -s)" -e RESTIC_REPOSITORY="$repo" -e RESTIC_PASSWORD_FILE=/run/restic.password \
    -v "$pw:/run/restic.password:ro" -v "$CONTROL/restic-cache:/root/.cache/restic" "${opts[@]}" "$RESTIC_IMAGE" "$@"
}

restic_ready() { # the repository exists, or is made now
  restic_run -- cat config >/dev/null 2>&1 && return
  restic_run -- init 2>&1 | sed 's/^/  /' | grep -v '^  $' || true
  restic_run -- cat config >/dev/null 2>&1 || die "$(t 'No se pudo crear el repositorio de copias' 'Could not create the backup repository')"
}

cmd_backup() {
  need_root backup
  load_config_env
  [ -n "${BACKUP_REPO:-}" ] || die "$(t 'Las copias no están configuradas (backup en /etc/berlina/berlina.yaml)' 'Backups are not set up (backup in /etc/berlina/berlina.yaml)')"
  take_lock backup || die "$(t 'Ya hay una copia en marcha' 'A backup is already running')"
  local host started=$SECONDS staging="$CONTROL/backup-staging" entry id path
  host=$(hostname -s)
  step "$(t 'Copia de Berlina' "Berlina's backup") → $BACKUP_REPO"
  snapshot_to "$staging"
  docker image inspect "$RESTIC_IMAGE" >/dev/null 2>&1 || docker pull -q "$RESTIC_IMAGE" >/dev/null
  restic_ready
  restic_run -v "$staging:/berlina:ro" -- backup /berlina --host "$host" --tag berlina --quiet
  ok "$(t 'Ajustes, secretos y datos de Berlina' "Berlina's settings, secrets and data")"
  local apps_failed=0
  backup_connected_apps "$host" || apps_failed=$?
  IFS=':' read -ra entries <<<"${BACKUP_DRIVES:-}"
  for entry in "${entries[@]}"; do
    [ -n "$entry" ] || continue
    id=${entry%%=*}; path=${entry#*=}
    if drive_connected "$path"; then
      restic_run -v "$path:/drives/$id:ro" -- backup "/drives/$id" --host "$host" --tag "drive:$id" --exclude '.berlina-trash' --exclude '.berlina-uploads' --quiet
      ok "$(t 'Disco' 'Drive') $id"
    else
      warn "$(t "Disco $id no conectado: no se copia hoy" "Drive $id is not connected: not copied today")"
    fi
  done
  local keep; read -ra keep <<<"${BACKUP_KEEP:-7 4 12}"
  restic_run -- forget --host "$host" --keep-daily "${keep[0]}" --keep-weekly "${keep[1]}" --keep-monthly "${keep[2]}" --prune --quiet >/dev/null
  rm -rf "$staging"
  printf '{"last_ok":"%s","repository":"%s","seconds":%d}\n' "$(date -u +%FT%TZ)" "$BACKUP_REPO" $((SECONDS - started)) >"$CONTROL/status/backup.json"
  recovery_kit
  if [ "$apps_failed" = 0 ]; then kuma_push; else kuma_push down "$apps_failed connected app(s) not fully copied"; fi
  ok "$(t 'Hecho en' 'Done in') $((SECONDS - started)) s"
}

# ---------------------------------------------------------------- connected apps

backup_connected_apps() { # HOST: a restic snapshot per connected app (tag app:<id>); returns how many weren't fully copied
  # What to take comes from the apps' files (scripts/apps-backup-plan.mjs, in Berlina's image); dumps run inside the
  # app's container (`docker exec`), volumes and folders are mounted read-only into restic's container. Nothing of
  # the app is stopped or changed. How each went: $CONTROL/status/apps-backup.tsv (berlina apps check reads it).
  local host="$1" plan err staging="$CONTROL/backup-staging-apps" status="$CONTROL/status/apps-backup.tsv"
  [ -d "$ETC/apps.d" ] || return 0
  local rc=0 err; err=$(mktemp)
  plan=$(docker run --rm --user 0 --network none -v "$CODE:/work:ro" -v "$ETC:$ETC:ro" --entrypoint node "$(app_image)" \
    /work/scripts/apps-backup-plan.mjs --settings "$SETTINGS" 2>"$err") || rc=$?
  # 1: some files have a mistake (the others are still copied); anything else: no plan at all, which is a failure.
  if [ "$rc" -gt 1 ]; then
    warn "$(t 'Apps conectadas: no se pudo leer qué copiar' "Connected apps: couldn't work out what to copy") ($(grep -m1 -E 'Error|\[apps\]' "$err" | cut -c1-160))"
    rm -f "$err"; return 1
  fi
  while IFS= read -r l; do [ -n "$l" ] && warn "$(t 'Apps conectadas' 'Connected apps'): ${l#\[apps\] }"; done <"$err"
  rm -f "$err"
  [ -n "$plan" ] || return "$rc"
  local ids id kind a b c d failed=0 now new
  ids=$(awk -F'\t' '$1 == "app" {print $2}' <<<"$plan")
  now=$(date -u +%FT%TZ)
  new=$(mktemp)
  for id in $ids; do
    local mounts=() problems=() parts=0
    rm -rf "$staging"; mkdir -p "$staging/dumps"; chmod 700 "$staging"
    while IFS=$'\t' read -r kind a b c d; do
      [ "$a" = "$id" ] || continue
      case $kind in
        volume)
          if docker volume inspect "$b" >/dev/null 2>&1; then mounts+=(-v "$b:/apps/$id/volumes/$b:ro"); parts=$((parts + 1))
          else problems+=("volume $b is missing"); fi ;;
        path)
          [[ $b == "~/"* ]] && b="$HOME/${b#\~/}"
          if [ ! -e "$b" ]; then problems+=("$b is missing")
          elif [ -d "$b" ] && [ -n "$(ls -A "$b" 2>/dev/null | head -1)" ] && [ -z "$(docker run --rm --network none -v "$b:/x:ro" --entrypoint sh "$(app_image)" -c 'ls -A /x | head -1' 2>/dev/null)" ]; then
            # On a Mac, Docker only sees the folders Colima shares: an unshared one would look empty.
            problems+=("$b is not visible to Docker")
          else mounts+=(-v "$b:/apps/$id/paths$b:ro"); parts=$((parts + 1)); fi ;;
        dump)
          if [ "$(docker inspect -f '{{.State.Running}}' "$b" 2>/dev/null)" != true ]; then problems+=("container $b is not running")
          elif docker exec -i "$b" sh -c "$(printf '%s' "$d" | base64 --decode)" >"$staging/dumps/$c" 2>"$staging/dumps/.err" </dev/null && [ -s "$staging/dumps/$c" ]; then parts=$((parts + 1))
          else problems+=("dump $c from $b failed: $(tail -1 "$staging/dumps/.err" | tr -d '\t' | cut -c1-120)"); rm -f "$staging/dumps/$c"; fi
          rm -f "$staging/dumps/.err" ;;
      esac
    done <<<"$plan"
    local state=ok last="$now" msg=""
    if [ "$parts" -gt 0 ] && restic_run -v "$staging/dumps:/apps/$id/dumps:ro" "${mounts[@]}" -- backup "/apps/$id" --host "$host" --tag "app:$id" --quiet; then
      [ ${#problems[@]} -eq 0 ] || state=partial
    else
      state=failed; [ "$parts" -gt 0 ] && problems+=("restic could not save it")
    fi
    if [ "$state" != ok ]; then
      failed=$((failed + 1))
      msg=$(IFS=';'; printf '%s' "${problems[*]}" | tr '\t\n' '  ' | cut -c1-300)
      last=$(awk -F'\t' -v id="$id" '$1 == id {print $2}' "$status" 2>/dev/null || true)   # the last good copy stays the last good one
      warn "$(t "App $id: copia incompleta" "App $id: copy incomplete") ($msg)"
    else ok "$(t 'App conectada' 'Connected app') $id"; fi
    printf '%s\t%s\t%s\t%s\n' "$id" "$last" "$state" "$msg" >>"$new"
  done
  rm -rf "$staging"
  mkdir -p "$(dirname "$status")"; mv "$new" "$status"; chmod 644 "$status"
  return $((failed + rc))   # a file with a mistake: that app wasn't copied either
}

cmd_apps_restore() { # ID DEST [--snapshot S]: an app's copy into an empty folder (the app itself is never touched)
  need_root apps
  local id="${1:-}" dest="${2:-}" snap=latest
  [ -n "$id" ] && [ -n "$dest" ] || die "sudo berlina apps restore ID $(t 'CARPETA' 'FOLDER') [--snapshot S]"
  shift 2
  while [ $# -gt 0 ]; do case "$1" in --snapshot) snap=$2; shift 2 ;; *) die "$1?" ;; esac; done
  [[ $id =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "$(t "$id no es un id de app" "$id is not an app id")"
  load_config_env
  mkdir -p "$dest"
  [ -z "$(ls -A "$dest")" ] || die "$(t "$dest no está vacío" "$dest is not empty")"
  local out rc=0
  out=$(restic_run -v "$dest:/restore" -- restore "$snap" --tag "app:$id" --target /restore --include "/apps/$id" --quiet 2>&1) || rc=$?
  if [ "$rc" != 0 ]; then
    # A folder that doesn't keep owners (on a Mac, Colima's shares refuse chown): every file is there, only its
    # owner isn't kept. Any other error stops here.
    if ! grep -q 'ignoring error' <<<"$out" || grep 'ignoring error' <<<"$out" | grep -qv 'lchown'; then
      printf '%s\n' "$out" | tail -5; die "$(t 'No se pudo recuperar la copia' "Couldn't restore the copy")"
    fi
    warn "$(t 'Los archivos no conservan su propietario (esta carpeta no lo permite)' "The files don't keep their owner (this folder doesn't allow it)")"
  fi
  [ -d "$dest/apps/$id" ] || die "$(t "No hay ninguna copia de $id" "There is no copy of $id")"
  mv "$dest/apps/$id"/* "$dest"/ 2>/dev/null || true
  rm -rf "$dest/apps"
  ok "$(t 'Recuperado en' 'Restored into') $dest: dumps/ ($(t 'volcados' 'dumps')), volumes/, paths/ ($(t 'carpetas, con su ruta' 'folders, under their path'))"
  echo "  $(t 'Para volver a ponerlo en marcha, sigue docs/connected-apps.md (Berlina no toca la app).' "To put it back, follow docs/connected-apps.md (Berlina doesn't touch the app).")"
}

cmd_apps_backups() { # ID: the app's copies
  need_root apps
  local id="${1:-}"
  [[ $id =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "sudo berlina apps backups ID"
  load_config_env
  restic_run -- snapshots --tag "app:$id" --compact
}

kuma_push() { # [down MESSAGE]: tells Uptime Kuma's "backups" monitor how tonight's backup went (it alerts when one is missing or down)
  local token="$CONTROL/secrets/kuma/backup-push.token" host opts=() status=${1:-up} msg=${2:-OK}
  [ -n "${KUMA_URL:-}" ] && [ -s "$token" ] || return 0
  host=${KUMA_URL#https://}
  [ "${BERLINA_PROXY_TLS:-}" = internal ] && opts+=(--cacert "$CONTROL/secrets/caddy/root.crt")
  # Through Caddy on this machine: the push address needs no login, and DNS may not know the name here.
  if curl -fsS -m 20 "${opts[@]}" --resolve "$host:443:127.0.0.1" -o /dev/null -G --data-urlencode "status=$status" --data-urlencode "msg=$msg" "$KUMA_URL/api/push/$(cat "$token")"; then
    ok "$(t 'Avisado a Uptime Kuma' 'Uptime Kuma told')"
  else warn "$(t 'No pude avisar a Uptime Kuma de la copia' "Couldn't tell Uptime Kuma about the backup")"; fi
}

cmd_restore() { # on this server: puts Berlina's data back from a backup (settings too with --with-settings)
  need_root restore
  local snap=latest with_settings=0 yes=0
  while [ $# -gt 0 ]; do
    case "$1" in --snapshot) snap=$2; shift 2 ;; --with-settings) with_settings=1; shift ;; --yes) yes=1; shift ;; *) die "$1?" ;; esac
  done
  load_config_env
  restic_run -- snapshots --tag berlina --compact
  if [ $yes = 0 ]; then
    local a; printf '%s' "$(t "Se sustituyen los datos de Berlina por la copia $snap. Escribe 'restaurar': " "Berlina's data will be replaced by backup $snap. Type 'restore': ")" >"$TTY"
    read -r a <"$TTY"; [[ $a == restaurar || $a == restore ]] || die "$(t 'Cancelado' 'Cancelled')"
  fi
  local staging="$CONTROL/restore-staging"
  rm -rf "$staging"; mkdir -p "$staging"; chmod 700 "$staging"
  restic_run -v "$staging:/restore" -- restore "$snap" --tag berlina --target /restore --quiet
  [ $with_settings = 1 ] && { cp -a "$staging/berlina/etc/." "$ETC/"; cp -a "$staging/berlina/secrets/." "$CONTROL/secrets/"; ok "$(t 'Ajustes y secretos' 'Settings and secrets')"; }
  restore_volumes_from "$staging/berlina"
  rm -rf "$staging"
  "$CODE/bin/berlina" install
}

restore_for_install() { # install --restore REPO: a new server takes a backup's settings, secrets and data
  [ ! -f "$SETTINGS" ] || die "$(t 'Este servidor ya tiene Berlina: para volver a una copia usa sudo berlina restore' 'This server already has Berlina: to go back to a backup use sudo berlina restore')"
  step "$(t 'Recuperando desde la copia' 'Restoring from the backup') $R_REPO"
  docker image inspect "$RESTIC_IMAGE" >/dev/null 2>&1 || docker pull -q "$RESTIC_IMAGE" >/dev/null
  local staging="$CONTROL/restore-staging"
  rm -rf "$staging"; mkdir -p "$staging" "$ETC" "$CONTROL/secrets"; chmod 700 "$staging" "$ETC"
  restic_run -v "$staging:/restore" -- snapshots --tag berlina --latest 1 --compact | sed 's/^/  /'
  restic_run -v "$staging:/restore" -- restore latest --tag berlina --target /restore --quiet
  [ -f "$staging/berlina/etc/berlina.yaml" ] || die "$(t 'La copia no tiene los ajustes de Berlina' "The backup has no Berlina settings")"
  cp -a "$staging/berlina/etc/." "$ETC/"
  cp -a "$staging/berlina/secrets/." "$CONTROL/secrets/"
  mkdir -p "$CONTROL/secrets/backup"; [ -s "$CONTROL/secrets/backup/restic.password" ] || install -m 600 "$R_PW" "$CONTROL/secrets/backup/restic.password"
  # This machine's folders, system and Docker group, not the old one's (a Linux backup can come back on a Mac).
  local platform; platform=$(is_mac && echo macos-colima || echo linux)
  edit_file "$SETTINGS" "/^  colima_profile: /d; s|^  project_dir: .*|  project_dir: $CODE|; s|^  control_dir: .*|  control_dir: $CONTROL|; s|^  docker_gid: .*|  docker_gid: $(docker_socket_gid)|; s|^  platform: .*|  platform: $platform|; s|^  dir: .*/previews\$|  dir: $CONTROL/previews|"
  if is_mac; then edit_file "$SETTINGS" "s|^  platform: macos-colima\$|&\\
  colima_profile: $COLIMA_PROFILE|"; fi
  local from; from=$(sed -n 's/^BERLINA_VERSION=//p' "$staging/berlina/release.env" 2>/dev/null)
  [ -z "$from" ] || [ "$from" = "$(version)" ] || warn "$(t "La copia es de la versión $from; esta es la $(version)" "The backup is from version $from; this is $(version)")"
  ok "$(t 'Ajustes y secretos de la copia' "The backup's settings and secrets")"
  RESTORED_DIR="$staging/berlina"
}

recovery_kit() {
  load_config_env
  [ -n "${BACKUP_REPO:-}" ] && [ -s "$CONTROL/secrets/backup/restic.password" ] || return 0
  local f="$CONTROL/RECOVERY-KIT.txt" admin
  admin=$(sed -n 's/^ADMIN_USER=//p' "$ETC/answers.env" 2>/dev/null)
  {
    echo "Berlina — $(t 'kit de recuperación' 'recovery kit') — $(hostname -s) — $(date -u +%Y-%m-%d)"
    echo
    t 'Guarda una copia LEJOS de este servidor (gestor de contraseñas, o impresa en un sitio seguro).' 'Keep a copy AWAY from this server (a password manager, or printed in a safe place).'; echo
    t 'Sin la contraseña de abajo nadie puede leer las copias, tampoco nosotros.' 'Without the password below nobody can read the backups, not even us.'; echo
    echo
    echo "$(t 'Copias' 'Backups'): $BACKUP_REPO"
    echo "$(t 'Contraseña de las copias' 'Backup password'): $(cat "$CONTROL/secrets/backup/restic.password")"
    [[ $BACKUP_REPO == s3:* ]] && echo "$(t 'Claves S3' 'S3 keys'): $CONTROL/secrets/backup/s3.env ($(t 'guárdalas también' 'keep them too'))"
    echo "$(t 'Administrador' 'Admin'): ${admin:-?}"
    echo
    t 'Para rehacer Berlina en un servidor nuevo (Ubuntu 24.04, o un Mac con macOS 14 o más nuevo; apunta el DNS a él):' 'To rebuild Berlina on a new server (Ubuntu 24.04, or a Mac with macOS 14 or newer; point DNS at it):'; echo
    local pwf=/root/restic.password s3f=/root/s3.env as="sudo "
    is_mac && { pwf='~/restic.password'; s3f='~/s3.env'; as=""; }
    echo "  1. printf '%s' '<$(t 'contraseña' 'password')>' > $pwf && chmod 600 $pwf"
    echo "  2. curl -fsSL https://berlina.mody.cloud/install.sh | ${as}sh -s -- --restore $BACKUP_REPO --restore-password-file $pwf"
    echo "     ($(t 'si esa dirección no responde, la misma orden con' 'if that address does not answer, the same command with') https://github.com/phycticio/berlina/releases/latest/download/install.sh)"
    [[ $BACKUP_REPO == s3:* ]] && echo "     $(t 'y además' 'plus') --restore-env-file $s3f"
    t '  Los discos (backup.drives) se recuperan aparte: sudo berlina restore-drive ID RUTA' '  Drives (backup.drives) are restored separately: sudo berlina restore-drive ID PATH'; echo
  } >"$f"
  chmod 600 "$f"
}

cmd_restore_drive() { # ID PATH: a drive's files from its latest snapshot into PATH (an empty folder or a new disk)
  need_root restore-drive
  local id="${1:-}" dest="${2:-}"
  [ -n "$id" ] && [ -n "$dest" ] || die "sudo berlina restore-drive ID $(t 'RUTA' 'PATH')"
  load_config_env
  mkdir -p "$dest"
  [ -z "$(ls -A "$dest")" ] || die "$(t "$dest no está vacío" "$dest is not empty")"
  restic_run -v "$dest:/restore" -- restore latest --tag "drive:$id" --target /restore --include "/drives/$id" --quiet
  # restic puts the files under /restore/drives/<id>; move them up to the folder asked for.
  mv "$dest/drives/$id"/* "$dest"/ 2>/dev/null || true; mv "$dest/drives/$id"/.[!.]* "$dest"/ 2>/dev/null || true
  rm -rf "$dest/drives"
  ok "$(t 'Recuperado en' 'Restored into') $dest"
}

# ---------------------------------------------------------------- update

verify_release_files() { # DIR: SHA256SUMS signed with the key this release trusts, install.sh in it
  local dir="$1" key
  key=$(sed -n 's/^BERLINA_RELEASE_PUBKEY=//p' "$RELEASE_ENV" | base64 -d 2>/dev/null)
  [[ $key == *BEGIN* ]] || die "$(t 'Esta versión no lleva clave de firma: actualiza con install.sh' "This release has no signing key: update with install.sh")"
  printf '%s\n' "$key" >"$dir/release.pub"
  openssl3 pkeyutl -verify -pubin -inkey "$dir/release.pub" -rawin -in "$dir/SHA256SUMS" -sigfile "$dir/SHA256SUMS.sig" >/dev/null 2>&1 \
    || die "$(t 'La firma de la nueva versión no es de Berlina: no se cambia nada' "The new release's signature isn't Berlina's: nothing changed")"
  sha256_ok "$dir" install.sh || die "$(t 'install.sh no coincide con SHA256SUMS' "install.sh doesn't match SHA256SUMS")"
}

cmd_update() {
  need_root update
  local target="" pass=()
  while [ $# -gt 0 ]; do
    case "$1" in --version) target=$2; shift 2 ;; --image-tar) pass+=(--image-tar "$2"); shift 2 ;; *) die "$1?" ;; esac
  done
  local cur; cur=$(version)
  if [ -z "$target" ]; then
    [ -z "${BERLINA_RELEASE_URL:-}" ] || die "$(t 'Con BERLINA_RELEASE_URL indica --version' 'With BERLINA_RELEASE_URL, give --version')"
    target=$(curl -fsSL -m 20 "$RELEASES_API" | sed -n 's/.*"tag_name": *"v\{0,1\}\([^"]*\)".*/\1/p' | head -1)
    [ -n "$target" ] || die "$(t 'No pude saber cuál es la última versión' "Couldn't find the latest version")"
  fi
  if [ "$target" = "$cur" ]; then ok "$(t "Ya tienes la última versión ($cur)" "Already on the latest version ($cur)")"; return; fi
  step "$(t "Actualizando $cur → $target" "Updating $cur → $target")"
  local base="${BERLINA_RELEASE_URL:-https://github.com/phycticio/berlina/releases/download/v$target}" work f
  work=$(mktemp -d); trap 'rm -rf "$work"' RETURN
  for f in SHA256SUMS SHA256SUMS.sig install.sh; do curl -fsSL --proto '=https,file' -o "$work/$f" "$base/$f" || die "$(t "No pude descargar $f" "Couldn't download $f")"; done
  verify_release_files "$work"
  ok "$(t 'Firma comprobada' 'Signature checked')"
  # A copy of everything as it is now, to come back to if the new version doesn't start.
  snapshot_to "$CONTROL/pre-update"
  ok "$(t 'Copia previa en' 'Copy from before in') $CONTROL/pre-update"
  if BERLINA_VERSION="$target" BERLINA_RELEASE_URL="$base" sh "$work/install.sh" "${pass[@]}"; then
    ok "$(t "Actualizado a $target" "Updated to $target")"
    return
  fi
  step "$(t "La versión $target no arrancó bien: vuelvo a la $cur" "Version $target didn't start well: going back to $cur")"
  [ -d "$CODE.prev" ] || die "$(t "No está $CODE.prev: recupera a mano desde $CONTROL/pre-update" "$CODE.prev is missing: restore by hand from $CONTROL/pre-update")"
  rm -rf "$CODE.failed"; mv "$CODE" "$CODE.failed"; mv "$CODE.prev" "$CODE"
  ln -sf "$CODE/bin/berlina" "$CMD_LINK"
  restore_volumes_from "$CONTROL/pre-update"
  "$CODE/bin/berlina" install || die "$(t 'Tampoco arranca la versión anterior: mira el log' "The previous version doesn't start either: see the log")"
  die "$(t "Actualización fallida; Berlina sigue en la $cur. La versión que falló está en $CODE.failed" "Update failed; Berlina is back on $cur. The failed version is in $CODE.failed")"
}

# ---------------------------------------------------------------- doctor, support bundle, uninstall

cmd_doctor() {
  need_root doctor
  local bad=0
  DOCTOR=1 preflight || bad=$((bad + 1))
  load_config_env
  step "$(t 'Servicios' 'Services')"
  local c s
  for c in ${BERLINA_CONTAINERS:-berlina_app berlina_authelia berlina_caddy berlina_socket_proxy}; do
    s=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$c" 2>/dev/null || echo missing)
    case "$s" in healthy | running) ok "$c ($s)" ;; *) echo "  ✗ $c ($s)"; bad=$((bad + 1)) ;; esac
  done
  if compose exec -T authelia authelia validate-config --config /config/configuration.yml </dev/null >/dev/null 2>&1; then ok "$(t 'Configuración de Authelia válida' "Authelia's configuration is valid")"
  else echo "  ✗ $(t 'La configuración de Authelia no valida' "Authelia's configuration doesn't validate")"; bad=$((bad + 1)); fi
  step "$(t 'Certificados' 'Certificates')"
  local h end days
  for h in ${BERLINA_URL#https://} ${BERLINA_SIGN_IN_URLS//https:\/\//} ${BERLINA_MODULE_HOSTS:-}; do
    end=$(echo | with_timeout 10 openssl s_client -connect 127.0.0.1:443 -servername "$h" 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
    if [ -z "$end" ]; then echo "  ✗ $h: $(t 'sin certificado' 'no certificate')"; bad=$((bad + 1)); continue; fi
    local secs=$(( $(to_epoch "$end") - $(date +%s) ))
    days=$((secs / 86400))
    if [ $secs -le 0 ]; then echo "  ✗ $h: $(t 'certificado caducado' 'certificate expired')"; bad=$((bad + 1))
    elif [ "${BERLINA_PROXY_TLS:-}" = internal ]; then ok "$h: $(t "autoridad de Berlina, Caddy lo renueva solo (quedan $((secs / 3600)) h)" "Berlina's authority, Caddy renews it by itself ($((secs / 3600)) h left)")"
    elif [ $days -lt 14 ]; then warn "$h: $(t "caduca en $days días (Let's Encrypt debería haberlo renovado ya)" "expires in $days days (Let's Encrypt should have renewed it by now)")"
    else ok "$h: $(t "$days días" "$days days")"; fi
  done
  step "$(t 'Discos' 'Drives')"
  local missing; missing=$(python3 -I -c 'import json,sys; print("\n".join(json.load(open(sys.argv[1])).get("missing_volumes", [])))' "$CONTROL/status/host.json" 2>/dev/null || true)
  for h in $missing; do echo "  ✗ $h $(t 'no está montado' 'is not mounted')"; bad=$((bad + 1)); done
  local entry path
  IFS=':' read -ra paths <<<"${BERLINA_DRIVE_PATHS:-}"
  for path in "${paths[@]}"; do
    [ -n "$path" ] || continue
    if drive_connected "$path"; then ok "$path"
    elif is_mac; then warn "$path: $(t 'no está montado' 'is not mounted')"
    else warn "$path: $(t 'sin .berlina-drive (Berlina lo ve como no conectado)' 'no .berlina-drive (Berlina sees it as not connected)')"; fi
  done
  local age; age=$(( $(date +%s) - $(file_mtime "$CONTROL/status/host.json") ))
  if [ $age -lt 900 ]; then ok "$(t 'Estado del servidor al día' 'Server status up to date')"; else echo "  ✗ $(t "Estado del servidor sin actualizar desde hace $((age / 60)) min" "Server status not updated for $((age / 60)) min")"; bad=$((bad + 1)); fi
  step "$(t 'Copias' 'Backups')"
  if [ -z "${BACKUP_REPO:-}" ]; then warn "$(t 'Sin copias configuradas' 'No backups set up')"
  else
    local last; last=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("last_ok",""))' "$CONTROL/status/backup.json" 2>/dev/null || true)
    if [ -z "$last" ] || [ "$last" = null ]; then echo "  ✗ $(t 'Todavía no hay ninguna copia' 'No backup yet')"; bad=$((bad + 1))
    else
      age=$(( ($(date +%s) - $(to_epoch "$last")) / 3600 ))
      if [ $age -le 30 ]; then ok "$(t "Última copia hace $age h" "Last backup $age h ago")"; else echo "  ✗ $(t "Última copia hace $age h" "Last backup $age h ago")"; bad=$((bad + 1)); fi
    fi
    if [[ $BACKUP_REPO == /* ]] && same_disk "$BACKUP_REPO" "$CONTROL"; then
      warn "$(t 'Las copias están en el mismo disco que Berlina: si el disco falla, se pierden las dos' "Backups are on the same disk as Berlina: if that disk fails, both are lost")"
    fi
    { if is_mac; then launchctl print "gui/$(id -u)/berlina.backup" >/dev/null 2>&1; else systemctl is-enabled --quiet berlina-backup.timer 2>/dev/null; fi; } && ok "$(t 'Copia diaria programada' 'Daily backup scheduled') (${BACKUP_TIME:-})" || { echo "  ✗ $(t 'La copia diaria no está programada' 'The daily backup is not scheduled')"; bad=$((bad + 1)); }
  fi
  echo
  [ $bad = 0 ] && ok "$(t 'Todo bien' 'All good')" || die "$(t "$bad problema(s)" "$bad problem(s)")"
}

cmd_support_bundle() {
  need_root support-bundle
  local dir out c
  dir=$(mktemp -d); out="$CONTROL/support-$(hostname -s)-$(date +%Y%m%d-%H%M%S).tar.gz"
  # Logs and settings, never secrets. Values after password=, secret=, token=, key= are hidden too.
  redact() { perl -pe 's/((password|passwd|secret|token|apikey|api_key|key)["\x27]?[=:] *["\x27]?)[^"\x27 ,;&]+/$1<hidden>/gi'; }
  { echo "version: $(version)"; uname -a; os_name; echo; docker version --format 'docker {{.Server.Version}} api {{.Server.APIVersion}}'; } >"$dir/versions.txt" 2>&1
  compose ps -a >"$dir/compose-ps.txt" 2>&1
  load_config_env
  for c in ${BERLINA_CONTAINERS:-}; do docker logs --tail 300 "$c" 2>&1 | redact >"$dir/log-$c.txt"; done
  redact <"$SETTINGS" >"$dir/berlina.yaml"
  cp "$CONTROL/status/host.json" "$dir/" 2>/dev/null || true
  ls -t "$CONTROL"/logs/install-*.log 2>/dev/null | head -3 | while read -r f; do redact <"$f" >"$dir/$(basename "$f")"; done
  cmd_doctor >"$dir/doctor.txt" 2>&1 || true
  if is_mac; then   # the launchd jobs' logs (a job that hasn't run yet has none)
    { for f in "$CONTROL"/logs/{host-status,backup,colima}.log; do [ -f "$f" ] && { echo "== $(basename "$f")"; tail -n 100 "$f"; }; done; true; } | redact >"$dir/jobs.txt"
  else journalctl -u 'berlina-*' --since -2d --no-pager 2>/dev/null | tail -300 | redact >"$dir/jobs.txt"; fi
  tar -czf "$out" -C "$dir" . && chmod 600 "$out"; rm -rf "$dir"
  ok "$out"
  t '  Contiene versiones, estado, logs recientes y los ajustes (con dominios y emails), nunca secretos. Revísalo antes de enviarlo.' '  It holds versions, status, recent logs and the settings (with domains and emails), never secrets. Look through it before sending it.'; echo
}

cmd_uninstall() {
  need_root uninstall
  local purge=0 purge_backups=0 yes=0
  while [ $# -gt 0 ]; do
    case "$1" in --purge) purge=1; shift ;; --purge-backups) purge_backups=1; shift ;; --yes) yes=1; shift ;; *) die "$1?" ;; esac
  done
  if [ $yes = 0 ]; then
    local a
    if [ $purge = 1 ]; then printf '%s' "$(t "Se borra Berlina con sus datos, ajustes y secretos (no los discos). Escribe el nombre del servidor ($(hostname -s)): " "Berlina is removed with its data, settings and secrets (not the drives). Type the server's name ($(hostname -s)): ")" >"$TTY"
    else printf '%s' "$(t "Se para y quita Berlina; los datos se quedan. Escribe el nombre del servidor ($(hostname -s)): " "Berlina is stopped and removed; its data stays. Type the server's name ($(hostname -s)): ")" >"$TTY"; fi
    read -r a <"$TTY"; [ "$a" = "$(hostname -s)" ] || die "$(t 'Cancelado' 'Cancelled')"
  fi
  step "$(t 'Desinstalando' 'Uninstalling')"
  if [ $purge = 1 ]; then compose down -v --remove-orphans >/dev/null 2>&1 || true; else compose down --remove-orphans >/dev/null 2>&1 || true; fi
  ok "$(t 'Contenedores' 'Containers')"
  local u
  if is_mac; then
    for u in "$HOME"/Library/LaunchAgents/berlina.*.plist; do
      [ -e "$u" ] || continue; launchctl bootout "gui/$(id -u)/$(basename "$u" .plist)" 2>/dev/null || true; rm -f "$u"
    done
    ok "$(t 'Tareas del servidor' 'Server jobs')"
    # The data (Docker volumes) lives in Colima's disk: stopped, it stays; deleted only with --purge.
    if [ $purge = 1 ]; then colima delete -f --data -p "$COLIMA_PROFILE" >/dev/null 2>&1 || true   # --data: Colima keeps Docker's disk otherwise; rm -f "$CONTROL/colima-mounts.txt"; ok "$(t 'Máquina virtual de Docker borrada' "Docker's virtual machine deleted") (Colima $COLIMA_PROFILE)"
    else colima stop -p "$COLIMA_PROFILE" >/dev/null 2>&1 || true; ok "$(t 'Máquina virtual de Docker parada (sus datos se quedan)' "Docker's virtual machine stopped (its data stays)") (Colima $COLIMA_PROFILE)"; fi
  else
    for u in /etc/systemd/system/berlina-*; do [ -e "$u" ] || continue; systemctl disable --now "$(basename "$u")" >/dev/null 2>&1 || true; rm -f "$u"; done
    systemctl daemon-reload; ok "$(t 'Tareas del servidor' 'Server jobs')"
  fi
  rm -f "$CMD_LINK"
  if [ $purge = 1 ]; then
    rm -rf "$ETC" "$CODE.prev" "$CODE.failed"
    find "$CONTROL" -mindepth 1 -maxdepth 1 ! -name backups -exec rm -rf {} +
    [ $purge_backups = 1 ] && rm -rf "$CONTROL/backups"
    [ -d "$CONTROL/backups" ] || rmdir "$CONTROL" 2>/dev/null || true
    ok "$(t 'Ajustes, secretos y datos borrados' 'Settings, secrets and data removed')$([ -d "$CONTROL/backups" ] && t " (las copias de $CONTROL/backups se quedan)" " (the backups in $CONTROL/backups stay)")"
    rm -rf "$CODE"
  else
    ok "$(t 'Se quedan: ajustes /etc/berlina, datos (volúmenes Docker) y /var/lib/berlina. Para volver: sudo /opt/berlina/bin/berlina install' 'Kept: settings /etc/berlina, data (Docker volumes) and /var/lib/berlina. To come back: sudo /opt/berlina/bin/berlina install')"
  fi
  t "  Los discos no se tocan (cada uno conserva .berlina-drive y .berlina-trash)." "  Drives aren't touched (each keeps .berlina-drive and .berlina-trash)."; echo
}
