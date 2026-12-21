# Berlina: plan

Berlina is a single web app at **https://berlina.mody.es** for managing the home server. It shows containers, images, drives and files, and it is the single sign-on (SSO) for the home apps.

Written on 2026-11-25 from the live server state.

## Decisions taken

| Topic | Decision |
|---|---|
| SSO engine | **Authelia** runs inside Berlina's compose project and handles OIDC, forward-auth, 2FA/passkeys and brute-force bans. Berlina is the portal, the app launcher and the user admin. |
| Users | The admin and family members. Family members see only the apps and drive folders they are granted. |
| Writable drives | Two external drives (now `drives` with `writable: true` in `berlina.yaml`) |
| Read-only drives | Two more (one still to be added to Colima as read-only). Both are shown in the file manager and on the drives page. |
| Email | **None, by decision (2026-11-26): nothing connects to Infomaniak or any mail provider.** Authelia writes one-time codes to a file, and admins see the latest one on Berlina's People page. The main admin's email is only their login and identity. |
| Navidrome | Keeps **music.phycticio.com** (decided 2026-11-26). The `music.mody.cloud` NPM host goes away in the Navidrome SSO step. |
| Elements access | Berlina becomes the editor of `<apps.charlie_control>/elements/policy/policy.json`, so one set of folder rules serves both Berlina and Charlie |
| Certificates | `berlina.mody.es` and `auth.mody.es` get a Let's Encrypt certificate through a Cloudflare DNS challenge. `auth.mody.cloud` uses wildcard certificate #30. `auth.phycticio.com` uses HTTP-01. |
| SSO apps | Charlie and Immich (native OIDC), Jellyfin (plugin), Navidrome (header auth), and Uptime Kuma, NPM admin and Akaunting behind a forward-auth gate |

## What the server looks like today (facts that shape the design)

- Docker runs in **Colima** (vz, virtiofs, 4 CPUs, 10 GB RAM, 80 GB disk). There are 66 containers, and NPM (`proxy_app`, 2.17.0) is the only thing listening on 80/443.
- **Colima mounts:**
  - the home folder and the SSD are writable.
  - the two drives Berlina should change are **read-only**.
  - one read-only drive is **not mounted**.
- **Jellyfin** is the macOS app (10.10.7, `127.0.0.1:8096`), not a container. It's served at video.mody.cloud and stream.phycticio.com.
- **Navidrome** 0.64.2 runs as a container on `:4533` and is served at music.mody.cloud and music.phycticio.com. It has no OIDC.
- **Charlie** (LibreChat) supports OpenID, which isn't set up yet (`OPENID_ISSUER` is empty). **Immich** (photos.mody.cloud) supports OAuth.
- Domains: `mody.es`, `mody.cloud` and `phycticio.com` all go Cloudflare → NPM. Apps live on all three domains, so a single cookie domain can't cover them.
- `smartctl` isn't installed. macOS also can't read SMART data from most **USB** drives (Movies, Elements, Mariana and Extreme are all external).
- **Movies is 95% full** (191 GB free).
- Charlie's Elements agent already has a per-person folder policy (`<apps.charlie_control>/elements/policy/policy.json`). The agent was removed on 2026-12-21; the file stays as Berlina's Elements sharing rules:

  | Folders | Who |
  |---|---|
  | one folder per person | that person |
  | shared folders | everyone |

- Charlie's conventions apply here too:
  - Containers never get the raw Docker socket or a host shell.
  - Host work is done by launchd jobs that read request files or write status files.
  - Back up a file as `<file>.before-<feature>` before changing it.

## Architecture

```mermaid
flowchart LR
  U[Browser] --> CF[Cloudflare] --> NPM[proxy_app]
  NPM -->|berlina.mody.es| B[berlina_app :8400]
  NPM -->|auth.mody.es / auth.mody.cloud / auth.phycticio.com| A[berlina_authelia :9091]
  NPM -.auth_request.-> A
  B -->|OIDC login| A
  B -->|writes users file| A
  B --> DB[(SQLite: users, grants, audit)]
  B --> SP[berlina_socket_proxy<br/>regex allowlist] --> D[(Docker in Colima)]
  B -->|ro| ST[<control_dir>/status/*.json]
  HJ[launchd es.mody.berlina.host-status] --> ST
  B -->|rw| V1[writable drives]
  NPM -->|OIDC apps| APPS[Charlie, Immich, Jellyfin]
  NPM -->|forward-auth| GATED[Navidrome web, Kuma, NPM admin, Akaunting]
```

### Containers (compose project `berlina`, at `<project_dir>`)

| Service | Container | Role |
|---|---|---|
| app | `berlina_app` | Node 22 + TypeScript (Fastify) API and a React/Vite web app in one image, on `127.0.0.1:8400` |
| authelia | `berlina_authelia` | Authelia 4.39.x: OIDC provider, forward-auth endpoint, TOTP + WebAuthn, login bans. `127.0.0.1:9091`. |
| socket-proxy | `berlina_socket_proxy` | `wollomatic/socket-proxy` with **per-method regex allowlists**, on an `internal` network that only `berlina_app` can reach |

NPM reaches both services through `host.docker.internal`, the same way it reaches Charlie.

### Why the Authelia portal gets its own hostnames

- Forward-auth cookies only work within one domain, so Authelia needs one portal per cookie domain. Authelia supports several (`session.cookies[]`):
  - `auth.mody.es`
  - `auth.mody.cloud`
  - `auth.phycticio.com` (needed for the Navidrome web UI on music.phycticio.com)
- OIDC apps don't care which domain they're on. They all use the issuer `https://auth.mody.es`.
- Putting Authelia under a path (`berlina.mody.es/auth`) is possible, but some OIDC clients handle sub-path issuers badly. Separate hostnames are safer.
- Users still start and land on berlina.mody.es. The `auth.*` pages only appear for the login step.

### Users, the source of truth

- Berlina's SQLite holds users, groups (`admins`, `family`), app grants and folder grants.
- From that, Berlina writes Authelia's `users_database.yml` with argon2id hashes. Authelia reloads it with `watch: true`.
- Authelia groups drive two things:
  - access-control rules (who can reach which app);
  - the `groups` OIDC claim (for example, admin in Immich).
- 2FA is enrolled in Authelia's portal. Enrolling needs a one-time code. No email is sent: Authelia's `filesystem` notifier writes the code, and admins see it on Berlina's People page.

## Features

### 1. Portal and SSO (berlina.mody.es home)

- Shows an app launcher with only the apps the person is granted, plus each app's health (from Uptime Kuma's API or a direct check).
- Users page (admin): create users, reset passwords, assign groups, grant apps and folders, and revoke sessions.
- Login rules:

  | Who | 2FA |
  |---|---|
  | Admins on Berlina's Docker, disk and file-write pages, NPM admin, Kuma | Required (`two_factor`) |
  | Everyone on the media apps | `one_factor` allowed, passkey recommended |

- An **audit log** records every login, container action, file write, delete and grant change, with who, when, IP and target.

### 2. Containers and images (admin)

- Containers are grouped by compose project (charlie, immich, each WordPress site, proxy, …). Each shows status, health, uptime, restart count, CPU and memory (live), ports, mounts, networks and image.
- Logs stream live over SSE (with keep-alive pings so Cloudflare doesn't cut them), with search and download.
- Actions: **start, stop, restart**, each with a confirmation.
  - Berlina warns before stopping `proxy_app`, `berlina_*` or `charlie_api`, because stopping them can lock you out.
- Images: list, size, which containers use each one, dangling and unused images; remove one, or prune unused (dry run first).
- `docker system df` and the Colima VM disk (80 GB) usage.
- **Not allowed on purpose:** exec, create, run, pull and changing compose files. The socket proxy's allowlist enforces this, so a bug in Berlina still can't create a privileged container. The proxy allows:
  - `GET` on containers, images, info, `system/df`, events, logs and stats;
  - `POST` only on `containers/{id}/(start|stop|restart)` and `images/prune`;
  - `DELETE` only on `images/{id}`.

### 3. Drives and host (admin)

- A launchd job, `es.mody.berlina.host-status`, writes JSON to `<control_dir>/status/` every 5 minutes. It collects:
  - for each `/Volumes/*`: mounted or not, size, used and free (with a warning above 90%), filesystem, device, and the `diskutil` SMART status (shown honestly as "not available over USB" when that's the case);
  - the internal disk, uptime, load, memory and swap, battery health and cycle count (it's a MacBook Air), and the Colima status;
  - the Jellyfin.app status (reusing `<apps.charlie_control>` jellyfin status if present), and the last exit codes of the `cloud.mody.charlie.*` and `local.*` launchd jobs.
- Optional: `brew install smartmontools` to get SMART data for the internal disk.
- There is no new listening port on the Mac. The container only reads the status files (mounted read-only).
- **Known limit:** Berlina lives on the Extreme SSD and in Colima. If the SSD is missing after a reboot (as on 2026-11-22), Berlina is down too and can't report it. Uptime Kuma and SSH remain the fallback.

### 4. Files

- **Roots:**
  - Movies → `/files/movies`, read-write
  - Elements → `/files/elements`, read-write
  - Mariana → `/files/mariana`, read-only
  - Extreme → `/files/extreme`, read-only
- Browse with a list or grid view, sorting, search within a folder, breadcrumbs and size.
- **Download:** streaming, with HTTP ranges (resumable). A folder downloads as a streamed zip.
- **Upload:** chunked and resumable with **tus** (tus-js-client in the browser; a small tus 1.0 server in Berlina), in 50 MB chunks. This is required because Cloudflare rejects request bodies over 100 MB. Drag and drop and folder uploads both work.
  - Berlina refuses an upload that would leave less than 20 GB free. Movies has only 191 GB free.
- **Edit:** text files up to 2 MB in a plain text editor (CodeMirror was dropped to keep the page small) (`.nfo`, `.srt`, `.lrc`, `.txt`, `.md`, `.json`, `.yml` …).
- **Preview:** images, PDF, and audio and video when the browser can play the format natively.
- **Rename, move, copy, new folder.**
- **Delete** moves items to `.berlina-trash/` at the drive root, with restore. Items are purged after 30 days. A real delete is admin-only and needs a typed confirmation.
- **Access:**
  - Folder grants per user (read or read-write), seeded from the Elements `policy.json` so family members get their own Elements folders, and nothing on Movies unless granted.
  - Secret-looking files are hidden using the patterns in the Elements `policy.json` (`hidden_names`, `hidden_folders`).
- **Safety:**
  - Every path is resolved with `realpath` and must stay inside its root, and symlinks pointing outside are refused.
  - Filenames are checked.
  - The app is non-root inside the container.
  - CSRF protection uses SameSite=Lax session cookies plus a per-session header token. (Lax rather than Strict, so links from other sites, and the return from the login page, keep you logged in.)
- **Side effects to handle:**
  - Add `.berlina-trash` to the exclusions in Jellyfin and Navidrome (an `.ignore` file). (Charlie's `elements-scan.py`, which also needed it, was removed on 2026-12-21.)
  - Optionally trigger a Jellyfin library scan after uploads to Movies.

## SSO rollout per app

Each app keeps its own login as a fallback until SSO is verified. Do one app at a time.

| App | Method | Notes |
|---|---|---|
| **Berlina** | OIDC (PKCE) | First client, proves the setup works |
| **Charlie** (charlie.mody.cloud) | LibreChat `OPENID_*` | Links existing accounts by email; keep `ALLOW_EMAIL_LOGIN=true` until verified. Configure only through `.env` and restart. Never script `/api/...` (ban rule). |
| **Immich** (photos.mody.cloud) | Native OAuth | Auto-register off, link by email. The mobile app needs the `app.immich:///oauth-callback` redirect. |
| **Jellyfin** (video.mody.cloud, stream.phycticio.com) | SSO-Auth plugin (9p4), OIDC | Install the version built for 10.10.x and add an "Sign in with Berlina" button via branding, with redirect URIs for both domains. TV and mobile apps keep using passwords or Quick Connect. |
| **Navidrome** (music.mody.cloud, music.phycticio.com) | Forward-auth + `ND_EXTAUTH_TRUSTEDSOURCES` / `ND_EXTAUTH_USERHEADER` | Exempt `/rest/` (Subsonic apps keep their passwords) and `/share/`. ⚠️ **Both** NPM hosts must run forward-auth or clear the `Remote-User` header, or anyone could send that header and log in as any user. |
| **Uptime Kuma** (monitor.mody.cloud) | Forward-auth, then turn off Kuma's own login | Exempt the public status pages, `/api/push/`, and the Charlie relay webhook path |
| **NPM admin** (npm.mody.cloud) | Forward-auth gate | NPM's own login stays, so you log in twice |
| **Akaunting** (crm.mody.es) | Forward-auth gate | Exempt `/api/` (Charlie's Akaunting MCP uses it). Akaunting's own login stays. |

Every forward-auth host gets the same NPM "Advanced" snippet (`auth_request` to `host.docker.internal:9091/api/authz/auth-request`). Berlina keeps a copy in `npm/` and a script that applies it, like Charlie's `scripts/npm-*.sh`.

## Phases

| # | Phase | Done when |
|---|---|---|
| 0 | **Prep.** **Done on 2026-11-26** (mounts changed; Colima restarted at 14:34–14:44). DNS is done (2026-11-26). Change the Colima mounts: make Movies and Elements writable, and add Mariana read-only, in a maintenance window (one Colima restart, every service down for about 2-5 min). Check the `docker context` afterwards. Test which uid owns files written through virtiofs. | The mounts are writable from a test container, and all 66 containers are healthy again |
| 1 | **Skeleton and login.** **Done on 2026-11-26.** Repo, compose, Authelia with the first two accounts, Berlina's OIDC login, 2FA, audit log, NPM hosts and certificates | You log in at berlina.mody.es with a passkey or TOTP |
| 2 | **Containers and images**, with the socket proxy allowlist | **Done on 2026-11-26.** Real stop, start and restart verified on a test container; `exec`, `create`, `kill`, `pull`, `volumes` and unversioned paths get 403 from the proxy |
| 3 | **Drives and host**, with the launchd status job | **Done on 2026-11-26.** All 5 volumes, the battery, Colima, its VM disk, Jellyfin and the launchd jobs show up, with alerts (Movies at 94.9%) |
| 4 | **Files**: browse, download, tus upload, edit, trash, grants. **Built and deployed on 2026-11-26** (see HOME-LOCAL.md → Files); a 120 MB upload through Cloudflare resumed after a cut-off chunk. Still to try in a browser. | A 2 GB upload through Cloudflare resumes after a dropped connection; Mariana can't see `JAVIER` |
| 5 | **SSO rollout**: Charlie (**switched on 2026-11-26**, tried 2026-11-27, **Berlina only since 2026-11-27**) → Immich (**switched on 2026-11-27**, **Berlina only since 2026-11-27**; to be tried as each person; see README) → Jellyfin (**switched on 2026-11-27**, to be tried; see README) → Navidrome (**switched on 2026-11-27**, music.mody.cloud only; see README) → Kuma (**switched on 2026-11-27**, Berlina login only, Kuma's own login off; see README) → NPM admin (**switched on 2026-11-27**, Berlina login + NPM's own; port 81 loopback only; see README) → Akaunting (**switched on 2026-11-27**, Berlina login + Akaunting's own; port 8080 loopback only; see README) | Each app is checked in a private window as each user, and its fallback login is then turned off where possible |
| 6 | **Ops**: Kuma monitors for Berlina and Authelia, a backup of the SQLite database and Authelia's storage (add to `backup.sh`), README, and a link from Charlie | Ops checklist done |
| 7 | **Container monitoring** (Portainer / Docker Desktop read features, history, NPM access logs). Plan: [PLAN-containers.md](PLAN-containers.md) | See that plan's steps |
| 8 | **Money**: Ghostfolio (funds) and Firefly III (accounts, spending, projects) behind Berlina's login, and a Money page with charts and forecasts. Plan: [PLAN-money.md](PLAN-money.md) (written 2026-12-03) | See that plan's steps |
| 9 | **Product**: open source, installed with one script, sold as a consultancy (installation, migration, upkeep). Plan: [PLAN-product.md](PLAN-product.md) (written 2026-12-08) | See that plan's phases |

## Code and deployment

- Source: a new git repo on the Mac.
- Deploy: to `<project_dir>` on the server. Images are built there (`berlina-app:<version>`), like Charlie's MCP images.
- Layout: `app/` (API and web), `authelia/` (config template), `npm/` (snippets and scripts), `local/` (launchd job sources, deployed to `<control_dir>/bin`), and `README.md` (since 2026-12-11 `HOME-LOCAL.md`; README.md is the product's).
- SQLite databases (Berlina's and Authelia's) and the generated Authelia users file live in Docker named volumes on the Colima disk, not on the virtiofs-shared SSD.
- Secrets live in `<control_dir>/secrets/` (OIDC client secrets, the Authelia JWKS key, session and storage keys) and never go in git.
- Expected RAM: about 30 MB for Authelia, 120 MB for Berlina and 15 MB for the socket proxy.

## Decided on 2026-11-26

1. Email: no SMTP and no Infomaniak connection. One-time codes are shown to admins in Berlina. The main admin is `javo`.
2. Mariana and Extreme are shown read-only, in the file manager and for status and space.
3. Navidrome moves to one hostname.
4. Berlina becomes the editor of the Elements `policy.json`.
5. Optional, still open: a Cloudflare WAF rule limiting the admin paths, by country or IP.

## Decided on 2026-12-01

1. Share links (virtual folders of references, no account needed, optional password, end date of at most a year) are open to everyone who can download, not only admins. A link always acts with its owner's current access.
2. Share link emails go through the same Brevo SMTP relay and sender as Authelia. The secrets are SMTP-relay credentials, not a Brevo API key; the relay does the same job, so no new secret was made. The password is never emailed.
