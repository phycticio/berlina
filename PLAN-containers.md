# Berlina: container monitoring (phase 7)

Goal: everything you can **read** about containers in Portainer or Docker Desktop, in Berlina — live and historical
resource graphs, resource limits, processes, events, inspect, logs, networks and volumes — plus the access logs of the
sites NPM serves. Written on 2026-11-27.

## Scope

**In:** reading. Graphs and history, limits and how close each container is to them, processes, restart and OOM
history, a cleaned inspect view, better logs, networks, volumes, NPM access and error logs.

**Out on purpose (unchanged from PLAN.md):** exec/console, attach, create, pull, editing compose files, and changing
limits (`containers/{id}/update`). The socket proxy keeps refusing them. Start, stop and restart stay as they are.

**Secrets:** still no environment variables. Command lines (inspect `Cmd`/`Entrypoint`, process list) go through a
redactor that hides values after `password`, `secret`, `token`, `key`, `auth`… flags and `user:pass@` in URLs. Labels are
limited to `com.docker.compose.*` and `org.opencontainers.*`. NPM's database and certificates are never mounted, only
its `logs` folder.

## What the server gives us (checked 2026-11-27)

- Docker 29.5.2 (API 1.54; Berlina stays pinned to `/v1.47`), cgroup v2. Colima VM: 4 CPUs, 10 GB. 68 containers, 35
  networks, 67 volumes. The Colima disk has 33 GB free.
- One-shot stats return CPU, memory (with `inactive_file` to leave out page cache), `networks` rx/tx,
  `blkio_stats.io_service_bytes_recursive` (read/write) and `pids_stats` (current, limit).
- Docker keeps only the last ~256 events in memory, so restart/OOM history has to be recorded by Berlina.
- `/proc/stat`, `/proc/meminfo` and `/proc/loadavg` inside `berlina_app` are the VM's (no lxcfs): real VM totals
  without any host job.
- NPM access logs: named volume `proxy_data`, folder `logs/` (`proxy-host-<id>_access.log` and `_error.log`, rotated
  weekly, 4 gzipped weeks kept, 93 MB in all). Format `proxy`:
  `[$time_local] $upstream_cache_status $upstream_status $status - $request_method $scheme $host "$request_uri" [Client $remote_addr] [Length $body_bytes_sent] [Gzip $gzip_ratio] [Sent-to $server] "$http_user_agent" "$http_referer"`.
  `$remote_addr` is already the real visitor IP (Cloudflare real-IP is set up in NPM). The busiest host writes about
  46k lines in 5 days.

## Design

### Collector (inside berlina_app)

- **Metrics:** every 10 s, one-shot stats for each running container (8 at a time, as today), plus the VM's CPU,
  memory and load from `/proc`. Per container: CPU %, memory, memory limit, network rx/tx bytes/s, disk read/write
  bytes/s, PIDs. Counters become rates from the previous sample; a counter that goes down (restart) starts over.
- **Storage:** a separate SQLite file, `/data/metrics.sqlite` (it can be deleted without touching users or audit).
  - 10-second samples, kept 6 hours.
  - 1-minute rollups (average and max), kept 7 days.
  - 15-minute rollups (average and max), kept 90 days.
  - Rough size: about 100 MB when full.
- **Events:** a long-lived `GET /events` stream (type container: start, die, oom, kill, restart, health_status,
  destroy). Only name, compose project/service, image, exit code and health are stored, kept for 90 days. On reconnect
  it resumes from the last stored event with `since`.
- **Only one collector:** the current `/api/docker/stats` reads the latest sample instead of asking Docker itself.

### Socket proxy allowlist (additions, all GET)

`events`, `containers/{id}/top`, `containers/{id}/changes`, `networks`, `networks/{id}`, `images/{id}/(json|history)`.
Volume sizes keep coming from `system/df`, so `volumes` stays closed.

### Pages

1. **Containers (list):**
   - sortable columns (CPU, memory, % of limit, network, disk, PIDs, uptime, restarts);
   - a 15-minute CPU sparkline per row;
   - group by project or a flat list;
   - project totals;
   - "no memory limit" and "restarted in the last 24 h" flags.
2. **Container page** (`/containers/<name>`, a real link rather than a dialog), tabs:
   - **Overview:** state, health and its last checks, uptime, restarts, last exit code and OOM. Image, ports, networks,
     mounts. Resources: limit vs use (memory, CPU, PIDs), restart policy, read-only root, privileged, capabilities, and
     security options.
   - **Metrics:** CPU, memory (with the limit line), network, disk I/O and PIDs. Ranges: 15 min, 1 h, 6 h, 24 h, 7 d,
     30 d, 90 d. Live mode.
   - **Logs:**
     - time range (since/until) as well as last N lines;
     - stderr only; regex filter;
     - highlights error/warn levels;
     - wrap and timestamps toggles;
     - "jump to" an event's time;
     - server-side download of the range.
   - **Processes:** `docker top` (PID, user, CPU, memory, elapsed time, command with secrets redacted).
   - **Events:** start/stop/die/OOM/health timeline with exit codes.
   - **Filesystem changes:** files added, changed or deleted since the image (`containers/{id}/changes`).
   - **Inspect:** the cleaned JSON, with a copy button.
   - **Access logs:** shown when NPM sends traffic to this container (matched by `Sent-to`).
3. **Resources** (new page):
   - VM CPU, memory and load over time;
   - stacked use by the top containers;
   - top consumers right now and over the range;
   - containers without a memory limit;
   - OOM kills and restarts in the last 24 h;
   - totals per project.
4. **Networks:** each network's subnet, gateway, internal flag, and its containers with their IPs. It also flags how
   full Docker's address pools are (they ran out on 2026-11-27).
5. **Volumes:** size, which containers mount each one (and where, read-only or not), and unused volumes.
6. **Images:** the current page plus layer history.
7. **Sites (access logs):**
   - **Mount:** `proxy_data`, subpath `logs`, read-only.
   - **Indexing:** a tailer reads new lines every 30 s, including the gzipped weeks the first time. Raw lines are
     kept 14 days and per-minute counts per host and status 90 days, in `/data/access.sqlite`.
   - **Per site:**
     - requests over time by status class (2xx/3xx/4xx/5xx) and bytes;
     - top paths, IPs, user agents and referrers;
     - 5xx and 4xx lists;
     - a live tail with filters (status, IP, path, method);
     - the site's error log.
   - **All sites:** a summary table, busiest sites, and error rates.

### Charts

Time-series charts on canvas with **uPlot** (MIT, ~50 KB, made for thousands of points). The colours come from
Berlina's CSS tokens in light and dark. Sparklines are plain SVG.

## Steps

| # | Step | Done when |
|---|---|---|
| 1 | **Done 2026-11-27.** **Collector and history:** metrics.sqlite, 10 s sampler with rollups and retention, VM totals from /proc, events recorder, allowlist additions, API for series. `/api/docker/stats` served from the collector. | Series for every running container and the VM are stored. The collector and dockerd stay light. |
| 2 | **Done 2026-11-27.** **Container page:** route, Overview with resources, Metrics charts, Events, Processes, Changes, Inspect | Every tab works for a running and a stopped container. No env or secret shows anywhere (checked on Charlie, Akaunting, Immich). |
| 3 | **Done 2026-11-27.** **Better logs:** time range, regex, levels, wrap, server-side download | A 24 h range on a busy container loads fast and downloads. |
| 4 | **Done 2026-11-27.** **List and Resources page:** sortable list, sparklines, flags, Resources dashboard | The busiest containers and those without limits are obvious at a glance. |
| 5 | **Done 2026-11-27.** **Networks and Volumes pages**, image layer history | All 35 networks with subnets, and volume usage per container. |
| 6 | **Deployed 2026-11-30 (first index: 1.8 M lines in 14 s), to check in the browser.** **Access logs:** mount, indexer, Sites page, the container Access tab | Requests, status codes and top IPs/paths for every NPM host. The numbers match `wc -l` and `grep` on the raw files. |

Each step deploys on its own (`bash scripts/deploy.sh`, about a minute of Berlina downtime, no other container
touched; the allowlist change recreates `berlina_socket_proxy`).
