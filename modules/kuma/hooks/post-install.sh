#!/bin/bash
# After every `berlina install` with Kuma: its account, alerts, monitors and settings (setup.mjs; it only adds
# what is missing). Run by bin/berlina with CODE, CONTROL and APP_IMAGE set.
set -euo pipefail
S="$CONTROL/secrets"
mounts=(-v "$CODE/modules/kuma:/work:ro" -v "$S/kuma:/secrets:ro")
. "$CODE/.config.env"
if [ -n "${BERLINA_MAIL_SECRET:-}" ]; then   # only the mail login, for the email alerts
  for f in username password; do mounts+=(-v "$S/authelia/$BERLINA_MAIL_SECRET.$f:/mail/$BERLINA_MAIL_SECRET.$f:ro"); done
fi
docker run --rm --user 0 --network berlina_kuma "${mounts[@]}" --entrypoint node "$APP_IMAGE" /work/setup.mjs /work/generated/setup.json
