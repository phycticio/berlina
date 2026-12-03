#!/bin/sh
# First start only (empty data volume): one role and one database each for Ghostfolio and Firefly III.
# The passwords come from postgres.env (<control_dir>/secrets/money), written by scripts/money-up.sh.
set -eu
: "${GHOSTFOLIO_DB_PASSWORD:?missing}" "${FIREFLY_DB_PASSWORD:?missing}"
psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
  -v gpw="$GHOSTFOLIO_DB_PASSWORD" -v fpw="$FIREFLY_DB_PASSWORD" <<'SQL'
CREATE ROLE ghostfolio LOGIN PASSWORD :'gpw';
CREATE DATABASE ghostfolio OWNER ghostfolio;
CREATE ROLE firefly LOGIN PASSWORD :'fpw';
CREATE DATABASE firefly OWNER firefly;
REVOKE ALL ON DATABASE ghostfolio FROM PUBLIC;
REVOKE ALL ON DATABASE firefly FROM PUBLIC;
SQL
