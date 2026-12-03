#!/bin/sh
# pg_dumpall of money_postgres (Ghostfolio and Firefly) to /backups, gzip, mode 600, the newest 14 kept.
# The files hold financial data: keep them off unencrypted copies.
set -eu
umask 077
PGPASSWORD=$(sed -n 's/^POSTGRES_PASSWORD=//p' /secrets/postgres.env); export PGPASSWORD
out="/backups/money-$(date +%Y%m%d-%H%M).sql.gz"
pg_dumpall -h postgres -U postgres | gzip -6 > "$out.part"
mv "$out.part" "$out"
ls -1t /backups/money-*.sql.gz | tail -n +15 | xargs -r rm -f
echo "dump: $(basename "$out") $(du -h "$out" | cut -f1)"
