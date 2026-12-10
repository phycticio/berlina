# Kuma's secrets, made once (sourced by scripts/gen-secrets.sh, which defines make and BASE):
#   admin.password      Kuma's own account ("berlina"); its login is off, but setup.mjs signs in with it once
#   backup-push.token   the push monitor that Berlina's nightly backup reports to
mkdir -p "$BASE/kuma"; chmod 700 "$BASE/kuma"
make "$BASE/kuma/admin.password" 32
make "$BASE/kuma/backup-push.token" 32
chmod 600 "$BASE/kuma"/*
