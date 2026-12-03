#!/bin/sh
# Calls Firefly III's cron endpoint with STATIC_CRON_TOKEN from firefly.env. Prints the status code only.
set -eu
token=$(sed -n 's/^STATIC_CRON_TOKEN=//p' /secrets/firefly.env)
[ -n "$token" ] || { echo "firefly-cron: no STATIC_CRON_TOKEN"; exit 1; }
if wget -q -T 120 -O /dev/null "http://firefly:8080/api/v1/cron/$token"; then echo "firefly-cron: ok"; else echo "firefly-cron: FAILED"; exit 1; fi
