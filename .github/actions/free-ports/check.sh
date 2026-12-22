#!/usr/bin/env bash
# Berlina's install tests need ports 80 and 443 free on the runner (Caddy takes them). Some GitHub-hosted runners
# come with a program already listening on 443 (it shows up as "outbound-proxy"), and the installer's checks then
# stop, rightly. This runs first, before anything is built: it waits a minute in case the port frees itself, then
# says who holds it (for the record) and fails at once with RUNNER_PORT_BUSY, which
# .github/workflows/rerun-busy-runner.yml looks for to run the job again on another runner.
set -uo pipefail
busy() { sudo ss -ltnH '( sport = :80 or sport = :443 )' 2>/dev/null | grep -q .; }

report() {
  echo "::group::Who holds port 80 or 443"
  sudo ss -ltnp '( sport = :80 or sport = :443 )'
  for pid in $(sudo ss -ltnpH '( sport = :80 or sport = :443 )' | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u); do
    echo "--- pid $pid"
    ps -o pid,ppid,user,etime,args -p "$pid" || true
    echo "cgroup: $(cat "/proc/$pid/cgroup" 2>/dev/null | tr '\n' ' ')"
    unit=$(ps -o unit= -p "$pid" 2>/dev/null | tr -d ' ')
    [ -n "$unit" ] && [ "$unit" != - ] && systemctl status --no-pager --lines=5 "$unit" 2>/dev/null | head -12
  done
  echo "--- nat rules mentioning 80 or 443"
  sudo iptables -t nat -S 2>/dev/null | grep -E 'dport (80|443)\b' | head -10 || true
  echo "::endgroup::"
}

for i in $(seq 1 12); do
  if ! busy; then
    [ "$i" = 1 ] || echo "ports 80 and 443 free after $(((i - 1) * 5)) s"
    exit 0
  fi
  [ "$i" = 1 ] && report
  sleep 5
done
report
echo "::error title=Runner port busy::RUNNER_PORT_BUSY: this runner came with port 80 or 443 already taken (not Berlina's doing); the job will be run again on another runner"
exit 1
