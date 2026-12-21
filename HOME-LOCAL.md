# Berlina: berlina.mody.es

Berlina is the home server's portal and single sign-on (SSO). Steps 1–4 of [PLAN.md](PLAN.md) are done: login, people and the activity log; containers and images; drives and host status; files.

## At a glance

| | |
|---|---|
| Host | The server in `berlina.yaml` (`server.ssh`); compose project `berlina` in `<project_dir>` |
| Public path | Cloudflare → NPM (`proxy_app`) → `host.docker.internal:8400` (`berlina_app`, loopback only) |
| Login service | Authelia 4.39.20 (`berlina_authelia`, `127.0.0.1:9091`) at `auth.mody.es`, `auth.mody.cloud` and `auth.phycticio.com` |
| NPM hosts | #26 berlina.mody.es, #27 auth.mody.es (cert #11, `*.mody.es`), #28 auth.mody.cloud (cert #30, `*.mody.cloud`), #29 auth.phycticio.com (cert #33, HTTP-01) |
| People | The owner (`admins`) and a few family members and friends, each with only the groups they need. Who has which account is in `PRIVATE.md` (not in git). Login with the username or the email address. |
| Groups | `admins`: everything, 2FA required. `family`: the home apps, and folders shared with them. App-only groups, combined as needed, with no drives and no other app: `charlie` (Charlie), `jellyfin` (Jellyfin), `navidrome` (Navidrome's web UI). Per-app read/write pairs, starting with `converter-read` and `converter-write` (converter.mody.es). The CLI sets them: `cli.ts set-groups <user> charlie,jellyfin`. |
| OIDC issuer | `https://auth.mody.es`. Berlina is client `berlina`. |
| Host state | `<control_dir>/secrets/` (`authelia/` and `app/`, mode 600) |
| Drives | `drives` in `berlina.yaml`, each at `/files/<id>` in `berlina_app`, read-write or read-only |
| Settings | `berlina.yaml` (not in git): see Settings below |
| Data | Docker volumes: `berlina_app_data` (SQLite: people, sessions, activity, folder rules, trash, uploads), `berlina_authelia_data` (Authelia's SQLite: 2FA devices, bans), `berlina_authelia_users` (the generated users file) |

## Settings (`berlina.yaml`)

Everything about *this* server is in `berlina.yaml`, which is not in git: its ssh name and folders, its platform, Berlina's address and sign-in addresses (`site`), mail, the proxy in front, the groups, drives, the preview cache, music app passwords, and where the other apps live. The other apps themselves (their home-page entries, Kuma monitors, and who may open them: Authelia's rules, OIDC policies and clients) are in the app files in `apps.d/` next to it, also not in git (docs/connected-apps.md); `sso:` in `berlina.yaml` can still add to them and wins. `berlina.example.yaml` lists every key with an explanation; copy it to start. Since 2026-12-08 nothing in the code or in `compose.yaml` names this server's domains (PLAN-product.md, phase 1).

- `scripts/config.mjs` (Node, on the Mac) checks the file and writes three generated files, also not in git:
  - `compose.override.yaml`: the addresses, drives (`BERLINA_DRIVES`, each at `/files/<id>`, read-only unless `writable: true`), groups (`BERLINA_GROUPS`), launcher apps (`BERLINA_APPS`), mail and music settings, the secrets, the host status, the preview cache, Charlie's Elements policy, NPM's logs (with `proxy.type: npm`), Authelia's time zone and the socket proxy's Docker group. Docker Compose merges it with `compose.yaml` on its own.
  - `authelia/generated/configuration.yml`: `authelia/configuration.template.yml` filled in with the sign-in cookies, the mail notifier (or a file, without `mail`), `sso.access_rules` and the app files' rules plus a final deny, and Berlina's OIDC client plus `sso.oidc_clients` and the app files' clients. Edit the template for what every Berlina shares, and `berlina.yaml` or `apps.d/` for this server.
  - `.config.env`: the same settings for the shell scripts, which load it through `scripts/lib/config.sh` and stop with a message when a setting they need is empty.
- `scripts/deploy.sh` runs it first and copies the generated files to the server. After changing `berlina.yaml`, deploy again.
- In these docs, `<project_dir>` and `<control_dir>` mean `server.project_dir` and `server.control_dir`, and `<apps.npm>` and the like mean the folders under `apps`.

## Installing on a new server (phase 3, 2026-12-08)

On Ubuntu 24.04, once releases are published: `curl -fsSL https://berlina.mody.cloud/install.sh | sudo sh` (questions) or `… | sudo sh -s -- --answers answers.env` (see `answers.example.env`). Then `sudo berlina code` shows the verification code for setting up the second factor when no mail is set up, and `sudo berlina install` again repairs or applies changed settings. A release is made with `scripts/release.sh`. Details: PLAN-product.md → Phase 3 as built.

## Backups, updates and help (phase 4, 2026-12-08)

`sudo berlina backup` (also daily by a timer), `restore`, `restore-drive ID PATH`, `update` (with a copy first and a rollback), `doctor`, `support-bundle`, `uninstall [--purge]`, `status`. Keep `/var/lib/berlina/RECOVERY-KIT.txt` away from the server: it has the backups' password and the commands to rebuild Berlina on a new server. Details: PLAN-product.md → Phase 4 as built.

## Apps: Uptime Kuma and Charlie (phase 5, 2026-12-08)

Installs made with the installer can add apps that sign in through Berlina: in the wizard, with `MODULES=kuma,charlie` in the answers file, or later with `sudo berlina app add kuma|charlie` (`app list`, `app remove ID [--purge]`). Each one is a folder in `modules/` and a `modules.<id>` section in `berlina.yaml`; they need `proxy.type: caddy`.
- **Uptime Kuma** (`status.<domain>`): admins with a second factor, through Berlina's login; Kuma's own login is off and only Caddy reaches it. Monitors for Berlina, each sign-in address and each app, a push monitor for the nightly backup, and email alerts when Berlina has mail.
- **Charlie** (`chat.<domain>`, LibreChat 0.8.9 and MongoDB 8.0): "Sign in with Berlina" only (admins with a second factor, `family` and `charlie` with a password); the AI provider chosen in the wizard (Mistral, OpenAI, Anthropic, any OpenAI-compatible API, Ollama, or none), its key only in `<control_dir>/secrets/charlie/ai.key`; two starter assistants. Its database goes in backups as a dump.
- Adding or removing an app restarts the sign-in service, which signs people out of the apps behind Berlina's login (not out of Berlina). Details: PLAN-product.md → Phase 5 as built.

## Catalog and market (phase 6, 2026-12-10)

`catalog/apps/<id>.yaml` is one file per app Berlina installs or will install: what it is, what it is good for and what it doesn't do, what it needs, and which paid services it replaces, each price with the vendor's page and the day it was checked (`catalog/offer.yaml`: the machine, its electricity and the dollar rate). `node scripts/catalog-check.mjs` checks every field and fails when a price is more than six months old (CI runs it on every pull request and every Monday).
- **The Market assistant** in Charlie (when it has a provider): "which apps can replace what we pay for, and what would we save". It may only use Berlina's catalog, which Berlina's app serves to Charlie as an MCP server (`/mcp/catalog`, Charlie's token only): `search_apps`, `get_app`, `compare`, `estimate_savings` (subscriptions against the machine spread over four years, its power and the upkeep plan) and `request_install`.
- **Install requests:** after the person agrees, `request_install` emails the consultant (`modules.charlie.market.leads_to`, needs mail) and keeps a copy that admins see in Berlina (Activity → Requests). `modules.charlie.market.support.eur_month` adds the upkeep plan to the savings estimates. Answers file: `MARKET_LEADS_TO`, `MARKET_SUPPORT_EUR`.
- **On home.local (2026-12-11):** Charlie runs outside Berlina (charlie.mody.cloud), so `market:` in `berlina.yaml` (not `modules.charlie.market`) serves the catalog: Spanish, requests to berlina@mody.cloud, Plan Hogar 19 €/month, and the apps already running here. Charlie's Mercado agent reaches it at `http://host.docker.internal:8400/mcp/catalog` with the token (`scripts/market-agent.sh` in Charlie's project).
- `tests/market/eval.mjs` asks the ten test questions in `tests/market/questions.yaml` to a real model (any OpenAI-compatible API) and checks the answers. On 2026-12-10 Qwen3.5-397B and Mistral-Small-4 both answered 10/10 (through Infomaniak AI). Details: PLAN-product.md → Phase 6 as built.

## Installing on a Mac (phase 7, 2026-12-11)

On a Mac with macOS 14 or newer and Homebrew, as the Mac's own user (no sudo): `curl -fsSL https://berlina.mody.cloud/install.sh | sh`. The code goes in `~/berlina`, settings and data in `~/berlina-control` (`etc/berlina.yaml`, `secrets/`, backups); the commands are the same as on Linux without `sudo` (`berlina code`, `berlina backup`, `berlina doctor`…). Docker runs in a Colima VM of its own (profile `berlina`, half the Mac's memory up to 8 GB) that shares the home folder and each drive under `/Volumes`; launchd jobs start it at login once the drives are mounted (`berlina.colima`), write the Server page's status (`berlina.host-status`) and make the nightly backup (`berlina.backup`). The Mac must stay awake and logged in (preflight says how). Details: PLAN-product.md → Phase 7 as built.

## Connected apps (phase 11.1, 2026-12-21)

Everything on home.local that Berlina doesn't run is described in `apps.d/<id>.yaml` next to `berlina.yaml` (not in git; 19 files: Charlie, Immich, Kuma, Jellyfin, Navidrome, Firefly III, Ghostfolio, Akaunting, Converter, NPM, Ofelia, mody.cloud and 7 WordPress sites on `connect/templates/wordpress-bari.yaml`). `node scripts/apps-check.mjs` (read-only, over ssh) shows each one's level and what's missing: on 2026-12-21, 72 of 72 running containers known, 17 apps at level 3 waiting for the nightly copy.

The old `phycticiocom` stack (`/Volumes/Extreme/phycticio.com`) is switched off since 2026-12-21: stopped, not deleted, and a `.no-auto-restart` file there makes the auto-restart job skip it (that job now skips any stack with one). NPM is only at npm.mody.cloud and Navidrome only at music.mody.cloud: manage.phycticio.com and music.phycticio.com, which only redirected there, were removed with their certificates (so `scripts/fix-phycticio.sh` now stops at its host #1 check) (copies in `<control_dir>/backups/npm-host-{1,5}-before-remove-20261221.json`). Format and levels: [docs/connected-apps.md](docs/connected-apps.md); plan: PLAN-product.md, phase 11.

## Running on Linux with Caddy (phase 2, 2026-12-08)

`server.platform: linux` and `proxy.type: caddy` in `berlina.yaml` (see `berlina.example.yaml` and PLAN-product.md → Phase 2 as built). On the server, as root: `bash scripts/gen-secrets.sh`, `bash scripts/install-host-jobs.sh`, `bash scripts/drive-marker.sh`, `docker compose up -d app`, `bash scripts/create-admin.sh` (Authelia won't start before there is a user), then `docker compose up -d`. The one-script installer (phase 3) will do these steps.

## How login works

1. Berlina's database is the source of truth for people.
2. On every change, Berlina rewrites Authelia's `users_database.yml` (argon2id hashes, replaced atomically). Authelia reloads it within seconds.
3. Opening Berlina without a session sends you to Authelia (OIDC with PKCE).
   - **Admins must use a second factor** (one-time code or passkey). This is set by the `admins_2fa` policy.
   - Everyone else can log in with a password.
4. **Sessions last until you log out** (since 2026-12-04; it used to be 12 hours, or 2 hours idle).
   - Berlina's session ends only after 90 days without use. The cookie is sent again with a 400-day life each time the web app loads, and the server decides when the session ends.
   - **Log out** ends both Berlina's session and the SSO session.
   - Account → **Where you're signed in** lists your devices. Each one can be ended there, and so can every device except this one (`/api/me/sessions`).
   - **Admins confirm again before risky actions** once their last real sign-in is older than 12 hours (`requireRecentAuth`, the OIDC `auth_time`).
     - Risky actions are: changes to containers, images, people and app access; deleting for good; folder access; and reading a login code.
     - The API answers 403 with `reauth: true`. The web app then goes to `/auth/login?reauth=1`, which sends Authelia `prompt=login` (not `max_age=0`: Authelia 4.39 then asks again forever, fixed 2026-12-17) and checks that `auth_time` is new. It comes back with `?confirmed=1`.
     - Everyday things (files, share links, your own account) never ask. Neither does anything a family member does.
   - Authelia: `remember_me: 1y`. Its sign-in page ticks "Remember me" by default (`theme.js`, see "Sign-in look"). Without it, the SSO login ends after 2 idle hours, which matters for the forward-auth apps such as Navidrome's web UI.
   - Deploy restarts Authelia when `authelia/configuration.yml` changed. Its sessions live in memory, so that signs people out of the forward-auth apps once, not out of Berlina.
   - **Face ID / fingerprint = a passkey** (`webauthn.enable_passkey_login`).
     - On phones the sign-in page shows "Sign in with a passkey" first, as the main button (`theme.css`, `@media (pointer: coarse)`).
     - Account → **Face ID and fingerprint** explains how to add one: login settings, then a code by email, then Face ID.
     - Until someone signs in with a passkey (Authelia's `amr` has `pop`, `hwk` or `swk`), phones show a note suggesting it. It can be closed and stays closed on that device.
5. Disabling someone ends their Berlina sessions at once. Authelia picks the change up within a minute (`refresh_interval: 1m`).
6. Admins can't remove or disable the last active admin.
7. The activity page records every login (including failed ones) and every change, with the person and IP.

### Look of the sign-in pages (added 2026-12-01)

Authelia has no colour settings (only `theme: auto|light|dark|grey|oled`), so NPM gives its pages Berlina's look:

- `scripts/auth-theme.sh` (run on the server after deploying Berlina; `--undo` restores Authelia's own look) adds a marked block to the advanced config of `auth.mody.es`, `auth.mody.cloud` and `auth.phycticio.com`. That block inserts `<link rel="stylesheet" href="/berlina-theme/theme.css">` and (since 2026-12-04) `<script src="/berlina-theme/theme.js" defer>` before `</head>` (`sub_filter`) and proxies `/berlina-theme/*` to Berlina's `/auth-theme/*`. Authelia doesn't change or restart.
- The files are in `app/web/public/auth-theme/`: `theme.css`, `theme.js`, `logo.svg` and the Latin font files. Authelia's CSP allows styles, scripts (`script-src 'self'`), fonts and images from its own origin, which is why everything is served through the auth host. `theme.js` only ticks "Remember me" once per form, after React has set the form up (a click straight away is undone). Both links carry `?v=<hash of the files>`, because Cloudflare keeps them for 4 hours: after changing either file, deploy and run `auth-theme.sh` again.
- The CSS targets Material UI's stable `Mui*` class names, never the generated `mui-xxxx` ones. After upgrading Authelia, open a sign-in page and check it still looks right.
- `npm-setup.sh` clears the auth hosts' advanced config, so it runs `auth-theme.sh` again at the end.

## Docker and sites (admins)

The top bar has one **Docker** entry with tabs: Containers, Resources, Images, Networks and Volumes. **Sites** is separate. The full design is in [PLAN-containers.md](PLAN-containers.md) (phase 7, built 2026-11-27).

- **History.** A collector inside `berlina_app` (`server/metrics.ts`) samples every running container every 10 s. It records CPU, memory (without page cache), network, disk I/O and PIDs. It also reads the VM's CPU, memory and load from `/proc`, which inside the container is the VM's.
  - Samples go to `/data/metrics.sqlite`: 10 s samples are kept 6 h, 1-minute rollups 7 days, 15-minute rollups 90 days.
  - Series are keyed by container **name**, so a recreated container keeps its history.
  - Docker events (start, die with exit code, OOM, health changes) are followed live and kept 90 days (`server/events.ts`). Exec events and labels are never stored.
- **Containers** lists every container, grouped by project or as one list, sortable by CPU, memory, network, disk, PIDs and starts in 24 h.
  - Each row has 15-minute sparklines. Flags mark memory without a limit (or over 90 % of it) and crashes or OOM in 24 h. A crash is an exit other than 0 or 143.
  - Actions are start, stop and restart, each with a confirmation and an entry in Activity. `berlina_*` containers and `proxy_app` **can't be stopped** from Berlina, and restarting them requires typing the name. The server enforces this (`dockerApi.ts`), not just the page.
- **A container's page** (`/containers/<name>`) has these tabs:
  - **Overview:** live use, limits and how close to them, security (privileged, user, capabilities…), how it runs (command, health check, log driver), ports, networks and mounts.
  - **Metrics:** charts over 15 min to 90 days, with start/stop/crash markers. Click a chart to open the logs at that time.
  - **Logs:**
    - the last N lines or a time range;
    - a text search on the server and a regex search in the browser;
    - a stream filter and a guessed level (error/warn) filter;
    - live follow;
    - a download of the whole range from the server.
  - **Access:** the NPM sites that send traffic straight to it.
  - **Processes:** `docker top`.
  - **Events.**
  - **Files changed:** changes since the image.
  - **Inspect:** the cleaned JSON.
- **Secrets.** **Environment variables are never sent to the browser.** Command lines, health checks, build steps and log options go through `server/redact.ts`, which hides values after password/secret/token/key/auth… flags, `user:pass@` in URLs, `-pXXX` and `-u user:pass`. Only `com.docker.compose.*` and `org.opencontainers.image.*` labels are shown. On 2026-11-27 Berlina's views were checked against every container's environment: no value showed up.
- **Resources:** the VM's CPU, memory and load over time, CPU and memory stacked by the 7 biggest containers plus "Other", and use per container and per project over the range.
- **Images:** Docker disk use and every image with what uses it, plus layer history (**Layers**). Actions:
  - remove an unused image (by id, never forced);
  - clean up dangling images only (`prune` with `dangling=true`; tagged images are never pruned).
- **Networks:** subnets, internal or not, and each network's containers with their IPs. It also shows **how full Docker's automatic address pools are** (31 pieces; 192.168.0.0/20 can't be used because it overlaps the VM's 192.168.5.0/24).
- **Volumes:** size (from `system/df`, re-measured every 5 min), who mounts each volume and where, volumes no container mounts, and the Mac folders mounted into containers. Read-only: Berlina can't create or remove volumes.
- **Sites** reads NPM's access logs (`server/access.ts`).
  - **Mount:** `berlina_app` mounts **only the `logs` folder** of NPM's `proxy_data` volume, read-only (compose `volume.subpath`). NPM's database and certificates are never visible.
  - **Indexing:** every 30 s it reads what was appended to each `*_access.log`. A weekly logrotate is followed: the unread end of the old file is read from inside `.1.gz`.
  - **Formats:** NPM's `proxy`, `standard` and nginx `combined`.
  - **Storage:** lines are kept 14 days and per-minute counts per site 90 days, in `/data/access.sqlite` (about 210 MB). The first run reads all kept weeks, 1.76 M lines in about 13 s.
  - **Per site:** requests over time by status class, top paths, IPs, status codes, user agents and referrers, the requests themselves (filterable), and NPM's error log for the site.
- **Docker access** goes through `berlina_socket_proxy` (wollomatic 1.14.0, the same pattern as `charlie_socket_proxy`). It's on the internal `dockerproxy` network, accepts only `app`, and allows:

  | Method | Paths (API pinned to `/v1.47`, 64-hex ids only) |
  |---|---|
  | GET | `_ping`, `info`, `version`, `events`, `system/df`, `images/json`, `images/sha256:{id}/json\|history`, `networks`, `networks/{id}`, `containers/json`, `containers/{id}/json\|logs\|stats\|top\|changes` |
  | POST | `containers/{id}/start\|stop\|restart`, `images/prune` |
  | DELETE | `images/sha256:{id}` |

  Everything else gets 403. This was verified on 2026-11-26 for `create`, `exec`, `export`, `archive`, `kill`, container `DELETE`, `images/create` (pull), `volumes`, `secrets`, unversioned paths and names instead of ids.

## Files (everyone)

The **Files** page shows the drives a person can open (`drives` in `berlina.yaml`). Admins see all of them; everyone else sees only what is shared with them. Below, "Elements" means the drive with `charlie_policy: true`.

| Drive setting | In Berlina | Who can see what |
|---|---|---|
| `writable: true` | read-write | Admins; others only where shared in Berlina |
| `writable: false` | read-only | Admins; others only where shared |
| `charlie_policy: true` (Elements) | read-write if writable | Charlie's `<apps.charlie_control>/elements/policy/policy.json` (once also read by Charlie's Elements agent, removed on 2026-12-21) |

What you can do:
- **Browse** in a list or grid, sort, and filter a folder. Photos get thumbnails in the grid and open in a full-screen viewer (see Photos below).
- **Download** a file (resumable: HTTP ranges) or a **folder as a zip**, streamed as it is made (files are stored, not compressed).
  - **Several chosen items** (2 or more ticked, files and folders mixed) download as **one zip** named after the folder they are in, or after the drive at its top (added 2026-12-02). The list can be too long for a URL, so the page posts it to `POST /api/files/zip` and gets a ticket. The browser then downloads `GET /api/files/zip/<ticket>`. A ticket lasts 10 minutes, only works for the person who asked for it, is checked against their access when it is made and again when it is used, and is kept in memory, so a restart ends it. At most 10,000 chosen items. The audit log shows `file.download-zip` with the target `<n> items`.
  - Since 2026-12-03 a single folder goes through the same ticket, so the page can show an error instead of a broken download. The ticket request walks the selection first and refuses a zip over **20,000 files or 100 GB** (413; `BERLINA_ZIP_MAX_FILES` / `BERLINA_ZIP_MAX_BYTES`). A zip over 2 GB is confirmed in the page first. Plain folder links (`/api/files/download`, share links) get the same limit.
  - A zip stops when the person gives up (cancel, closed tab): the walk ends at once and the file being read is closed. Each file is opened only when its turn comes, with the size the walk saw (no stat of every file up front). Cause: on 2026-12-03 a cancelled zip of a whole 116,608-file / 3.9 TB folder kept walking the drive for 30 s, then queued 116,608 `stat` calls and left a file open for good, so the next downloads from that drive crawled and broke off.
- **Desktop** (since 2026-12-04):
  - The drives are tabs.
  - The folder path is clickable (`Movies › Shoot`).
  - The toolbar is one row: **Upload ▾** (files or a folder), **New ▾** (folder or text file), the filter, refresh, and list/grid.
  - While something is chosen, a bar with the count, the size and the actions **takes the toolbar's place**, so the list doesn't move.
  - Hovering a row shows its own Download, Share link and ⋯ (Rename, Copy or move, Delete). Checks show on hover.
  - Keys:
    - ↑/↓ (and ←/→ in the grid) move.
    - Shift extends the choice.
    - Space chooses.
    - Enter opens.
    - ⌘/Ctrl+A chooses everything.
    - Esc clears.
    - Delete moves to the trash.
  - Clicks:
    - ⌘/Ctrl-click and Shift-click choose as in Finder.
    - A click on a row's empty part chooses that row.
    - A double click opens it.
- **Drag to choose**, on every device (`useDragSelect` in `Files.tsx`):
  - Drag from a check across others: each one takes the state the first one got. Going back puts items as they were.
  - With a mouse, drag from empty space (or a row's size or date) for a box. It chooses what it touches; ⌘/Ctrl/Shift adds to what's already chosen.
  - On phones, while choosing, slide a finger down the circles. The circles have `touch-action: none`; the rest of a row still scrolls.
  - The page scrolls by itself near the top or bottom edge.
- **Touch screens** (pointer coarse or ≤ 640 px): choosing items is a mode, as in the Photos and Files apps. Press and hold an item, or tap **Select**, then tap items to choose them; big round checks show; the actions sit in a sheet at the bottom (Select all, Done). The filter box is 16 px so iOS doesn't zoom, the drive tabs scroll sideways, and **Upload folder** is hidden (iOS can't pick folders).
- **Upload** files or whole folders, or drop them on the page. Uploads use tus in 50 MB chunks (Cloudflare refuses bodies over 100 MB) and survive dropped connections. An upload stopped by closing the tab resumes when the same file is added to the same folder again.
  - Berlina **refuses an upload or copy that would leave less than 20 GB free**, counting uploads still in progress.
  - Progress shows in a **drawer at the bottom right of every page** (added 2026-12-01):
    - Closed, it is one card with the overall progress (files, percent, size, speed, time left).
    - Opened, it is a sidebar on the right with a row per file: destination, progress, speed and time left, plus Pause/Resume and Cancel. "Cancel all uploads" is in its header.
    - Copies and moves between folders show there too, with Stop.
    - Finished and cancelled items stay 5 s, then leave the list; failed ones stay until resumed or cancelled. The drawer remembers whether it was open.
  - A file being uploaded lives in `<drive>/.berlina-uploads/` and is renamed into place only when complete. An existing name is never overwritten: the upload is refused up front, or comes in as `name (2).ext` if the name was taken meanwhile.
- **Preview** pictures, video and audio the browser can play, PDFs, and text. **Edit** text files up to 2 MB (UTF-8). A save is refused if the file changed since it was opened.
- **Rename**, **new folder**, **new text file**, **copy or move** (to any folder on any drive you can write to). A move inside one drive is instant; anything else copies in the background, with progress, into `.berlina-uploads/` first.
- **Delete** moves items to `<drive>/.berlina-trash/`, where they can be restored for 30 days (then an hourly job removes them). Admins can delete for good from the trash, by typing the item's name, or empty the whole trash by typing `empty trash`.

### Photos (added 2026-12-01)

Browsing a shoot never reads the originals again after the first visit. Berlina makes small copies of each photo (`server/previews.ts`) and shows only those:
- **Which files:** JPEG, PNG, WebP, AVIF, TIFF, and the RAWs **Sony ARW** and **Fuji RAF**. HEIC isn't supported yet: sharp's libvips has no HEVC decoder.
- **Copies:** a **thumbnail** (WebP, at most 480 px, about 30 KB) for the grid and a **web copy** (JPEG, at most 2560 px, quality 82, about 1 MB) for the viewer. Both are made together the first time either is asked for, so the original is read once. The copies carry no metadata, so the web download has no GPS location.
- **RAW files:**
  - Fuji RAF and newer Sony bodies (a7R V and later) store a big JPEG inside the RAW. exiftool pulls it out in about 0.1 s.
  - Older Sony bodies (a7 III, a7R IV) store only 1616 px. Their RAW is developed at half size with LibRaw (`dcraw_emu -h`, camera white balance). Its brightness and contrast are then matched to that small camera JPEG, so the copy looks as shot.
- **Viewer:**
  - Full screen and always dark. Move with ← → or a swipe; I shows or hides details; Esc closes.
  - Details: camera, lens, ƒ/shutter/ISO/focal length, date taken, and the photo's size.
  - The next and previous photos load ahead.
  - **Download** offers **Web JPEG** (`<name> (web).jpg`, logged as `file.download-web`) or the **Original**. Anyone who can download a photo can have both.
- **Gentle on the drives:**
  - At most one photo at a time per drive (spinning disks slow down badly with parallel reads) and two in all.
  - The photo open in the viewer goes first.
  - A thumbnail nobody waits for any more (the folder was left) is skipped.
- **Cache:**
  - It lives in `previews.dir` in `berlina.yaml` (`BERLINA_PREVIEW_DIR`, created by `deploy.sh`) and is hidden in the file manager.
  - Each copy is named after its drive, path, size and modification time. An edited photo gets new copies; old ones age out.
  - When the cache passes **50 GB** (`BERLINA_PREVIEW_CACHE_BYTES`), the hourly housekeeping removes the least recently used copies (walking the cache at most every 6 hours) until it is at 90%.
  - A photo that can't be read is remembered as failed until the file changes.
  - If Extreme is unplugged, previews answer 503 and the grid shows plain icons.
  - Browsers keep a copy until the photo changes: the URL carries the file's size and time.
- **How to test it:**
  - Automatic: `previews.test.ts` runs in every build. Real camera files are included when `BERLINA_RAW_SAMPLES` names a folder of `.ARW`/`.RAF` files. Public CC0 samples are at raw.pixls.us. To use them in the production image: `docker run --rm -v <folder>:/s:ro -e BERLINA_RAW_SAMPLES=/s --entrypoint node berlina-app:0.1.0 --test server/previews.test.ts`.
  - End to end: a test account with **no groups** (it can sign in to Berlina only and opens no apps) sees one read-only folder of sample photos: Sony a7 III and a7R V ARWs, Fuji X-T3 and X-T5 RAFs, landscape and portrait JPEGs, a JPEG whose EXIF says "rotate 90°", and `broken.jpg`. Its name and where its password is kept are in `PRIVATE.md`.
  - Check these: the thumbnails fill in on the first visit and appear at once on the second; portraits stand upright and aren't squashed; `broken.jpg` shows an icon in the grid and a message in the viewer; ← → move between photos; both downloads work; nothing outside the test folder is visible.
- **Not yet:** video thumbnails, and preparing new shoots ahead of time. That will be a change-detection job that makes copies only for photos without one, not a nightly rebuild.

### Share links (added 2026-12-01)

A **share link** is a virtual folder: it holds references to files and folders (never copies), and anyone with the link can open it without a Berlina account. Code: `server/shares.ts`, `server/sharesApi.ts`, `web/src/pages/ShareLinks.tsx`, and the separate page `web/share.html` → `web/src/share/SharePage.tsx`.

- **Making one:** on **Files**, select files or folders and choose **Share link**. Give it a name, an optional message, an end date (1 day to 1 year, 1 week by default) and, optionally, a password ("Suggest one" makes an easy-to-dictate `xxxx-xxxx-xxxx`). Or add the selection to one of your existing links.
- **Who can share what:** anyone who can download an item can put it in a link. A whole drive can't be shared, only folders and files on it.
- **The link follows its owner.** Every request is checked against the owner's access *at that moment*, so a link never shows more than its owner can see. If the owner loses access to a folder, is disabled or is deleted, the link loses it too. A shared folder shows what it holds now, including later additions. It never leads outside itself: symlinks are left out, and `..` and paths through a symlink answer 404. Hidden names (passwords, keys, `.env`, …) stay hidden.
- **What visitors get** at `https://berlina.mody.es/s/<token>`:
  - the name, who shared it, the end date and the message;
  - a grid with photo thumbnails and the same photo viewer as Files (web JPEG or original);
  - folders they can open, downloads of single files, **Download this folder** (zip) and **Download everything** (one zip of the whole link, named after it).
  - The page and its API (`/api/public/share/<token>/…`) send `noindex` and `no-referrer`. The page loads none of the signed-in app.
- **Passwords:** stored as argon2id; Berlina can't show one again. A correct password unlocks that browser for 12 hours (or until the link ends) with an `__Host-bshare-<id>` cookie. Before the password, a visitor sees only who shared it (no name, no items).
  - Wrong guesses: 5 from one address lock that address out for 15 minutes; 50 in an hour from anywhere lock the link for an hour.
  - A new or removed password signs out every browser that gave the old one.
- **Share links page** (`/shares`, everyone): your links, with items, end date, how often each was opened and downloaded. Each link's page has:
  - the link, with **Copy**, **Open** and **New link…**, which replaces the secret so the old link stops working at once;
  - the items, marked when one is gone or no longer yours to share;
  - name, message and end date;
  - password (set new, remove);
  - email, with a history of who was sent the link;
  - delete.

  Admins can tick **Everyone's links** to see, change and delete anyone's. Only the owner adds items.
- **Email:** Berlina sends the link through the **same Brevo SMTP relay and sender as Authelia** (`berlina@mody.es`, the `brevo.username` / `brevo.password` files mounted read-only; `server/mail.ts`, nodemailer 10.6.0).
  - One email per address, so nobody sees the others. It is from "<owner> via Berlina", replies go to the owner, and it carries the message, the link and the end date.
  - **The password is never in the email**; it says the owner will give it separately.
  - Limits: 20 addresses at a time and 100 emails a day per person (Brevo's free plan allows 300 a day).
- **Ending:** a link stops working at the end of its last day. For 30 days after, the owner can give it a new date. Then the hourly housekeeping removes it (`sweepShares`).
- **Activity log:**
  - The owner's changes: `share.create`, `share.update`, `share.add`, `share.remove-item`, `share.new-link`, `share.email`, `share.delete`.
  - Visitors' actions, logged with the actor `share:<id>` and the owner in the details: `share.unlock` (ok or failed), `file.download`, `file.download-zip`, `file.download-web`.
- **Tests:** `shares.test.ts` covers:
  - access limits, `..` and symlinks;
  - hidden names;
  - passwords and lockouts;
  - expiry, extension and removal;
  - lost access, a disabled owner and a new link;
  - who may manage a link;
  - email contents: no password, escaped message, one address per email;
  - the page opening without a login.

### Sharing

- Admins open **Sharing** on the Files page: per folder, who **can see** it and who **can change** it. "Everyone" means `admins` and `family`; the `charlie` group never gets it. The most specific folder rule wins; a folder outside every rule is closed; folders above a shared folder show only their name.
- **Elements:** "can see" is written to Charlie's `policy.json` (backed up once as `policy.json.before-berlina`, replaced atomically, and checked the way Charlie checked it). Charlie's Elements agent, which read the same file, was removed on 2026-12-21; the file stays where it is as Berlina's Elements sharing rules. "Can change" is kept in Berlina. Charlie doesn't allow sharing the whole Elements drive, only its folders, so on the whole drive Berlina offers only "can change" (kept in Berlina; it also covers top-level folders made later). A folder's own rule still wins, so a person needs "can change" on each folder that has a rule too. Since 2026-11-26 `policy.json` names people instead of `*`: in Charlie `*` means every Charlie account, which would include Charlie-only people.
- To appear in `policy.json`, a person needs a **Charlie name** (People → Edit). It defaults to the username when `policy.json` has that name. Names in `policy.json` that no Berlina person is linked to are kept when Berlina edits a folder.
- A new person whose username already has folders in `policy.json` sees them on Elements straight away, read-only until given "can change".

### Safety

- Every path is resolved with `realpath` and must stay inside its drive. Access is checked on both the requested path and the real one, so a symlink can't lead into a closed folder. Folders and zips never follow symlinks.
- Folder rules are matched without regard to case or Unicode form (the drives are case-insensitive, and HFS+ stores names decomposed), so `javier/…` is as closed as `JAVIER/…`.
- **Hidden from everyone, admins included:** names matching `policy.json`'s `hidden_names` and `hidden_folders` (passwords, keys, `.env`, `wp-config.php`, …) on every drive, macOS housekeeping files (`.DS_Store`, `._*`, `.Spotlight-V100`, …) and Berlina's own `.berlina-*` folders. New files and folders with such names are refused.
- Downloads never run as pages: HTML, SVG and XML are always attachments, and every file response carries a `sandbox` Content-Security-Policy (PDFs get `default-src 'none'`).
- Paths in query strings are base64url, so NPM's "block common exploits" filter never trips on a file name.
- The drives must be the real virtiofs shares (`BERLINA_DRIVE_FS_TYPE`, FUSE). If a drive was unplugged when Colima started, Docker binds an empty folder on the VM disk instead, and Berlina shows the drive as not connected rather than writing into the VM.
- Free space comes from `df`. Node's `statfs` uses the Mac's 1 MB I/O size instead of the 8 KB block size on these shares, which made Movies look 128 times bigger.
- Every change is in the activity log (`file.*`, `sharing.update`): uploads, edits, new folders, renames, moves, copies, trash, restores and deletes. Downloads are logged too (not previews or video seeking).
- `.berlina-trash` and `.berlina-uploads` hold empty `.ignore` and `.ndignore` files (Jellyfin and Navidrome skip such folders) and are in `exclude_root` of Charlie's Elements scanner (`<apps.charlie_control>/elements/config.json`, backup `config.json.before-berlina-files`). Charlie's scanner holds a scan that would delete more than 2% (at least 1,000 files) until it is run with `--allow-mass-delete`, so trashing a very large Elements folder can need that.

## Bookmarks (everyone)

The **Bookmarks** page (`/bookmarks`, `server/bookmarks.ts`, `server/pageInfo.ts`) keeps each person's links, shown as cards like the Apps page.

- **Add bookmark** opens a form with URL, Title, Description and *Share with everyone in Berlina*. Once a URL is pasted, Berlina reads the page and fills an empty title and description (from `<title>` and the SEO `description` meta, with `og:`/`twitter:` as fallbacks). Whatever the person types wins. An empty title on save becomes the page title, or else the host name.
- **Who sees what:** a bookmark is private to its owner unless shared. Shared ones appear for everyone under *Shared by others*, with the owner's name. The owner edits or deletes their own (⋯ on the card). Admins can also change or delete shared ones, but never see anyone's private bookmarks. Up to 500 per person. Changes go to the activity log (`bookmark.create`, `bookmark.update`, `bookmark.delete`).
- **Favicon:** the server fetches the page's icons (best size first, then `/favicon.ico`). It turns the first readable one (PNG, JPEG, GIF, WebP, SVG or ICO) into a 64×64 PNG, stored in SQLite (`bookmarks.icon`) and served from `/api/bookmarks/<id>/icon`. No site's SVG or HTML reaches the browser, and the CSP stays `img-src 'self'`. No icon means a letter tile. A changed URL fetches a new icon.
- **Public sites only:** any signed-in person can make Berlina fetch a URL, so the fetch refuses loopback, LAN, Docker, link-local and other special addresses. It checks the address actually connected to (a DNS lookup hook, so DNS rebinding can't swap it) and checks again on every redirect. It also refuses `localhost`, `*.local`, `*.internal` and single-label names. LAN bookmarks (router, `home.local`) can still be saved, with a typed description and a letter tile. Limits: 8 s, 5 redirects, 1 MB of HTML, 512 KB per icon, 30 lookups a minute per person. The modal's lookup and the save share a 10-minute cache.
- Our own SSO-protected sites (`*.mody.cloud` behind forward-auth) are fetched without a session, so they may come back with the Authelia login title. Type a title for those.

## Single sign-on: apps (step 5)

### Charlie (charlie.mody.cloud), switched on 2026-11-26

- Charlie's login page has **Sign in with Berlina** (OpenID Connect, client `charlie`, PKCE S256, `client_secret_post`, the default of LibreChat's openid-client 6). **Since 2026-11-27 Berlina is the only way in** (`sso-charlie.sh --only-berlina`: `ALLOW_EMAIL_LOGIN=false`, `OPENID_AUTO_REDIRECT=true`, so the login page goes straight to Berlina). The Kuma relay uses an agents API key, not a password, and nothing else logs in with a password. `sandbox.mody.cloud` is the same LibreChat, so it follows the same settings. **If Berlina is down:** `sso-charlie.sh --with-password` (recreates `charlie_api`). LibreChat reads `/app/.env` as a file, so check settings there, not with `printenv`. Backup: `.env.before-only-berlina`.
- **Who gets in:** Authelia's `charlie` policy: `admins` with a second factor, `family` with a password, **everyone else refused**. This is the real gate: this LibreChat build creates a Charlie account for anyone the login service lets through, whatever `ALLOW_SOCIAL_REGISTRATION` says.
- **Linking existing accounts:** this build refuses to link a password (`provider: local`) account by email. `scripts/sso-charlie.sh` marked the two Charlie accounts with a Berlina email as `provider: openid` without an `openidId`; the first SSO login links them by email and stores Authelia's subject. Password login ignores the provider, so passwords keep working.
- On every SSO login Charlie copies the name (`OPENID_NAME_CLAIM=name`), username (`preferred_username`) and email from Berlina. Roles are untouched (no `OPENID_ADMIN_ROLE`, role sync off). Charlie's own 2FA isn't asked after an SSO login; Authelia's applies.
- Logging out of Charlie doesn't end the Berlina session: Authelia 4.39 has no `end_session_endpoint`.
- Secrets: `<control_dir>/secrets/charlie/` (client secret and LibreChat's OpenID session secret); Authelia holds only the digest. Charlie's `.env` backup: `.env.before-sso`.
- **Undo:** `bash <project_dir>/scripts/sso-charlie.sh --undo` (restores `.env.before-sso`, sets the accounts back to `local`, recreates `charlie_api`).
- Charlie's `.env` is a single-file bind mount: edit it in place (not with a rename) and recreate `charlie_api`.

### Immich (photos.mody.cloud), switched on 2026-11-27

- Immich's login page has **Sign in with Berlina** (Immich 3.2.4 OAuth, client `immich`, PKCE S256 which Immich 3 always uses, `client_secret_post`). **Since 2026-11-27 Berlina is the only way in** (`sso-immich.sh --only-berlina`): password login off and auto-launch on, so the login page goes straight to Berlina; the phone app uses its Berlina button. **If Berlina is down:** `docker exec immich_server immich-admin enable-password-login`, then the form is at `https://photos.mody.cloud/auth/login?autoLaunch=0` (or `sso-immich.sh --with-password`).
- **Who gets in:** two gates. Authelia's `immich` policy lets in `admins` (second factor) and `family` (password) only, never the `charlie` group. Immich's **auto-register is off**, so only people who already have an Immich account get in: Immich links the login to the account with the same email on the first SSO login. Someone new needs an Immich account with their Berlina email first (Immich → Administration → Users).
- Roles are untouched: Authelia sends no `immich_role` claim, so each person keeps their Immich admin or user role.
- **Phone app:** after entering `https://photos.mody.cloud`, the app shows **Sign in with Berlina**; it opens the browser and returns through `app.immich:///oauth-callback`, which Authelia accepts directly (no mobile redirect override).
- Redirect URIs: `/auth/login` (web), `/user-settings` (Account settings → link or unlink OAuth), `app.immich:///oauth-callback`.
- Logging out of Immich doesn't end the Berlina session (Authelia 4.39 has no `end_session_endpoint`).
- `scripts/sso-immich.sh` sets this through Immich's own API (no restart). To call it, it adds a temporary admin API key directly to Immich's database and deletes it when the script ends; the key and the client secret are never printed. Secret: `<control_dir>/secrets/immich/`; Authelia holds only the digest.
- **Undo:** `bash <project_dir>/scripts/sso-immich.sh --undo` (OAuth off, password login on).
- Verified 2026-11-27: the button and the phone app's request carry `client_id=immich` and Authelia accepts both; a foreign redirect is refused (`invalid_request`). **Still to try in a private window and on a phone, as each person.**

### Jellyfin (video.mody.cloud, stream.phycticio.com), switched on 2026-11-27

- Jellyfin.app 10.10.7 has the **SSO-Auth plugin by 9p4, 3.5.2.4** (the last build for 10.9/10.10; zip checksum pinned) with the OpenID provider `berlina` (client `jellyfin`, PKCE S256, `client_secret_post`). Its settings are in `<apps.jellyfin_data>/plugins/configurations/SSO-Auth.xml` (that file holds the client secret).
- The login page has a **Sign in with Berlina** button under the form (Dashboard → Branding → login disclaimer, linking to `/sso/OID/start/berlina`; backup `config/branding.xml.before-sso`). It works on both hostnames.
- **Who gets in:** Authelia's `jellyfin` policy (`admins` with a second factor, `family` and `jellyfin` with a password, nobody else), and the plugin checks the `groups` claim again (`admins`, `family`, `jellyfin`).
- **Accounts:** the login is matched by **username** (`preferred_username`) to the Jellyfin account with the same name; someone with no Jellyfin account gets a new one (Jellyfin's defaults for new users) on the first SSO login. ⚠️ The plugin **creates** a Jellyfin account for a Berlina admin or family person who has none (it has no "don't register" switch).
- Nothing else about the accounts changes: role sync is off (admin and library permissions untouched), and accounts keep Jellyfin's own password provider, so **TV and phone apps keep using the password or Quick Connect**. The other Jellyfin users have no Berlina Jellyfin access and log in with passwords as before. The plugin sets Live TV on every SSO login: access for everyone, management only for `admins` and `family` (there are no tuners, so it changes nothing visible).
- The plugin keeps a login state for about a minute: a very slow login (for example, setting up 2FA in the middle) can fail with "Try logging in again".
- `SchemeOverride: https` because Jellyfin sees plain http from NPM.
- `scripts/sso-jellyfin.sh` installs the plugin, restarts Jellyfin once through Charlie's `jellyfin-control` job (it refuses while something is playing, unless `--force`), and sets the provider and the button through Jellyfin's API with a temporary API key added to `jellyfin.db` and removed at the end. Re-running keeps the account links. Secret: `<control_dir>/secrets/jellyfin/`.
- **Undo:** `bash <project_dir>/scripts/sso-jellyfin.sh --undo` (removes the provider and the button; the plugin stays installed, unused).
- Verified 2026-11-27: the plugin loaded after a 36 s restart; on both hostnames the button leads to Authelia with `client_id=jellyfin`, PKCE S256 and that hostname's callback, and Authelia accepts it. **Still to try in a private window, as each person.**

### Navidrome (music.mody.cloud only), switched on 2026-11-27

- Navidrome 0.64.2 has no OIDC, so **NPM asks Authelia first** (forward-auth, `/api/authz/auth-request`) and passes the user to Navidrome in the `Remote-User` header (`ND_EXTAUTH_*`). Navidrome creates an account on the first login of a name it doesn't know.
- **Who gets in (web):** Authelia's access-control rules for `music.mody.cloud`: `admins` with a second factor, `family` and `navidrome` (music-only group) with a password.
- **Why a forged header can't work:** Navidrome trusts `Remote-User` only from `10.253.53.2/32`, NPM's address on the Docker network `navidrome_auth` (internal, `10.253.53.0/29`, only `proxy_app` = .2 and Navidrome = .3). Port 4533 (open to the LAN through Colima) and `host.docker.internal` arrive from other addresses, so the header is ignored there. On `music.mody.cloud` NPM always overwrites the header: Authelia's user for the web UI, empty for `/rest/` and `/share/`.
- **Phone apps (Subsonic, `/rest/`) can't use the Berlina login**: they use each person's Navidrome username and password, at `https://music.mody.cloud`. **Public share links** (`/share/`) need no login.
- **Music app passwords (since 2026-12-04):** Account → **Music apps** (groups `admins`, `family`, `navidrome`).
  - It makes a new random password, easy to type: five groups of four, without look-alike characters.
  - Berlina sets it in Navidrome and shows it once. Berlina never stores it, and the activity log records only `music.password-new`.
  - Admins can make one for someone on the People page; that is a risky action, so it may ask them to confirm first.
  - Disabling someone replaces theirs with one nobody knows (`music.password-lock`).
  - Berlina reaches Navidrome's own API at `host.docker.internal:4533` as the Navidrome admin account **`berlina`**. Its password is in `<control_dir>/secrets/navidrome/berlina-admin.password`, a folder mounted read-only at `/run/secrets/navidrome`.
  - `scripts/navidrome-app-passwords.sh` sets that up once. Navidrome's CLI only reads a password from a terminal, so the script gives it one with `script`. `--new-password` replaces it; `--undo` removes the account and the file.
  - Navidrome accounts are matched by the Berlina username. An account Navidrome doesn't have yet is created.
- **music.phycticio.com** was removed on 2026-12-21 (it only redirected to `music.mody.cloud`; old share links and apps still on it stop working). `ND_BASEURL` is `https://music.mody.cloud`.
- The account `javotroya` was renamed **`javo`** (its Berlina name); playlists, favourites and password stay.
- Logging out of Navidrome goes to `https://auth.mody.cloud/logout` (ends the Berlina login on `mody.cloud`).
- NPM's `compose.yml` (`<apps.npm>`, backup `compose.yml.before-berlina-navidrome`) lists `navidrome_auth` with the fixed address, so NPM keeps it after a recreate. The network is `external`: it must exist (`docker network ls`).
- `scripts/sso-navidrome.sh` does all of it (backups `.before-sso` of Navidrome's `compose.yml`, `.env` and `navidrome.db`). **Undo:** `bash <project_dir>/scripts/sso-navidrome.sh --undo`.
- Verified 2026-11-27: the web UI sends to `auth.mody.cloud`; a forged `Remote-User` through `/rest` and on port 4533 is refused; the header from NPM's address works; `/share/` skips the login; `music.phycticio.com` redirects. **Still to try in a private window, as each person.**
- **Database (since 2026-12-04):** `navidrome.db` broke twice, on 2026-11-30 and 2026-12-03, with "database disk image is malformed" and a restart loop. Both times it was the page holding the `library` row, which Navidrome rewrites at every start and scan. SQLite in WAL mode was running on `./data`, a macOS folder that reaches the VM through virtiofs.
  - `scripts/fix-navidrome-db.sh` repaired it with `.recover`. It restores the `library` row from the newest sound copy if the repair loses it.
  - The database now lives in the Docker volume **`navidrome_db`** (`/db`).
  - Navidrome takes a copy every night at 04:00 into `<apps.navidrome>/backup` and keeps 7.
  - The path and the backups are set in `<apps.navidrome>/navidrome.toml` (`ND_CONFIGFILE`). **Navidrome 0.64 ignores `ND_DBPATH` in the environment**: it silently made a new, empty database in `/data` instead.
  - Artwork, cache and plugins stay in `./data`.
  - The broken files are in `corrupt-20261130/` and `corrupt-20261204/`.
  - The crontab line that force-recreated Navidrome every 30 minutes is gone (backup `crontab.before-dbvolume`).
  - Restore a copy: stop Navidrome, then `docker run --rm --user 0 -v navidrome_db:/db -v <apps.navidrome>/backup:/b:ro --entrypoint cp deluan/navidrome:latest /b/<file> /db/navidrome.db`. Remove `/db/navidrome.db-wal` and `-shm` first, then start it.
  - Undo the move: `fix-navidrome-db.sh --undo`.
- The account `javotroya` is `javo` since 2026-11-27. Phone apps still set to the old name get "Wrong username or password".
- Verified 2026-11-26: the button sends `client_id=charlie`, PKCE S256 and the right callback; Authelia accepts it and rejects foreign callbacks. Tried in the browser by an admin and a family member on 2026-11-27.

### Uptime Kuma (monitor.mody.cloud), switched on 2026-11-27

- **Only Berlina's login:** NPM asks Authelia first (forward-auth). Authelia lets in `admins` only, with a second factor. Kuma's own login is **off** (`disableAuth`), so whoever reaches Kuma is its admin; `trustProxy` is on, so Kuma logs the real client IP from NPM.
- **Public, no login, from anywhere** (the old IP allowlist is gone): status pages (`/status/…`, `/api/status-page/…`), badges (`/api/badge/…`), push URLs (`/api/push/…`), `/assets` and `/upload`, and the icons and `manifest.json`. Everything else, including `socket.io` (Kuma's admin channel), `/metrics` and `/api/entry-page`, goes to `auth.mody.cloud`.
- **Why nobody can skip the login:** Kuma has no published port and left `proxy_default` (the WordPress containers' network). It is on three networks only:
  - `kuma_auth`: internal, `10.253.54.0/29`, only NPM (.2) and Kuma (.3). NPM forwards to `10.253.54.3:3001`.
  - `uptime-kuma_default`: Kuma alone, fixed subnet `10.253.55.0/28`, to go out to the sites it checks.
  - `charlie_alerts`: internal, shared with `charlie_kuma_relay` (Jellyfin DOWN → Charlie agent), unchanged.
- **mody.cloud's backup** used to push to `http://uptime_kuma:3001/api/push/…`; it now uses `https://monitor.mody.cloud/api/push/…` (same token; `<apps.mody_cloud>/.env`, backup `.env.before-berlina-kuma`). The `backup` container was recreated and `ofelia` restarted.
- The **Music** monitor checks `https://music.mody.cloud/rest/ping.view` (Subsonic ping, no login) instead of `music.phycticio.com`.
- NPM's `compose.yml` (`<apps.npm>`, backup `compose.yml.before-berlina-kuma`) lists `kuma_auth` with the fixed address. Kuma's `compose.yml` backup is `compose.yml.before-sso`; NPM's old host settings are in `<control_dir>/backups/npm-host-monitor.json`.
- `scripts/sso-kuma.sh` does all of it. **Undo:** `bash <project_dir>/scripts/sso-kuma.sh --undo` (Kuma's login, `proxy_default` and the IP allowlist come back).
- The first run on 2026-11-27 stopped Kuma at 14:50 and could not start it again, because Docker's address pools are full (see Gotchas). Kuma was down until about 16:41, when the fixed script ran.
- Verified 2026-11-27: the dashboard, `socket.io`, `/metrics` and `/api/entry-page` redirect to `auth.mody.cloud`. The `hosting` and `internal` status pages, a badge and the icons answer 200, and a push URL reaches Kuma (404 for an unknown token). Kuma is unreachable by name or IP from `mody_cloud_backup`, `phycticio_server` and the Mac host. The backup container reaches `monitor.mody.cloud`, Charlie's relay still resolves `uptime_kuma`, and all 21 monitors are up. **Still to try in a browser** as javo, with the second factor.

### Nginx Proxy Manager admin (npm.mody.cloud), switched on 2026-11-27

- **Two logins:** NPM asks Authelia first (forward-auth, `admins` only, second factor) on every path, including NPM's login API (`POST /api/tokens`), so nobody outside can try NPM passwords. NPM's own login comes after, unchanged.
- **Port 81 (NPM's admin and API) is on 127.0.0.1 only** (`'127.0.0.1:81:81'` in `<apps.npm>/compose.yml`, backup `compose.yml.before-berlina-npm`). Before, anyone on the home Wi-Fi reached NPM's login at `http://192.168.1.120:81`. Still works: scripts on the Mac (`127.0.0.1:81`, e.g. Berlina's `scripts/*.sh`), containers via `host.docker.internal:81` (`mody_cloud_app`'s `NPM_API_URL`), and Kuma at `10.253.54.2:81` over `kuma_auth`. Colima's forwarder (`limactl`) may still list `*:81`, but it resets every non-loopback connection.
- Kuma's **Nginx Proxy Manager** monitor checks `http://10.253.54.2:81/api/` (NPM's health endpoint) instead of `https://npm.mody.cloud`, which now ends on Berlina's login page.
- `scripts/sso-npm.sh` does all of it. It stops Kuma while NPM is recreated (its monitors have no retries, so a few seconds without NPM would mark every site DOWN and wake Charlie's Jellyfin alert agent). NPM's old host settings are in `<control_dir>/backups/npm-host-npm.json`. **Undo:** `bash <project_dir>/scripts/sso-npm.sh --undo`.
- Verified 2026-11-27: `/`, `/login`, `/api/`, `/api/nginx/proxy-hosts` and `POST /api/tokens` redirect to `auth.mody.cloud`. Port 81 is reset from the LAN and from the Mac's own LAN address, and answers on `127.0.0.1` and `::1`. `mody_cloud_app` and Kuma reach the API. Every site answered after the recreate, and Kuma logged no DOWN. **Still to try in a browser** as javo.

### Akaunting (crm.mody.es), switched on 2026-11-27

- **Two logins:** NPM asks Authelia first (forward-auth, `admins` only, second factor, portal `auth.mody.es`) on every path, then Akaunting's own login. **Nothing is exempt**: Charlie's Akaunting MCP (`charlie_akaunting_mcp`) talks to `http://host.docker.internal:8080` with `Host: crm.mody.es`, never through NPM, and the NPM logs since October showed no customer portal, signed-invoice or API use from outside (only scanners).
- **Port 8080 is on 127.0.0.1 only** (`'127.0.0.1:8080:80'` in `<apps.akaunting>/compose.yml`, backup `compose.yml.before-berlina-akaunting`). Before, anyone on the home Wi-Fi reached Akaunting without Berlina. NPM and the MCP still reach it at `host.docker.internal:8080`.
- Kuma's **Akaunting** monitor checks `http://host.docker.internal:8080/auth/login` with the headers `Host: crm.mody.es` and `X-Forwarded-Proto: https`. Akaunting answers 404 without them.
- ⚠️ **Akaunting's firewall** blocks an IP after 5 requests **without a User-Agent** (rule "agent"; tables `aknc_firewall_ips` and `aknc_firewall_logs`). Every container that goes through `host.docker.internal:8080`, the MCP included, arrives from the same address (`172.28.0.1`). When testing by hand, always send a User-Agent, or the MCP can get blocked.
- `scripts/sso-akaunting.sh` does all of it (Kuma is stopped while Akaunting is recreated). NPM's old host settings are in `<control_dir>/backups/npm-host-crm.json`. **Undo:** `bash <project_dir>/scripts/sso-akaunting.sh --undo`.
- Verified 2026-11-27: `/`, `/auth/login` (GET and POST), `/1/banking/…`, `/api/…`, `/livewire/…` and `/1/signed/…` redirect to `auth.mody.es`. Port 8080 doesn't answer from the LAN. The MCP container and Kuma reach Akaunting, and Kuma logged no DOWN. **Still to try in a browser** as javo.

### Converter (converter.mody.es), added 2026-11-30

The Beatport / YouTube playlist → YouTube Music review page from the `scrapper` project (its own repo, ticket `tickets/beatport-youtube-matcher.md`). It is the first app with **per-user read and write permissions**:

| Group | Can |
|---|---|
| `converter-read` | Open the page and see playlists, matches and picks (GET/HEAD only); save MP3s already on the server |
| `converter-write` | Also import playlists, run matching, change picks, edit tags and download |
| `admins` | Everything, with a second factor |

- Enforced twice: Authelia's rules for `converter.mody.es` allow `converter-read` only for GET/HEAD/OPTIONS, so its writes fall through to the deny; and the app checks `Remote-Groups`, which NPM always sets from Authelia's answer.
- The app trusts those headers only from NPM's address on the internal network `converter_auth` (`10.253.56.0/29`: NPM .2, app .3). It has no published port. Its own outbound network is `10.253.57.0/28`.
- Grant per person on **People** (tick `converter-read` or `converter-write`) or with `cli.ts set-groups <user> family,converter-write`.
- Setup and undo: `scrapper/deploy/setup-proxy.sh [--undo]` on the server (network and NPM host); `scrapper/deploy/deploy.sh` from the Mac (container `converter_app`, project folder `<converter project folder>`).
- **Uses Berlina's shell** (since 2026-12-01): the same sidebar, drawer, theme and fonts, with Converter nested under Apps. Its links go to berlina.mody.es, and Log out goes to Authelia's logout like Berlina's. Because of that, the Apps page opens it **in the same tab** (`sameTab: true` in `app/server/apps.ts`); every other app opens a new tab. It's a copy, not shared code, so after changing Berlina's look or navigation, update the converter too:
  - `ROUTES` in `app/web/src/App.tsx` → `BERLINA_NAV` in `scrapper/webapp/static/app.js`;
  - the `:root` tokens and the "Sidebar layout" section of `app/web/src/styles.css` → `scrapper/webapp/static/app.css`.
  - NPM passes `Remote-Name` too, for the name shown under the sidebar.

## Money (phase 8, installed 2026-12-03)

Ghostfolio (funds) and Firefly III (accounts, spending, projects) for the household. The design and the steps still to
do are in [PLAN-money.md](PLAN-money.md).

| | |
|---|---|
| Sites | `investments.mody.es` (Ghostfolio, NPM host #31) and `money.mody.es` (Firefly III, #32), certificate #11 |
| Who | `admins` and `money-write`, always with a second factor (Authelia). That one login opens both apps, each as its one shared household account. |
| Stack | Compose project `money` in `<project_dir>/money`: `money_postgres` (both databases), `money_redis`, `money_ghostfolio` (`127.0.0.1:8430`), `money_firefly` (no port) behind `money_gate` (`127.0.0.1:8431`), `money_cron`, and `money_importer` (`127.0.0.1:8432`, only with `--profile import`) |
| Networks | Fixed subnets `10.253.60.0/28` (backend, no internet) and `10.253.61.0/28`: Docker's automatic address pools are used up on this server |
| Secrets | `<control_dir>/secrets/money/`: `postgres.env`, `ghostfolio.env`, `firefly.env`, `valkey.conf`, `gate.env` (the gate's secret and the household Firefly account), `ghostfolio-security.token` (the household Ghostfolio login). Created once by `scripts/money-up.sh`; the token by hand. |
| Backups | `money_cron` dumps both databases at 03:45 to `<control_dir>/backups/money/` (14 kept, mode 600). Firefly's own cron runs at 03:15. |
| Monitors | Kuma "Ghostfolio" (`:8430/api/v1/health`) and "Firefly III" (`:8431/health`), copies of the Akaunting monitor |

- **Start or update:** `bash <project_dir>/scripts/money-up.sh` on the server (after `scripts/deploy.sh` copied the files). It checks health, that the ports answer on 127.0.0.1 only, and makes a test dump.
- **NPM hosts and monitors:** `bash <project_dir>/scripts/money-setup.sh` (`--undo` removes them). Authelia's rule for both hosts must be deployed first (restart Authelia after deploying a change to `authelia/configuration.yml`).
- **One login (since 2026-12-03).** After Authelia:
  - **Firefly** trusts the `Remote-User` header (`remote_user_guard`). Its port is reachable from every container, so Firefly has no port of its own: `money_gate` (nginx, `money/gate/`) sits in front on `:8431` and adds `Remote-User` (the household account, from `gate.env`) only when the request carries the gate's secret, which NPM sends after Authelia. A made-up header gets the login redirect; `money-up.sh` checks that. The API still needs a token.
  - **Ghostfolio:** `https://investments.mody.es/` serves a small page that asks `/berlina-sso/token` (behind Authelia, and only with the `X-Berlina-SSO` header) for a session. NPM swaps the household security token for it server side and the page stores it where Ghostfolio keeps its own (`auth-token`). If a Ghostfolio update renames that, its own sign-in page comes back (paste the security token) and nothing else breaks. Signing out of Ghostfolio leaves its landing page; open the site again to sign back in.
  - Both secrets are in NPM's advanced config (`scripts/money-setup.sh` writes them), next to the certificates' keys. Changing the security token or `gate.env` means running `money-setup.sh` again.
- Sign-up is off in Ghostfolio, and Firefly makes no account but the household one.
- **Importing bank files:** `docker compose --profile import up -d importer` in `<project_dir>/money`, then `ssh -L 8432:127.0.0.1:8432 home.local` and open `http://localhost:8432`. Stop it again afterwards (`docker compose stop importer`).
- **Memory:** about 600 MB in all. Ghostfolio needs its 1 GB limit (Node's heap is set to 640 MB).
- **From Akaunting (2026-12-03):** the household ledger (2 years: 9 accounts, 3,105 entries, 80 transfers) was copied into Firefly with `scripts/money-migrate-akaunting.py` (`plan`, `run`, `verify`). Akaunting is only read and stays as it is until the household has moved over. A second `run` on 2026-12-03 brought 61 newer entries.
  - **Charlie's agent** works on Firefly since 2026-12-03 ("Money", `charlie_money_mcp`, Firefly token `charlie-money-agent`; see Charlie's `agents/money.md`). Firefly has two personal access tokens now: `migracion-akaunting` (revoke it when Akaunting is retired) and `charlie-money-agent`.
  - 133 Akaunting categories became 27. Projects became tags (one per project). Every copied entry has the tag `akaunting`, and its notes keep the original category. The mapping is private: `<control_dir>/money/akaunting-map.json`.
  - `verify` checked every account's balance on every day with entries: all equal.
  - `run` can be repeated: it brings over only entries added to Akaunting since, such as the ones Charlie's Akaunting agent still records. Changes to or deletions of entries already copied are not synced.
  - It uses the Firefly token `migracion-akaunting` (`<control_dir>/secrets/money/firefly-migration.token`). Revoke it in Firefly (Options → Profile → OAuth) once Akaunting is retired.
  - One entry with amount 0 was skipped (Firefly refuses it; it changes no balance).

## Server page (admins)

The launchd job `es.mody.berlina.host-status` runs every 5 minutes and at load. It runs `/usr/bin/python3 -I <control_dir>/bin/host-status.py`, from the source `local/host-status.py`, and logs to `<control_dir>/logs/host-status.log`.
- It is read-only. It writes `<control_dir>/status/host.json`, which Berlina mounts read-only at `/host-status`. No port is opened on the Mac.
- It collects:
  - every mounted drive (`statvfs` and `diskutil`: size, free space, filesystem, device, SMART status, and whether Colima mounts it rw or ro);
  - expected drives that are missing (Movies, Elements, Mariana, Extreme);
  - uptime, load, memory and swap;
  - battery charge, power source, health and cycles;
  - Colima's status and size;
  - Jellyfin's status, reused from Charlie's `<apps.charlie_control>/jellyfin/status/status.json`;
  - the last exit codes of the `cloud.mody.charlie.*`, `local.*` and `es.mody.berlina.*` launchd jobs.
- Berlina adds the Colima VM disk (`statfs` on its own `/data` volume) and turns everything into alerts:
  - drive missing; drive ≥ 90% full (warning) or ≥ 95% (problem); SMART status other than Verified or Not Supported;
  - VM disk ≥ 85%; Colima not running; the Mac running on battery;
  - Jellyfin down; a job whose last exit was non-zero;
  - status older than 15 minutes.
- `scripts/install-host-jobs.sh` (called by `deploy.sh`) copies `local/*.py` to `<control_dir>/bin` and reloads a job only when its plist changed.
- Known limit: Berlina runs in Colima on the Extreme SSD. If that SSD is missing after a reboot, Berlina is down too, so it can't show that alert.

## Operations

```sh
# from this Mac: copy, build (runs type checks + tests) and restart
bash scripts/deploy.sh

# on the server
ssh <server.ssh>
cd <project_dir>
export PATH=/Applications/Docker.app/Contents/Resources/bin:$PATH
docker compose ps
docker compose logs -f authelia
```

| Script (run on the server) | What it does |
|---|---|
| `scripts/gen-secrets.sh` | Creates the secrets once. It never overwrites one that exists. |
| `scripts/create-admin.sh` | Creates the first admin, or sets the password of an existing user. Interactive. |
| `scripts/show-code.sh` | Prints the latest one-time code (who it's for, how old it is, the code). No links. |
| `scripts/npm-setup.sh` | Creates or updates the NPM hosts. Reads the NPM login from `<control_dir>/secrets/npm/credentials.json`. |

CLI inside the container, for emergencies (passwords come only from `BERLINA_NEW_PASSWORD`):

```sh
docker compose exec -T app node --disable-warning=ExperimentalWarning server/cli.ts list-users </dev/null
```

### Colima mounts (changed on 2026-11-26)

Docker runs in Colima, so every folder in `berlina.yaml` (each drive's `path`, `server.control_dir`, `previews.dir`) must also be shared with the Colima VM in Colima's own `colima.yaml`: writable for a drive with `writable: true`, and at least read-only for the others. Adding a drive therefore means changing both files, then restarting Colima. The change of 2026-11-26 (two drives made writable, one added read-only) is backed up as `colima.yaml.before-berlina-files`.

Containers keep their own `:ro` flags: Navidrome, and Charlie's Elements services, still mount these drives read-only.

At login, the `local.colima` job runs Colima's start script. Since 2026-11-26 it waits for **every drive** (and for Charlie's `compose.yml` on the SSD) for up to 10 minutes in total, then starts Colima anyway and logs which ones are missing. Backup: `colima-start-when-mounted.zsh.before-berlina-files`. `COLIMA_WAIT_DRY_RUN=1` checks without starting anything.

**To restart Colima:**
1. `colima stop`
2. `launchctl kickstart -k gui/$(id -u)/local.colima` (the `-k` matters: the old `colima start -f` process survives the stop)

**Changing an existing mount's `writable:` flag** needs `colima ssh -- sudo mount -o remount,rw /Volumes/<X> </dev/null` once after that first boot.

### Gotchas

- **Deleting big folders (2026-11-27).** Emptying a trash that held whole TV series and a Mac backup took about 8 minutes over virtiofs. It used to run inside the request: the page seemed to hang, and Node's 4 libuv threads were all busy deleting, so Docker metrics and other file work stalled too. Now "delete for good" and "empty trash" answer at once, a background worker runs `rm -rf` in a child process one item at a time, and the trash dialog shows the progress. The audit log records `file.delete-finished` when it ends. `UV_THREADPOOL_SIZE=16` in `compose.yaml` adds more headroom.
- **phycticio.com (no www), fixed 2026-11-27** (`scripts/fix-phycticio.sh`, undo `--undo`): it gave Cloudflare 526 because mody.cloud's `ProxyManager::add()` (mu-plugin `mody-domains`) had put a www-only certificate (#32) on NPM host #25, which also holds the bare domain, replacing #26 (both names, DNS challenge, renewed by NPM). Host #25 has #26 again, and its advanced config redirects `phycticio.com` to `www.phycticio.com` (WordPress maps only www). Same script: `manage.phycticio.com` (host #1), a second way into NPM's admin without the Berlina login, now only redirects to `npm.mody.cloud`.
- Authelia **refuses to start with no users**. On a fresh install, run `create-admin.sh` right after the first `docker compose up -d`.
- **Docker's automatic address pools are full** (34 networks: 172.17–31.0.0/16 and 192.168.16–240.0/20). A new compose project whose network has no `subnet` fails with "all predefined address pools have been fully subnetted". Give new networks a fixed subnet under `10.253.x.0` (in use: 53, 54, 55, 56 and 57 for the converter), or add `default-address-pools` to Colima's Docker config.
- `docker compose exec -T` reads stdin. Inside `ssh … bash -s <<EOF` scripts, add `</dev/null`, or it swallows the rest of the script.
- Authelia runs as uid 1000 (the same as the app), so it can read the users file. `deploy.sh` chowns its volumes (`authelia_data`, `authelia_notify`) to 1000 on every deploy.
- The Authelia config goes through a template filter. **Never put double curly braces in a comment there.**
- **Email: Brevo SMTP relay (since 2026-11-30).** Authelia sends the identity-verification emails (needed to register a one-time-code app or a passkey) through `smtp-relay.brevo.com:587` as `Berlina <berlina@mody.es>`. The login and key are files in `<control_dir>/secrets/authelia/` (`brevo.username`, `brevo.password`), read with the template filter. Since 2026-12-01 Berlina itself mounts the same two files read-only to email share links (see Share links).
  - Before that, Authelia wrote each code to `/config/notify/notification.txt` (volume `berlina_authelia_notify`, which Berlina mounts read-only). The volume and **People → Two-factor setup codes** remain, but new codes now go by email, so the page shows only the last code written before the switch. `scripts/show-code.sh` likewise.

### Verified on 2026-11-26 (files)

Through Cloudflare, with a temporary admin session (deleted afterwards):
- a 120 MB upload to Movies in 50 MB chunks, with one chunk cut off after 4 s: the 16 MB that arrived were kept, the upload resumed from that offset, and the stored file's SHA-256 matched;
- a 180 GB upload to Movies (191 GB free) was refused with 507;
- range downloads return the right bytes, directly and through Cloudflare;
- trash, a wrong typed name (400) and delete for good;
- free space matches `df` on the Mac for all four drives.

Not yet tried by a person in a browser: drag and drop, folder upload, the editor, and Sharing.

### Verified on 2026-11-26 (login)

A throwaway user went through the full flow over the public URLs:
- `/auth/login` → Authelia → first factor (by email) → callback → `/api/me`, all through Cloudflare;
- a non-admin gets 403 on `/api/users`, and logging out without the CSRF token gets 403;
- the login appears in the activity log.

Also verified on 2026-11-26:
- the rendered Authelia config had no SMTP settings (true until the Brevo switch on 2026-11-30);
- a one-time code a throwaway user asked for was read by Berlina's code;
- the app can't write to the notify volume, and can't see Authelia's database.