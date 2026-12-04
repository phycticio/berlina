#!/bin/bash
# Repairs Navidrome's database and moves it off the macOS bind mount (2026-12-04).
# Run on the server:
#   bash <project_dir>/scripts/fix-navidrome-db.sh          repair, move, turn on backups (Navidrome is already down)
#   bash <project_dir>/scripts/fix-navidrome-db.sh --undo   database back in ./data, old compose.yml back
#
# Why: navidrome.db (SQLite, WAL mode) lived in ./data, a macOS folder that reaches the Colima VM through
# virtiofs. SQLite's shared memory and syncs aren't reliable there, and the file broke twice after
# Navidrome was recreated (2026-11-30 and 2026-12-03: "database disk image is malformed", restart loop).
# The database now lives in the Docker volume navidrome_db on the VM's own disk; artwork, cache, plugins
# and playlists stay in ./data. Navidrome writes a copy every night at 04:00 to ./backup (a plain file,
# which is safe on that mount) and keeps 7.
# The path and the backups are set in ./navidrome.toml (ND_CONFIGFILE): Navidrome 0.64 ignores ND_DBPATH
# in the environment (tried on 2026-12-04: it made a new, empty database in /data instead).
# The script can be run again: it picks up from whatever state it finds.
#
# What it does:
# 1. Stops Navidrome. Moves navidrome.db and its -wal/-shm to corrupt-<date>/ (kept, never deleted).
# 2. sqlite3 .recover into a new file; integrity_check must be ok and the song, user and playlist counts
#    must match what can still be read from the broken file.
# 3. compose.yml (backup .before-dbvolume, always rebuilt from it): volume navidrome_db at /db, ./backup at
#    /backup, ./navidrome.toml at /config. Copies the repaired file into the volume, owned by 502:20.
#    A navidrome.db that shows up in ./data later (Navidrome made a new one) is moved aside, never used.
# 4. Removes the crontab line that force-recreated Navidrome every 30 minutes (it has been failing since
#    docker-compose v1 went away, but would recreate it mid-write if it ever worked again).
#    Backup: crontab.before-dbvolume; the script is renamed restart.disabled.
# 5. Starts Navidrome, checks that it uses /db (not a new file in /data), stays up and answers, and
#    writes a first backup.
set -euo pipefail
. "$(dirname "$0")/lib/config.sh"
config_need APP_NAVIDROME
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
ND="$APP_NAVIDROME"
SVC=navidrome CTR=navidrome-navidrome-1 VOL=navidrome_db
IMAGE=deluan/navidrome:latest
DBPARAMS='cache=shared&_busy_timeout=15000&_journal_mode=WAL&_foreign_keys=on&synchronous=normal' # Navidrome's default
die() { echo "ERROR: $*" >&2; exit 1; }
cd "$ND"
compose() { docker compose "$@"; }

wait_up() { # Navidrome must be running, not restarting, and answer the Subsonic ping
  local i r
  for i in $(seq 1 30); do
    sleep 2
    r=$(curl -s -m 5 'http://127.0.0.1:4533/rest/ping.view?v=1.16.1&c=berlina-check&f=json' || true)
    if [[ $r == *subsonic-response* ]]; then
      sleep 10
      [ "$(docker inspect -f '{{.State.Status}}' "$CTR")" = running ] || die "Navidrome stopped again: docker logs --tail 30 $CTR"
      echo "[ok] Navidrome answers and stays up"; return 0
    fi
  done
  docker logs --tail 20 "$CTR" >&2 || true
  die "Navidrome did not come up"
}

if [ "${1:-}" = --undo ]; then
  [ -f compose.yml.before-dbvolume ] || die "no compose.yml.before-dbvolume: nothing to undo"
  compose stop "$SVC"
  if [ -e data/navidrome.db ]; then mv data/navidrome.db "data/navidrome.db.moved-$(date +%Y%m%d%H%M%S)"; fi
  docker run --rm --user 0 -v "$VOL:/db" -v "$ND/data:/data" --entrypoint sh "$IMAGE" -c \
    'cp -p /db/navidrome.db /data/navidrome.db && chown 502:20 /data/navidrome.db'
  cp -p compose.yml.before-dbvolume compose.yml
  compose up -d "$SVC"
  wait_up
  echo "Undone. The volume $VOL is kept; remove it with: docker volume rm $VOL"
  exit 0
fi

command -v sqlite3 >/dev/null || die "sqlite3 missing"
vol_has_db() { docker run --rm -v "$VOL:/db:ro" --entrypoint sh "$IMAGE" -c 'test -s /db/navidrome.db' 2>/dev/null; }
KEEP="corrupt-$(date +%Y%m%d)"
if docker volume inspect "$VOL" >/dev/null 2>&1 && vol_has_db; then
  echo "[db] volume $VOL already holds the database; skipping the repair"
  compose stop "$SVC"
  if [ -e data/navidrome.db ]; then # a database Navidrome made by itself in the old place: never the real one
    stray="$KEEP/stray-$(date +%H%M%S)"; mkdir -p "$stray"
    for f in navidrome.db navidrome.db-wal navidrome.db-shm; do if [ -e "data/$f" ]; then mv "data/$f" "$stray/"; fi; done
    echo "[keep] a new database Navidrome made in ./data moved to $stray (not the real one)"
  fi
  REPAIRED=1
else
  REPAIRED=0
fi
if [ "$REPAIRED" = 0 ]; then

# 1. Stop and keep the broken files
compose stop "$SVC"
mkdir -p "$KEEP"
for f in navidrome.db navidrome.db-wal navidrome.db-shm; do
  if [ -e "data/$f" ]; then mv "data/$f" "$KEEP/$f"; fi
done
[ -f "$KEEP/navidrome.db" ] || die "no navidrome.db in data/ or $KEEP/"
echo "[keep] broken database moved to $ND/$KEEP"

# 2. Repair
count() { sqlite3 -readonly "$1" "select count(*) from $2" 2>/dev/null || echo '?'; }
rm -f "$KEEP/recovered.db"
sqlite3 "$KEEP/navidrome.db" .recover 2>"$KEEP/recover.err" | sqlite3 "$KEEP/recovered.db" 2>"$KEEP/load.err" || true
[ "$(sqlite3 "$KEEP/recovered.db" 'PRAGMA integrity_check' 2>&1)" = ok ] || die "the repaired file fails integrity_check (see $KEEP/*.err)"
# The library row sits on the most rewritten page (Navidrome updates it at every start and scan), and .recover
# lost it both times. Take it from the newest sound older copy, but only if its id, name and path match what
# the broken file's two unique indexes still say.
if [ "$(count "$KEEP/recovered.db" library)" = 0 ]; then
  want=$(sqlite3 -readonly "$KEEP/navidrome.db" \
    "select l.rowid||'|'||l.name||'|'||p.path from (select rowid, name from library indexed by sqlite_autoindex_library_1) l
       join (select rowid, path from library indexed by sqlite_autoindex_library_2) p on p.rowid = l.rowid order by 1" 2>/dev/null || true)
  [ -n "$want" ] || die "the library row is lost and the broken file's indexes can't tell what it was"
  src=
  for c in $(ls -t corrupt-*/fixed.db data/navidrome.db.before-* 2>/dev/null | grep -vE -- '-(wal|shm)$'); do
    [ "$(sqlite3 -readonly "$c" 'PRAGMA integrity_check' 2>/dev/null)" = ok ] || continue
    [ "$(sqlite3 -readonly "$c" "select id||'|'||name||'|'||path from library order by 1" 2>/dev/null)" = "$want" ] && { src=$c; break; }
  done
  [ -n "$src" ] || die "no sound older copy has the library row ($want)"
  cols=$(sqlite3 "$KEEP/recovered.db" "attach 'file:$src?mode=ro' as old;
    select group_concat('\"'||name||'\"') from pragma_table_info('library')
     where name in (select name from pragma_table_info('library','old'))")
  sqlite3 "$KEEP/recovered.db" "attach 'file:$src?mode=ro' as old; insert into main.library ($cols) select $cols from old.library;"
  echo "[fix] library row ($want) restored from $src; Navidrome updates its totals at the next scan"
  [ "$(sqlite3 "$KEEP/recovered.db" 'PRAGMA integrity_check' 2>&1)" = ok ] || die "integrity_check fails after restoring the library row"
fi
for t in media_file album artist user playlist library; do
  a=$(count "$KEEP/navidrome.db" $t) b=$(count "$KEEP/recovered.db" $t)
  echo "[check] $t: broken file $a, repaired $b"
  [ "$b" = '?' ] && die "table $t is missing from the repaired file"
  if [ "$a" != '?' ] && [ "$a" != "$b" ]; then die "$t count differs ($a vs $b); not going on. Files are in $KEEP"; fi
done
lf=$(sqlite3 "$KEEP/recovered.db" "select count(*) from sqlite_master where name='lost_and_found'")
[ "$lf" = 0 ] || echo "[note] .recover kept some loose rows in table lost_and_found (harmless, left in place)"
fi # REPAIRED

# 3. compose.yml and the volume
[ -f compose.yml.before-dbvolume ] || cp -p compose.yml compose.yml.before-dbvolume
cat > navidrome.toml <<EOF
# Written by Berlina's scripts/fix-navidrome-db.sh. Mounted at /config/navidrome.toml (ND_CONFIGFILE).
# The database is on the Docker volume navidrome_db, not in ./data (a macOS folder seen through virtiofs).
DbPath = "/db/navidrome.db?$DBPARAMS"

[Backup]
Path = "/backup"
Schedule = "0 4 * * *"
Count = 7
EOF
python3 - <<'PY'
p = 'compose.yml'
s = open('compose.yml.before-dbvolume').read()
music = '      - "/Volumes/Movies/Music/Library:/music:ro"\n'
assert s.count(music) == 1, 'music mount line not found'
s = s.replace(music, music + '      - db:/db                  # the database, on the VM disk (not virtiofs)\n'
                              '      - "./backup:/backup"      # nightly copies of the database\n'
                              '      - "./navidrome.toml:/config/navidrome.toml:ro"\n')
envfile = '    env_file:\n      - .env\n'
assert s.count(envfile) == 1, 'env_file block not found'
s = s.replace(envfile, envfile +
    '    environment:\n'
    '      ND_CONFIGFILE: /config/navidrome.toml   # database path and backups; ND_DBPATH is ignored\n')
assert '\nvolumes:' not in s, 'compose.yml already has a top-level volumes section'
s = s.rstrip('\n') + '\n\nvolumes:\n  db:\n    name: navidrome_db\n    external: true   # made by fix-navidrome-db.sh; holds the database\n'
open(p, 'w').write(s)
PY
if ! compose config -q; then cp -p compose.yml.before-dbvolume compose.yml; die "compose.yml check failed; restored"; fi
mkdir -p backup
docker volume create "$VOL" >/dev/null
if [ "$REPAIRED" = 0 ]; then
  docker run --rm --user 0 -v "$VOL:/db" -v "$ND/$KEEP:/src:ro" --entrypoint sh "$IMAGE" -c \
    'test ! -e /db/navidrome.db && cp /src/recovered.db /db/navidrome.db && chown -R 502:20 /db' \
    || die "could not fill the volume (does $VOL already hold a navidrome.db?)"
  echo "[db] repaired database is in volume $VOL"
fi

# 4. The old cron job
if crontab -l 2>/dev/null | grep -q 'navidrome/restart'; then
  crontab -l > crontab.before-dbvolume
  rest=$(grep -v 'navidrome/restart' crontab.before-dbvolume || true)
  if [ -n "$rest" ]; then printf '%s\n' "$rest" | crontab -; else crontab -r; fi
  if [ -f restart ]; then mv restart restart.disabled; fi
  echo "[cron] removed the every-30-minutes recreate (backup crontab.before-dbvolume)"
fi

# 5. Start and check
compose up -d "$SVC"
wait_up
docker exec "$CTR" sh -c 'test -e /db/navidrome.db-wal && test ! -e /data/navidrome.db' \
  || { compose stop "$SVC"; die "Navidrome is not using /db/navidrome.db; stopped it. Check navidrome.toml"; }
echo "[ok] Navidrome uses /db/navidrome.db"
docker exec "$CTR" /app/navidrome backup create >/dev/null 2>&1 && ls backup | tail -1 | sed 's/^/[backup] first copy: /' \
  || echo "[note] the first backup didn't run; the nightly one will. Check: docker exec $CTR /app/navidrome backup create"
r=$(curl -s -m 10 -o /dev/null -w '%{http_code}' 'https://music.mody.cloud/rest/ping.view?v=1.16.1&c=berlina-check&f=json' || true)
echo "[check] https://music.mody.cloud/rest/ping.view -> $r"
echo "Done. Undo: bash $0 --undo"
