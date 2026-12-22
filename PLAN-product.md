# Berlina as a product: open source, installed with one script

Written on 2026-12-08 from the repo as it is on that day (`4a0bc48` plus the uncommitted Bookmarks work).

## Goal

- Berlina's code is open source. The business is selling its **installation, configuration, migration and upkeep** as a consultancy, to self-employed people (autónomos) and small companies.
- The pitch: stop paying per-seat subscriptions, own your data, and have AI assistants for everyday work.
- One command installs a working Berlina on a fresh machine, with SSO and 2FA working from the first login.
- Later: a Berlina page on mody.cloud and another on phycticio.com.

### What a client gets

| Part | What it does | Status today |
|---|---|---|
| **Files** | Browse the drives (or the parts of them) you choose; share links without moving files, with password and end date; read-only drives with their health; zip downloads of several items | Built (README → Files, Share links) |
| **Office suite** | Documents, spreadsheets and presentations in the browser, on the files in Berlina | To do (phase 10) |
| **Charlie** | A customised LibreChat with assistants, plus the **market**: an agent that answers "what can replace X / do Y for me" using only the apps Berlina can install | Charlie runs on home.local; the market is new |
| **Uptime Kuma** | Monitoring of every service, alerts | Runs on home.local, set up by hand |
| **Authelia** | SSO, 2FA, passkeys, login bans | Built |
| **Server** | The whole machine: devices, drives, connected apps, background jobs | Built for macOS only |
| **Docker** | Containers, images, logs, start/stop/restart: a replacement for Docker Desktop's free features | Built |

## What ties Berlina to home.local today

Everything below must become a setting, a template or an optional module before a stranger can install Berlina.

| Coupling | Where | What it becomes |
|---|---|---|
| Domains `mody.es`, `mody.cloud`, `phycticio.com` hard-coded (≈200 places) | `authelia/configuration.yml`, `npm-setup.sh`, every `sso-*.sh`, `money/`, `compose.yaml`, defaults in `app/server/config.ts`, tests | `domain:` in `berlina.yaml`; every file that names a host is rendered from a template |
| Nginx Proxy Manager, driven through its API, with certificate numbers (`#11`, `#30`) | `npm-setup.sh`, `sso-*.sh`, `auth-theme.sh`; the app reads NPM's logs from the external volume `proxy_data` | A **Caddy** service inside Berlina's compose (automatic certificates, native `forward_auth`), plus a "bring your own proxy" mode that prints snippets (that's how home.local keeps NPM) |
| Cloudflare in front of everything (and its 100 MB body cap shaping tus chunk sizes) | Docs, `npm-setup.sh` checks | One of several exposure modes, not a requirement (see Exposure) |
| macOS host: Colima, launchd, `diskutil`, `pmset`, `/Applications/Docker.app` in `PATH`, virtiofs FUSE magic `0x65735546` | `local/host-status.py`, `install-host-jobs.sh`, `deploy.sh`, `BERLINA_DRIVE_FS_TYPE` | A **host agent** with a Linux collector (systemd timer, `lsblk`, `smartctl`, `findmnt`) and the existing macOS one; "drive not connected" becomes "path is not a mount point" on both |
| Image built on the server (`build: ./app`, `deploy.sh` rsyncs the source) | `compose.yaml`, `deploy.sh` | Prebuilt multi-arch images (amd64 + arm64), pinned by digest; `build:` only in a dev override |
| Static Authelia access rules and OIDC clients for this household's apps and groups | `authelia/configuration.yml` | Generated from the enabled modules' manifests |
| Retrofit SSO scripts that change already-running apps (temporary API keys, DB inserts) | `scripts/sso-*.sh` | Modules that install each app **with SSO already on**; the retrofit scripts move to `contrib/` |
| Household-only parts | `money/`, `fix-phycticio.sh`, `fix-navidrome-db.sh`, `money-migrate-akaunting.py`, Charlie's Elements `policy.json` coupling | Optional modules (money), `contrib/home.local/`, or the private repo |
| Brevo SMTP assumed | `compose.yaml`, Authelia notifier | Optional SMTP in the wizard; without it, Authelia's filesystem notifier and codes on the People page (Berlina already did this before 2026-11-30) |
| Docker API pinned to `v1.47` in the socket proxy | `compose.yaml` | Preflight checks the engine's supported API range (Docker 27+) |
| Docker's address pools exhausted on home.local | HOME-LOCAL.md → Gotchas | The installer sets `default-address-pools` on a fresh Docker, and Berlina's own networks use fixed subnets |
| First names and home paths in tests and docs (`mariana`, `javo`, `/Users/javo`) | tests, `PLAN*.md`, `README.md` | Neutral fixtures (`alice`, `bob`); the home.local diary moves to the private repo. No emails or LAN addresses are in the public history (checked 2026-12-08). |

## Principle

**Berlina is a tool for autonomy, not for control.** The client decides what runs, which AI provider sees their data (or none), and who can get in, the consultant included. Berlina sends nothing home: no telemetry, no licence check, no account with us.

## Decided on 2026-12-08

| # | Question | Decision |
|---|---|---|
| 1 | Domains | `berlina.mody.es` stays the owner's own Berlina (the reference install). **`berlina.mody.cloud` is the product's site**: sales, promotion and the documentation, as a site of mody.cloud's WordPress multisite. The install command lives there too (`https://berlina.mody.cloud/install.sh`, see phase 9) |
| 2 | First supported OS | **Ubuntu 24.04 LTS** (amd64 and arm64). Two pilot users test it first. Debian and macOS come later |
| 3 | Reverse proxy | **Caddy bundled**; NPM only as "bring your own proxy" (home.local) |
| 4 | Licence | **AGPL-3.0** |
| 5 | AI models | **Any provider the client wants**: an OpenAI-compatible URL, the big APIs, EU providers, local Ollama, or none. Nothing is preselected; the wizard says plainly where the conversations go for each choice |
| 6 | Who sells the consultancy | The owner's partner, as a self-employed person (autónomo). Details in `PRIVATE.md`, not in git |
| 7 | Where market leads go | **Decided 2026-12-10:** an email through the install's SMTP, with the client's consent, to `berlina@mody.cloud` (the consultancy's inbox; `MARKET_LEADS_TO` on installs the consultancy does, empty by default), plus a copy in Berlina |
| 8 | Code host and images | (recommendation, not yet confirmed) GitHub `phycticio/berlina` (already public) with a Codeberg mirror; images on GHCR |
| 9 | Apps in v1 | (recommendation, not yet confirmed) Core + Uptime Kuma + Charlie with the market; then Immich, Jellyfin, Navidrome, Firefly III, the office suite |

## Product shape

### Core (always installed)

| Service | Image | Role |
|---|---|---|
| `caddy` | `caddy` (pinned) | Ports 80/443, certificates, `forward_auth` to Authelia, access logs (JSON) that the Docker/sites pages read instead of NPM's |
| `app` | `berlina-app` | Portal, Files, Server, Docker, People, Shares, Bookmarks |
| `authelia` | `authelia/authelia` | SSO, OIDC provider, 2FA, passkeys |
| `socket-proxy` | `wollomatic/socket-proxy` | Filtered Docker API (unchanged allowlist) |

Plus the **host agent** on the machine (systemd timer on Linux, launchd on macOS), which writes `status/host.json` as today and opens no port.

### Modules

Each module is a folder: `modules/<id>/` with

- `module.yaml`: id, name, version, images pinned by digest, RAM and disk it needs, ports, which subdomain, how it signs in (`oidc`, `forward-auth`, `header`, `none`), Authelia rules and OIDC client it needs, health check, backup paths, catalog entry (below);
- `compose.yaml.tmpl`: its services, rendered with the install's settings;
- `hooks/`: `pre-install`, `post-install` (seed settings, create the admin through the app's API), `backup`, `restore`, `upgrade`.

Modules in this plan: `kuma`, `charlie` (LibreChat, MongoDB, pgvector + rag_api, SearXNG, the `catalog` MCP), then `immich`, `jellyfin`, `navidrome`, `money` (Firefly III, Ghostfolio), `office`. Installing an app **with SSO on from the start** is much simpler than what `sso-*.sh` do today (no temporary API keys, no account linking).

### One domain, subdomains

- Default layout for a base domain `example.com`: `berlina.`, `auth.`, `chat.` (Charlie), `status.` (Kuma), and one per module (`photos.`, `video.`, `music.`, …), each overridable.
- One cookie domain means one Authelia portal, which removes the three `auth.*` hosts home.local needs. Several domains stay possible as an advanced setting (home.local's case).

### Exposure (how the outside reaches the box)

The wizard asks which one; the rest of the install is the same.

| Mode | For | How |
|---|---|---|
| **Public** | A VPS, or an office with a fixed IP and ports 80/443 forwarded | Caddy gets Let's Encrypt certificates over HTTP-01. Preflight checks that the domain resolves to this machine and that port 80 is reachable from outside |
| **Tunnel** | A box behind CGNAT or a router the client can't touch | WireGuard to a small EU VPS that runs only a relay (Caddy or a TCP pass-through); certificates still live on the box. Offered as a consultancy add-on |
| **Private** | Clients who only need it at the office or over VPN | LAN or WireGuard/Tailscale only, DNS-01 certificates (if the DNS provider has an API) or Caddy's internal CA installed on each device |
| **Behind an existing proxy** | home.local, or a client with NPM/Traefik already | No Caddy; the installer prints the proxy host and forward-auth snippets to paste |

Cloudflare in front works with Public mode, but it is not the default: it is a US service (against mody.cloud's rule) and caps uploads at 100 MB per request.

## The installer

### How a person starts it

```sh
curl -fsSL https://berlina.mody.cloud/install.sh | sh
```

and, for those who want to read it first:

```sh
curl -fsSLO https://berlina.mody.cloud/install.sh && less install.sh && sh install.sh
```

`install.sh` is a short POSIX bootstrap (≈150 lines). It:

1. detects the OS and architecture and refuses unsupported ones with a clear message;
2. downloads the pinned release tarball, `SHA256SUMS` and its **minisign** signature, verifies both with the public key embedded in the script, and stops on any mismatch;
3. unpacks it to `/opt/berlina` (Linux) or `~/berlina` (macOS) and installs the `berlina` command;
4. runs `berlina install`, passing through its flags.

Everything else lives in the `berlina` command, so the same code installs, repairs and upgrades.

### `berlina install`, step by step

| Step | What happens | Stops when |
|---|---|---|
| 1. Preflight | OS, arch, CPU, RAM, free disk, time sync, ports 80/443 free (Public mode), DNS for each subdomain, outbound HTTPS, existing Docker version and its API range, whether another Berlina is here | Anything required is missing; it prints what to do and changes nothing |
| 2. Docker | Linux: Docker Engine from Docker's own apt repository, `default-address-pools`, log rotation. macOS: Homebrew, Colima (vz, virtiofs) with the drives mounted, and a login job that starts Colima after the drives mount (what `local.colima` does on home.local) | The install fails; the log says which command |
| 3. Wizard | In Spanish or English: base domain, exposure mode, admin (username, name, email, password), drives (path, name, writable or not), SMTP (optional), AI provider and key (if Charlie), modules to install. Shows the RAM and disk the chosen modules need against what the machine has | The admin cancels |
| 4. Settings | Writes `berlina.yaml` (validated against a JSON Schema) | Invalid answers (re-asks) |
| 5. Secrets | `gen-secrets.sh` generalised: one secret set per module, never overwritten, mode 600, under `<control_dir>/secrets` | — |
| 6. Render | `config.mjs` grows into the single renderer: `compose.override.yaml`, `Caddyfile`, Authelia's `configuration.yml`, each module's files (`librechat.yaml`, …) | A template leaves a placeholder unfilled |
| 7. Pull and start | Pulls images by digest, starts services in dependency order, waits for each health check | A service isn't healthy in time: prints its last log lines and stops, the rest stays up |
| 8. First admin | `cli.ts create-user --admin` with the wizard's password (through the environment, as `create-admin.sh` does) | — |
| 9. Module hooks | Each module's `post-install` (Kuma monitors for every service, Charlie's agents and the market, app admin accounts linked to the Berlina admin) | A hook fails: the module is marked failed, the core stays up |
| 10. Host agent and backups | Installs the systemd timer or launchd job; schedules the nightly backup | — |
| 11. Report | The URLs, how to enrol 2FA (passkey first), where the recovery kit is, and the next steps | — |

Every run writes `<control_dir>/logs/install-<date>.log` with secrets redacted. It never prints environment values, only their names.

### Properties the installer must have

- **Idempotent.** Running it again on a healthy install changes nothing; on a broken one it repairs (re-renders, restarts what's unhealthy). Secrets and data are never regenerated.
- **Non-interactive.** `berlina install --answers answers.yaml` gives the consultant the same result without questions, for repeatable client installs. `--plan` shows what would change without changing it.
- **Recovery kit.** At the end it writes one file the client must keep offline: the admin's recovery steps, the backup encryption key, the restore command. Without the backup key, backups are useless.
- **No surprises on shared machines.** On a machine that already runs containers, it uses only its own compose projects, networks and volumes, refuses to take ports in use, and never prunes anything it didn't create.

### Lifecycle commands

| Command | What it does |
|---|---|
| `berlina status` | Services, health, versions, free space, certificate expiry, last backup |
| `berlina update` | Downloads and verifies the next release, backs up, applies migrations, restarts, checks health, and **rolls back** to the previous images if health fails |
| `berlina backup` / `restore` | Encrypted backups with **restic**: SQLite databases (through `.backup`, not a file copy), Authelia storage, secrets, module data (Mongo dump, Postgres dump). Targets: a local disk plus an off-site one (an EU S3-compatible bucket or a second Berlina). Restore is tested in CI |
| `berlina app add/remove <id>` | Installs or removes a module (remove keeps its data unless `--purge`) |
| `berlina doctor` | The preflight again plus known gotchas (drive not mounted, address pools, clock, certificate renewals, Docker API range) |
| `berlina support-bundle` | A redacted report (versions, health, logs without secrets) the client can send the consultant |
| `berlina uninstall` | Stops and removes Berlina; data stays unless `--purge` |

## Charlie and the market

### Charlie as a module

- LibreChat pinned by digest, MongoDB, pgvector + `rag_api`, SearXNG for web search. Login through Authelia from the first start (`OPENID_*` set by the installer, local email login off), so none of `sso-charlie.sh`'s account linking is needed.
- `librechat.yaml` rendered from the provider the wizard chose. Speech-to-text only when the provider offers it.
- Starter agents that make sense for any client: a general assistant, a documents assistant (file search on their uploads), the **market**, and, for admins, a server assistant using a read-only version of the `homeserver` MCP.
- The household MCPs (money, investments, Elements, WordPress) stay out of the product for now; each can become a module later.

### The catalog: one source of truth

`catalog/apps/<id>.yaml`, one file per app Berlina can install (or will soon), used by the installer, the market agent and the website:

| Field | Example |
|---|---|
| `id`, `name`, `category` | `immich`, Immich, Photos |
| `description` (es, en) | What it is, in two lines |
| `replaces` | Google Photos, iCloud Photos, with the plan and **price per month, the date it was checked and the source** |
| `fits` / `does_not_fit` | Honest limits ("no shared editing", "mobile apps are third-party") |
| `needs` | RAM, disk, CPU/GPU, whether it needs the public internet |
| `sign_in` | `oidc` / `forward-auth` / `header` / own login |
| `mobile` | Official apps and their stores |
| `licence`, `upstream`, `maintainer_country` | AGPL-3.0, URL, Germany |
| `status` | `available`, `beta`, `planned` |
| `module` | The module that installs it |

A test fails when a price is older than six months, so the savings claims stay true.

### The market agent

- An MCP server `catalog` (read-only, no network, ships with Charlie) with tools: `search_apps(need, constraints)`, `get_app(id)`, `compare(current_tools[])`, `estimate_savings(subscriptions[])` (seats × price per month × 12 against the box, power and the support plan) and `request_install(app_ids, contact, note)`.
- Its instructions, like Charlie's other agents: facts only from tool results; **it never recommends an app that isn't in the catalog**; it says plainly when nothing fits; it states trade-offs (who maintains it, what hardware, what changes for the team); `planned` apps are offered as "coming", not as available.
- `request_install` sends the lead to the consultant (decision 7) with the client's consent shown first, and shows the client what was sent.
- Inside a client's Berlina it shows what else they could install (upsell). A public demo on the website would cost model tokens per visitor: start with a static catalog search on the site and a demo on request; revisit once there is traffic.

## Open-sourcing

- The repo is **already public** (`phycticio/berlina`, first commit 2026-12-02, after the personal data was moved to `PRIVATE.md`). The history has no emails or LAN addresses; it does have first names, `/Users/javo` paths and the home domains, in tests and docs. Replace them going forward; rewriting history isn't worth it for that.
- Split: the public repo holds the product; a **private repo** holds home.local's `berlina.yaml`, `PRIVATE.md`, the operations diary (`HOME-LOCAL.md` since 2026-12-11), `money/` until it is a module, and the retrofit scripts.
- Licence file (AGPL-3.0), `SECURITY.md` (how to report a vulnerability, a contact address), `CONTRIBUTING.md`, a changelog.
- Releases: semver tags, CI builds and tests, multi-arch images with SBOMs, a signed tarball. Nothing is deployed from a working tree any more, home.local included, once phase 3 is done.
- Before the website: check that "Berlina" is free to use as a product name in Spain and the EU (OEPM and EUIPO searches), and the domains for it.
- Third-party licences: the apps Berlina installs keep theirs (LibreChat MIT, Authelia Apache-2.0, Uptime Kuma MIT, Immich AGPL-3.0, …). Berlina installs their official images; it doesn't redistribute changed copies, so their terms are met by linking to them in the catalog.

## The consultancy (what the code must support)

The services the plan assumes, so the installer and the docs serve them:

| Service | What the client gets | Tools it relies on |
|---|---|---|
| Diagnosis | A list of their subscriptions and what each costs, a savings estimate, a proposal | The market agent, `estimate_savings`, the catalog prices |
| Hardware | A recommended box (or their own machine, or an EU VPS) sized for the chosen modules | The `needs` in the catalog, preflight |
| Installation | Berlina installed, SSO and 2FA enrolled for each person, drives mapped | `berlina install --answers` |
| Migration | Their files and photos moved from Google Drive, Dropbox, iCloud | The method from the Google Drive → Berlina migration (2026-12-05) turned into a documented procedure |
| Training | A session per team, short guides per app | The catalog's descriptions, Berlina's help pages |
| Upkeep (monthly) | Updates, backup checks, monitoring alerts to the consultant, support | `berlina update`, restic checks, Kuma alerts to the consultant, `support-bundle` |

Things that belong in the offer and the contract, to check with a gestor or lawyer (not settled here):

- If the consultant can reach client data, a data-processing agreement (RGPD art. 28) is needed, and Berlina should make that access visible: a separate admin account for the consultant, recorded in the audit log, that the client can switch off.
- Off-site backup is part of every plan; a single box with no off-site copy is not sold.
- What happens when the client stops paying for upkeep: the install keeps working, and they get the recovery kit and the docs.

## Phases

| # | Phase | Done when |
|---|---|---|
| 0 | **Decisions** above. **Done on 2026-12-08** (rows 7-9 follow the recommendation until the owner says otherwise) | Each decision has an answer |
| 1 | **Config-driven core.** **Built on 2026-12-08; deployed to home.local the same day** (branch `product`; see "Phase 1 as built" below). `berlina.yaml` gains `site`, `mail`, `proxy`, `groups`, `launcher`, `music`, `sso`, `server.platform` and `server.docker_gid`; `config.mjs` renders compose, Authelia and the scripts' settings; no hard-coded domain in `app/`, `compose.yaml`, the Authelia template or the core scripts; neutral test fixtures. home.local keeps deploying from the same code with its own `berlina.yaml` | The core has no `mody.`/`phycticio` (only the macOS launchd label is left, for phase 2/7), all tests pass, and home.local's rendered Authelia config is the same as before |
| 2 | **Linux and Caddy.** **Built and tested in an Ubuntu 24.04 VM on 2026-12-08** (branch `product`) (see "Phase 2 as built"). Caddy service and `forward_auth`; Linux host agent (systemd); a marker-file check for drives; multi-arch images in CI. Still to do: Berlina's access-log pages read NPM's logs only (Caddy's JSON logs next) | A fresh Ubuntu 24.04 VM runs the core by hand (no installer yet) with a public test domain, and every page of Berlina works there |
| 3 | **Installer core.** **Built and tested on 2026-12-08 (arm64)** (branch `product`) (see "Phase 3 as built"). Bootstrap, signature check, preflight, Docker install, wizard, answers file, secrets, render, start, first admin, host agent, report | On fresh Ubuntu 24.04 VMs (amd64 and arm64), then at the two pilot users, one command gives a Berlina you can sign in to with a second factor in under 15 minutes; running it again changes nothing. **arm64: 1 min 2 s, idempotent, 2FA sign-in works.** **amd64 and arm64 in CI (PR #2, 2026-12-08): install in 17-18 s on GitHub's runners (Docker 28 already there), rerun unchanged, 2FA sign-in OK.** |
| 4 | **Lifecycle.** **Built and tested on 2026-12-08 , branch `lifecycle` (PR #3)** (see "Phase 4 as built"). `status`, `update` with rollback, `backup`/`restore` (restic), `doctor`, `support-bundle`, `uninstall` | CI installs release N−1, writes data, updates to N, restores into a fresh VM, and the data is there. **arm64 VM: all 16 checks of `tests/install/lifecycle.sh` pass in 1 min 34 s; `lifecycle-test.yml` runs them on amd64 and arm64 (green on PR #3)** |
| 5 | **Modules: Kuma and Charlie.** **Built and tested on 2026-12-08 (arm64), branch `modules`** (see "Phase 5 as built"). Kuma with monitors for every service and alerts by email; Charlie with OIDC from the start, the chosen provider, starter agents | Both install from the wizard and from `berlina app add`, signed in through Berlina, no second login. **arm64 VM: all 27 checks of `tests/install/modules.sh` pass in 2 min 54 s; `modules-test.yml` runs them on amd64 and arm64 (green on PR #5)** |
| 6 | **Catalog and market.** **Built and tested on 2026-12-10 (CI green on amd64 and arm64; real-model eval 10/10), PR #6, deployed to home.local** (see "Phase 6 as built"). Catalog files for the v1 apps and the most-asked SaaS replacements; `catalog` MCP; market agent; leads by email | The market answers ten test questions (e.g. "we pay Dropbox Business for 8 people") with only catalog apps, correct prices and dates, and says "nothing fits" when nothing does |
| 7 | **macOS support** (Colima, launchd), from what home.local already does. **Built and tested on 2026-12-11 on this Mac (macOS 26, arm64): tests/install/macos.sh 22/22**, branch `macos` (see "Phase 7 as built") | The installer works on a clean Mac mini; home.local can move to it later |
| 8 | **Public release v0.1.0.** Licence, `SECURITY.md`, docs site, signed release, name check. **v0.1.0 published on 2026-12-11** (PR #8; see "Phase 8 as built"); the outside acceptance test is still to do | Someone outside the project installs it from the docs alone |
| 9 | **Websites.** **Changed on 2026-12-11 (owner's choice): a static site generated from this repository (`site/`), not a site of mody.cloud's multisite; live at https://berlina.mody.cloud since 2026-12-11** (Cloudflare Workers, PRs #9 and #10) (see "Phase 9 as built"). Originally: `berlina.mody.cloud`, a site of mody.cloud's WordPress multisite: what it is, the apps (generated from the catalog), a savings calculator, the documentation, the consultancy offer, a contact form; `https://berlina.mody.cloud/install.sh` redirects to the signed `install.sh` of the latest release. ~~A Berlina section on phycticio.com links to it~~ (dropped by the owner on 2026-12-11) | Both are live and the install command on them works |
| 10 | **More modules.** **Immich built and tested on 2026-12-11** (PR #12; see "Phase 10 as built"). Office suite (Collabora Online or OnlyOffice Docs; both limit concurrent editors in their free editions, check before choosing), Immich, Jellyfin, Navidrome, money | Each one: installs with SSO on, backs up and restores, has a catalog entry |
| 11 | **Connected apps** (decided with the owner on 2026-12-21). What already runs on a server, outside Berlina, described in one file each (`apps.d/<id>.yaml`), with templates for apps of one shape; Berlina publishes, protects, watches and copies them without running them. home.local is the proof of concept. Steps: **11.1 see** (format, checker, `berlina apps check`, home.local's files; **built on 2026-12-21**, see "Phase 11.1 as built"), 11.2 home page and Kuma monitors from the files (**built on 2026-12-21**, see "Phase 11.2 as built"), 11.3 Authelia's rules and clients from the files (replacing `sso:`; **built on 2026-12-21**, see "Phase 11.3 as built"; the `sso-*.sh` scripts go in 11.5), 11.4 the nightly copy (**built on 2026-12-22**, see "Phase 11.4 as built"), 11.5 Caddy instead of NPM on home.local (last, a night window, NPM stopped not deleted; **the code built on 2026-12-22**, see "Phase 11.5 as built"; home.local's switch still to do), 11.6 Charlie, Immich and Kuma on home.local move to their modules (Charlie's agents as extensions) | `berlina apps check` on home.local shows every app at level 4 and 100% of the containers known; then 5 as modules arrive |

### Phase 1 as built (2026-12-08)

- **Settings.** `berlina.yaml` (see `berlina.example.yaml`): `server.platform` (`linux` or `macos-colima`, which sets the virtiofs drive check), `server.docker_gid` (the socket proxy's group; found from `/var/run/docker.sock` when run on the server), `site` (Berlina's URL, time zone, one sign-in URL per cookie domain; the first is the OIDC issuer), `mail` (optional; without it Authelia's codes go to a file), `proxy` (`npm` or `none`), `groups`, `launcher`, `music` (optional) and `sso` (`access_rules`, `oidc_policies`, `oidc_clients`, passed to Authelia; later the modules will write these).
- **Generated files.** `config.mjs` now also writes `authelia/generated/configuration.yml` from `authelia/configuration.template.yml` (`#=NAME` markers). The old `authelia/configuration.yml` became the template. Client secrets are always `/secrets/oidc-client-<client_id>.digest`; `gen-secrets.sh` makes one per client in `sso.oidc_clients`.
- **App.** Groups are `admins`, `family` plus `BERLINA_GROUPS`; launcher apps come from `BERLINA_APPS`; music groups from `BERLINA_MUSIC_GROUPS`; the public URL and issuer are required in production; mail needs both a host and a sender.
- **Scripts.** `npm-setup.sh` and `auth-theme.sh` take their hosts from `site`, and pick certificates themselves (a wildcard for the parent domain, else one for the host, else a new HTTP-01 one) instead of fixed certificate numbers. `create-admin.sh` has no default username.
- **Checked:** the tests pass (108, as before); `docker compose config` for home.local differs only by the new variables, the internal SMTP secret paths (`/run/secrets/smtp.*`) and the Authelia file's path; home.local's generated Authelia config is the same, key for key, as the old file; Authelia 4.39.20's `validate-config` accepts both home.local's and the example's.
- **Household scripts stay where they are** (`sso-*.sh`, `fix-*.sh`, `money*`, `navidrome-app-passwords.sh`, `money/`). They were run once against home.local's apps and still name its domains. Moving them now would change paths the running money stack uses; each one goes to `contrib/home.local/` when the module that replaces it exists.
- **Deployed on home.local on 2026-12-08** (13:19): the app image rebuilt with the tests, Authelia restarted once (its configuration file moved), which signed people out of the apps behind Berlina's login but not out of Berlina. Checked afterwards: all three sign-in hosts healthy, Berlina's OIDC sign-in reaches Authelia's login page, every forward-auth app (Kuma, NPM, Akaunting, Money, Converter, Navidrome) still sends people to sign in, no errors in Authelia's or the app's logs. The files from before are in `<control_dir>/backups/before-product-20261208-1318`.

### Phase 2 as built (2026-12-08)

- **Caddy** (`proxy.type: caddy`): `config.mjs` adds a `caddy` service (ports 80/443, `caddy:2.11.1-alpine`) and writes `caddy/generated/Caddyfile`: Berlina, each sign-in host, and `proxy.routes` (other apps, behind `forward_auth` to Authelia unless `auth: false`). Caddy has network aliases for Berlina's own names, so the app reaches the sign-in service without leaving the machine (routers often can't loop back). `proxy.tls: acme` (Let's Encrypt, `proxy.email`) or `internal`: Berlina's own certificate authority, made by `gen-secrets.sh` (`<secrets>/caddy/root.crt`, 10 years), which Caddy signs with and the app trusts (`NODE_EXTRA_CA_CERTS`); people install `root.crt` on their devices.
- **Linux host agent:** `local/host-status-linux.py` (same `host.json` plus `platform: linux`), run as root by `berlina-host-status.timer` every 5 minutes with systemd hardening; it reads mounts from PID 1's view (`findmnt --task 1`, since `ProtectSystem=strict` makes everything look read-only), SMART through `smartctl`, battery from `/sys`. `install-host-jobs.sh` installs the units (with sudo). Expected drives on Linux are the `/mnt/<name>` and `/media/<user>/<name>` mount points the settings use.
- **Drives on Linux:** a drive counts as connected only when its top folder holds `.berlina-drive` (`scripts/drive-marker.sh` writes it, refusing an empty unmounted folder). On a Mac the virtiofs check stays.
- **App:** the Server page and alerts use the platform's words (no Colima, "the server"); the Jellyfin card shows only when there is a status; `lost+found` is hidden; secrets are owned by uid 1000 on Linux (`gen-secrets.sh` as root).
- **CI:** `.github/workflows/images.yml` builds `berlina-app` on native amd64 and arm64 runners (tests run in each build), pushes by digest to GHCR and joins them under one tag. Not pushed yet.
- **Tested** in a clean Ubuntu 24.04.5 VM (Lima, arm64; Docker 29.1.3 from Ubuntu's packages, socket group 111), with `example.test` names, Caddy with the internal CA, one loop-mounted drive and one missing on purpose, and a `whoami` app behind `forward_auth`: OIDC sign-in ends on Berlina; 16 admin APIs answer 200; a family user gets 403 on admin pages and on the admin-only app; the missing drive is "not connected" (503) and an alert; a folder created through Berlina belongs to uid 1000; a container restart goes through the socket proxy; screenshots of Home, Server, Files, Containers and People in headless Brave. For the test only, admins could sign in with one factor (2FA itself is unchanged from home.local).
- **Learned for phase 3:** Authelia won't start until the users file has a user, so the installer creates the first admin before starting Authelia. Lima's Ubuntu template brings containerd and nerdctl; the phase 3 test VM should be made with `--containerd none` to be a truly clean Ubuntu.

### Phase 3 as built (2026-12-08)

- **`install.sh`** (POSIX sh, at the repo root): needs root; downloads `SHA256SUMS`, `SHA256SUMS.sig` and `berlina-<version>.tar.gz` from the GitHub release (or `BERLINA_RELEASE_URL`, `file://` for tests); checks the Ed25519 signature with the public key written into it at release time (plain `openssl`, nothing to install), then the checksum; swaps `/opt/berlina` in one step, links `/usr/local/bin/berlina` and runs `berlina install`. A changed tarball or a changed `SHA256SUMS` stops it before anything is touched (tested both).
- **`bin/berlina`** (bash), in Spanish or English (`LANG`, `--lang`):
  - `install`: preflight (Ubuntu 24.04, arch, memory, disk, clock, registry, ports 80/443, Docker API range); Docker from Ubuntu's packages (`docker.io`, `docker-compose-v2`, `smartmontools`) with log rotation and a large address pool, only if Docker is missing; the wizard (domain, addresses, internet or private network, time zone, first admin, drives, optional SMTP) or `--answers FILE` (`answers.example.env`; parsed, never run); `/etc/berlina/berlina.yaml` and `answers.env` (no passwords); DNS check; image (`release.env`, or `--image-tar` for tests); `config.mjs` run inside Berlina's own image (no Node on the server); pulls; secrets; host jobs and drive markers; start in order (the app, then the first admin, then Authelia, which needs a user); a report in `/var/lib/berlina/INSTALL-REPORT.txt`. Log in `/var/lib/berlina/logs/` (passwords are read from the terminal or a file, never logged).
  - `code`: the latest one-time code Authelia wrote (without mail, that's how the admin sets up the second factor); `status`; `preflight`.
- **`scripts/release.sh VERSION IMAGE KEY OUT`**: tarball of what git knows (no settings, secrets, `PRIVATE.md`, tickets or CI files), `release.env`, `install.sh` with the version and public key, `SHA256SUMS` and its signature.
- **Tested** in a clean Ubuntu 24.04.5 VM (arm64, no Docker or containerd), with a test key and the image loaded from a file:
  - one command, non-interactive: **1 min 2 s** from nothing to four healthy containers, Docker included;
  - again: **4 s, nothing changed** (same containers, same generated files, same secrets);
  - real two-factor sign-in (the admins' policy as in production): with the password only, Berlina's sign-in stops at Authelia; `berlina code` gives the verification code; TOTP registration; second factor; Berlina's admin pages answer 200 (`tests/install/2fa.sh`). A passkey goes through the same verification code in a browser; it can't be scripted;
  - update to 0.1.1 with `install.sh`: code swapped, containers kept;
  - the interactive wizard, answered through a pseudo-terminal.
- **CI:** `install-test.yml` passed on PR #2 on amd64 and arm64 (install, unchanged rerun, 2FA sign-in); `images.yml` built both images.
- **Busy runners (2026-12-22):** some GitHub-hosted runners come with port 443 already taken (by a program shown as `outbound-proxy`), and the installer's preflight then stops, rightly. The install tests now check ports 80 and 443 first (`.github/actions/free-ports`: wait a minute, then fail at once with `RUNNER_PORT_BUSY` and who holds the port), and `rerun-busy-runner.yml` runs such failed jobs again on another runner (two reruns at most; any other failure is left alone). The preflight check itself is unchanged.
- **Not yet:** the real release key (decision: the owner makes it once, keeps the private half offline); images on GHCR (phase 2's workflow); Berlina's look on the sign-in pages with Caddy (NPM did it with `sub_filter`; Caddy needs another way); Caddy's access logs on Berlina's pages.

### Phase 4 as built (2026-12-08)

- **One snapshot for everything** (`scripts/lib/lifecycle.sh` → `snapshot_to`): Berlina's volumes (app data, Authelia's data and users file, Caddy's certificates) copied while running by `scripts/snapshot.mjs` in Berlina's image (each SQLite database through SQLite's backup API, so the copy is consistent), plus `/etc/berlina`, the secrets and `release.env`. Drives are not in it.
- **Backups** (`berlina backup`, `backup` in `berlina.yaml`; the installer always sets them up, by default in `/var/lib/berlina/backups/restic`): restic 0.18.1 in a container, a folder or `s3:https://…` (keys in `secrets/backup/s3.env`), encrypted with `secrets/backup/restic.password`. Each run: Berlina's snapshot (tag `berlina`), then each drive in `backup.drives` (tag `drive:<id>`, only when its marker is there), then `forget --prune` (7 daily, 4 weekly, 12 monthly). `berlina-backup.timer` runs it daily at `backup.time`; a failure shows on the Server page like any `berlina-*` job. The first backup runs at the end of the install.
- **Recovery kit** (`/var/lib/berlina/RECOVERY-KIT.txt`, mode 600): the repository, its password and the two commands that rebuild Berlina on a new server. The install report says to keep a copy away from the server.
- **Restore:** `berlina restore [--snapshot ID] [--with-settings]` on the same server; `install.sh --restore REPO --restore-password-file FILE [--restore-env-file S3ENV]` on a new one (settings, secrets and data from the latest snapshot; the Docker group is this machine's); `berlina restore-drive ID PATH` for a drive's files.
- **Update** (`berlina update [--version X]`): finds the latest release on GitHub, checks `SHA256SUMS` with the key already installed (`release.env` carries it), takes a snapshot to `/var/lib/berlina/pre-update`, runs the new `install.sh` (which keeps the old code in `/opt/berlina.prev`). If the new version doesn't end healthy: old code back, volumes back from the snapshot, `berlina install` of the old version; the failed release stays in `/opt/berlina.failed`.
- **`doctor`** (changes nothing): preflight, each container, Authelia's configuration (`validate-config`), certificates (Let's Encrypt: warns under 14 days; Berlina's own authority: Caddy renews its 12-hour certificates, so only an expired one is a problem), drives mounted and marked, host status fresh, last backup under 30 h, backups on the same disk (a warning), the backup timer.
- **`support-bundle`**: versions, `compose ps`, the last 300 lines of each container's log, the settings, host status, the latest install logs, doctor and the jobs' journal, with values after password/secret/token/key hidden; never the secrets folder.
- **`uninstall`** (types the server's name or `--yes`): containers and jobs off; data, settings and secrets stay unless `--purge`; the backups folder stays unless `--purge-backups`; drives are never touched.
- **Tested** (`tests/install/lifecycle.sh`, a clean arm64 VM): install 0.2.0 with the first backup and the kit → a person, a file and the admin's TOTP → update to 0.2.1 (new image, data kept) → a broken 0.2.2 rolls back by itself to 0.2.1 with the data → doctor clean, backup, a support bundle with no secret in it → `uninstall --purge` leaves nothing but the backups → `install.sh --restore` brings back settings, people and the admin's TOTP → `restore-drive` brings back a file. 16 of 16 in 1 min 34 s.
- **Not yet:** a failure that only shows after the containers start (the broken test release fails earlier, at render; the rollback is the same code path); S3 tested only by design, not against a real bucket.

### Phase 5 as built (2026-12-08)

- **A module** is a folder `modules/<id>/`: `module.mjs` (instead of the `module.yaml` and compose template planned above: the renderer is already JavaScript, so a module returns its compose services, volumes, networks, Caddy route, Authelia rules, OIDC policy and client, launcher entry, backup volumes and files from its settings, checked the same way as the rest of `berlina.yaml`) and `hooks/` (`secrets.sh`, `post-install.sh`, `backup.sh`, `restore.sh`, each optional). `berlina.yaml` gets `modules.<id>`; modules need `proxy.type caddy`. `site.language` (es/en) sets the language of what modules write for people.
- **Isolation:** each module has its own Docker network shared only with Caddy (Charlie's database is on an internal one), and Caddy has Berlina's names, and the modules', as aliases on every network, so a module reaches the sign-in service and the others by their public names, with the right certificate (`NODE_EXTRA_CA_CERTS` with Berlina's own authority).
- **Restarts when configuration changes:** Authelia, Caddy and each module container carry a label with the hash of the generated files they read, so Compose recreates them only when those change. Adding or removing an app changes Authelia's configuration, so its restart signs people out of the apps behind Berlina's login (Authelia keeps sessions in memory), not out of Berlina.
- **Uptime Kuma 2.5.13** (rootless, SQLite): behind `forward_auth` for admins with a second factor, with its own login off and `trustProxy` on; `/api/push/` stays open. `modules/kuma/setup.mjs` (Node's WebSocket speaking Socket.IO, run after every install, only adds what is missing): Kuma's account (`secrets/kuma/admin.password`, once), the email alert to `modules.kuma.alerts_to` through Berlina's mail (default for every monitor), monitors for Berlina, each sign-in address and each module, a push monitor for the nightly backup (26 h; `berlina backup` reports to it through Caddy on the machine itself).
- **Charlie: LibreChat 0.8.9 and MongoDB 8.0.38**, pinned by digest. Only "Sign in with Berlina" (`ALLOW_EMAIL_LOGIN=false`, `OPENID_AUTO_REDIRECT=true`, accounts made on the first sign-in); Authelia's `charlie` policy (admins with a second factor, `family` and the new `charlie` group with a password) is the gate. The provider from the wizard: Mistral (France, EU), OpenAI, Anthropic, any OpenAI-compatible API, Ollama (on the machine: `host.docker.internal`), or none; the wizard shows where conversations go and preselects nothing. The key is only in `secrets/charlie/ai.key`; `hooks/secrets.sh` builds `librechat.env` (Compose's `env_file`) from it and LibreChat's own secrets. Two starter assistants as model specs (Assistant, Documents), in the install's language. The database goes into Berlina's snapshots as a `mongodump` and comes back with `mongorestore` once it runs again (`install --restore`, `restore`, an update's rollback); uploads are volumes in the snapshot.
- **Commands:** the wizard asks for the apps (Kuma yes by default, Charlie no) and the provider; answers `MODULES`, `KUMA_HOST`, `CHARLIE_HOST`, `AI_PROVIDER`, `AI_MODEL`, `AI_URL`, `AI_KEY_FILE`. `berlina app list | add ID [--host --ai-provider --ai-model --ai-url --ai-key-file] | remove ID [--purge]` (asks for the provider when there's a terminal; edits `berlina.yaml` keeping its comments, `scripts/settings-edit.mjs`; a copy before). `doctor`, `status`, the support bundle and the installer's health wait cover the modules' containers and addresses.
- **Tested** (`tests/install/modules.sh`, a clean arm64 VM, 27 checks): install with Kuma from an answers file → 3 monitors, Kuma's login off → without a session Kuma sends to Berlina's sign-in; after a two-factor sign-in its page and its live connection open with no second login (`autoLogin`) → a backup gives the push monitor its heartbeat → `app add charlie` (OpenAI-compatible): healthy, the key in no setting or log, "Sign in with Berlina" ends on Charlie with an account made by OpenID, the provider's endpoint and both assistants loaded, no session gets a 401, Kuma watches Charlie → `berlina install` again changes nothing (containers, files, secrets, monitors) → backup, Charlie's accounts deleted, `restore` brings them back → `app remove charlie` keeps the data, `app add` again finds the account, `app remove kuma --purge` deletes its volume and secrets → `doctor` clean. Also by hand: the interactive `app add charlie` choosing Mistral (in Spanish), and Kuma's email alert (made once, kept in step, on all monitors).
- **Not yet:** a real conversation through a provider (no key in CI; the test checks the configuration LibreChat loaded); email alerts actually sent (no SMTP in the tests); file search over uploads (RAG: pgvector + rag_api, needs an embeddings provider), web search (SearXNG), the server assistant (read-only `homeserver` MCP); Kuma's public status pages; Berlina's `admins` as LibreChat admins (`OPENID_ADMIN_ROLE`); preflight's memory check by module (for now the wizard only says Charlie uses about 500 MB, as measured).

### Phase 6 as built (2026-12-10)

- **The catalog:** `catalog/apps/<id>.yaml` for 9 apps: available (Berlina's own files and sign-in, Uptime Kuma, Charlie) and planned (Immich, Jellyfin, Navidrome, Firefly III, Ghostfolio, an office suite still to choose), with 52 prices of the services they replace (Dropbox, Google Workspace, Microsoft 365, Google One, iCloud+, ChatGPT, Claude, Le Chat, UptimeRobot, Better Stack, Pingdom, Plex Pass, YNAB, Monarch, Sharesight, getquin, Kubera). Each price is as the vendor's page showed it from Spain on 2026-12-10: monthly and yearly billing, per person or per account, VAT included, excluded or not stated, the page and the date; nothing from memory or third-party sites. Each replacement is `full` or `partial` with what is missing (Charlie doesn't include the model; Kuma can't warn when its own server is down; Berlina has no sync client). `catalog/offer.yaml`: a mini PC (Intel N150, 16 GB, 512 GB: 299.90 €, spread over four years), 10 W on average, electricity at 0.22 €/kWh (PVPC, November 2026, before taxes: the highest of the year, so a cautious figure), the ECB's dollar rate. The upkeep plan's price is not in the repo: each install sets it.
- **Checks:** `scripts/catalog.mjs` reads and checks every field (config.mjs refuses a broken catalog); `scripts/catalog-check.mjs` also fails on a price older than 183 days, on every pull request and every Monday (`catalog-check.yml`).
- **The `catalog` MCP server lives in Berlina's app** (`app/server/market.ts`, MCP over streamable HTTP with JSON answers, hand-written like Kuma's Socket.IO), not as a separate process in Charlie: the app already has the database and the mail for the leads, and LibreChat says who is asking in two headers (`{{LIBRECHAT_USER_EMAIL}}`, `{{LIBRECHAT_USER_NAME}}`). Only Charlie reaches it, with a token (`secrets/app/market.token`); LibreChat's MCP allow-list holds only Berlina's address. Tools: `search_apps` (a need in the person's words, against names, keywords and services; a match only on descriptions doesn't count, so "1Password" or "a CRM" find nothing), `get_app`, `compare`, `estimate_savings` (catalog prices unless they say what they pay; the cheaper billing of a plan; minimum seats; dollars converted; planned apps listed apart and not counted; "which plan?" when it matters) and `request_install` (only with `consent: true`, at most 5 a day per person).
- **The Market assistant** is a third model spec in Charlie with `mcpServers: [catalog]` (the server is off the chat menu, so only this assistant uses it). Its instructions: only catalog apps, never others; prices, savings and dates only from the tools, with the date; planned apps as "coming"; say what an app doesn't do; ask before sending a request and show what was sent.
- **Leads (decision 7, decided 2026-12-10: `berlina@mody.cloud`):** emailed to `modules.charlie.market.leads_to` with the person's address as Reply-To, and kept in Berlina's database (`leads`), listed for admins under Activity → Requests, emailed or not.
- **Tested:** unit tests of the tools and the protocol (`app/server/market.test.ts`, 6 tests). `tests/install/modules.sh`, now 33 checks in 5 min 31 s on a clean arm64 VM, uses a fake OpenAI-compatible model (`tests/install/fake-ai.mjs`) so the whole path runs without a key: the catalog refuses a request without the token, LibreChat lists the catalog's 5 tools, the Market assistant sends the model its instructions and the tools, the model's `search_apps` call comes back from Berlina's catalog with Uptime Kuma, and its `request_install` leaves a request in Berlina from the signed-in person.
- **Acceptance test with real models (2026-12-10), Infomaniak AI's OpenAI-compatible API:** `tests/market/eval.mjs` asks the ten questions of `tests/market/questions.yaml` and checks apps named, tools called, "nothing fits", "coming", no app outside the catalog, nothing sent unasked, and that every euro figure in the answer came from a tool. Final run: **Qwen3.5-397B-A17B 10/10, Mistral-Small-4-119B 10/10.** Earlier runs failed 1-2 questions each: three were checker mistakes (a banned word matched inside another word, "no está disponible aún" not recognised as "coming", "~1.360" for 1.360,73), now fixed; the rest led to two changes: the rules now say to call estimate_savings when service and people are known, and that `replaces` lists the services replaced, not alternatives; estimate_savings returns a null saving (with a reason) when only coming apps replace what they pay, instead of a negative one. Answers vary run to run; Mistral Small sometimes does its own sums per plan (with figures from the tools), Qwen 3.5 follows the rules more closely: suggest a large model for the Market.
- **Email to the consultant, tested for real (2026-12-10):** a throwaway container of the deployed image on home.local, with berlina.mody.es's Brevo login, took a `request_install` over MCP; Brevo accepted the email (lead stored with `sent_ok` 1), Reply-To the person who asked.
- **Not yet:** ~~the upkeep plan's price~~ (set on 2026-12-11: `site/pricing.yaml`, see "Prices" in phase 9). The website's static catalog search (phase 9).

### Phase 7 as built (2026-12-11)

- **One installer, two systems:** `scripts/lib/platform.sh` holds what differs (paths, root or not, memory, disk, clock, ports, DNS, dates, checksums, locks, drives, jobs); `bin/berlina` and `lifecycle.sh` call it and are otherwise the same. Messages are written once, for Linux, and `t()` turns `sudo berlina` and `/etc/berlina`… into the Mac's command and folders.
- **On a Mac:** as the Mac's user, never root (Homebrew and Colima refuse it). `install.sh` needs Homebrew (it offers the official installer when there is a terminal) and installs Homebrew's `bash` (bin/berlina needs bash 4; it re-runs itself in it) and `openssl@3` (macOS's LibreSSL 3.3 can't check an Ed25519 signature). Code in `~/berlina` (`BERLINA_DIR`), control folder `~/berlina-control` with the settings in `etc/` (`BERLINA_CONTROL_DIR`; kept in `<code>/.mac-dirs` when it isn't the default), `berlina` linked into Homebrew's `bin`.
- **Docker:** Homebrew's `colima`, `docker` and `docker-compose` (called directly: not set up as a docker plugin). A Colima profile of its own (`berlina`, `BERLINA_COLIMA_PROFILE`; `DOCKER_HOST` points at it and `--activate=false` leaves the person's docker context alone): vz with virtiofs, half the Mac's memory between 2 and 8 GB, half its CPUs, 60 GB of sparse disk (`BERLINA_VM_*`). It shares `$HOME` and each drive outside it (read-only drives read-only); when the drives change, Colima restarts with the new shares (`<control>/colima-mounts.txt`). `server.platform: macos-colima`, `server.colima_profile` (new, default `default` for a Mac set up by hand like home.local), `docker_gid` read inside the VM.
- **launchd** (`local/macos/`): `berlina.colima` (bin/berlina installs it: at login, waits up to 10 minutes for the drives, then starts Colima; `scripts/colima-start.sh`, macOS's bash 3.2), `berlina.host-status` (every 5 minutes) and `berlina.backup` (at `backup.time`; launchd runs it on wake if the Mac slept through it). The old label `es.mody.berlina.host-status` is replaced by `berlina.host-status` on the next `install-host-jobs.sh` (home.local's next deploy).
- **Preflight on a Mac:** macOS 14+, memory for the VM, free space in `$HOME`, clock (sntp), ports 80/443 (lsof, then a connection for other users' programs), Homebrew; warnings when the Mac sleeps, won't restart after a power cut, or has no automatic login (with FileVault it can't: someone must unlock it after a restart). A drive counts as connected when its `/Volumes/<name>` is mounted (Linux's `.berlina-drive` marker isn't used).
- **Uninstall on a Mac:** removes the launchd jobs and stops Colima (the data is in its disk and stays); `--purge` deletes the profile with `colima delete --data` (Colima 0.10 keeps Docker's disk without `--data`).
- **Found by the Mac test and fixed for both systems:** `config.mjs` leaves a generated file alone when its content is unchanged (a container mounts some of them one by one; over virtiofs a file replaced under a running container can't be read any more, so `authelia validate-config` failed after a second install; a changed file recreates its service through the config-hash labels); the render removes an empty folder Docker made where a mounted file was missing.
- **Tested:** `tests/install/macos.sh` on this Mac (macOS 26.6, M2), in folders and a Colima profile of its own, with mody.local's Colima paused for the ports: install from a signed release with `curl … | sh` (no sudo), with a drive in `$HOME` and a disk image mounted under `/Volumes` (as a USB disk) → a second run changes nothing → two-factor sign-in through Caddy on 127.0.0.1:443 → both drives connected, the USB one listed → host status from launchd → backup of Berlina and both drives, recovery kit for a Mac → doctor with no problems → support bundle → uninstall (jobs gone, Colima stopped and kept) → install again (healthy, the admin still there) → uninstall --purge (no jobs, no profile, no code; the drives' files untouched). **22/22 in 13 min**, after fixing what the first five runs found.
- **Not yet:** a clean Mac mini (this Mac already had Homebrew, Colima and the CLT); Intel Macs; the Homebrew installer offered by install.sh (Homebrew was there); CI (GitHub's macOS runners can't run a VM); the client's real IP reaching Caddy (Colima's port forwarding shows the VM's gateway; home.local uses a bridged network for that, which needs root once); home.local itself stays as it is (its own `local.colima`, NPM).

### Phase 8 as built (2026-12-11)

- **Done on branch `release`:** `LICENSE` (the AGPL-3.0 text from gnu.org), `SECURITY.md` (GitHub's private report or berlina@mody.cloud; answer within 7 days; only the latest release), `CONTRIBUTING.md`, `CHANGELOG.md` (0.1.0). `README.md` is now the product's front page; the home server's diary that was there is `HOME-LOCAL.md`. Docs in `docs/`: installing on Ubuntu and on a Mac, after the install, backups and updates, the apps, troubleshooting; every figure in them checked against the code (preflight's 1.5 GB / 10 GB, backup at 03:30 keeping 7/4/12, Authelia's 5 tries in 10 minutes → 30 minutes, container names).
- **Install address:** `https://github.com/phycticio/berlina/releases/latest/download/install.sh` (each release uploads its `install.sh`). `berlina.mody.cloud` answered 403 on 2026-12-11; it can redirect there once the website exists (phase 9). install.sh's usage and the recovery kit now print the GitHub address.
- **Images:** `ghcr.io/phycticio/berlina-app` is public (anonymous pulls work); the `images` workflow builds amd64 and arm64 with provenance and SBOMs on every `v*.*.*` tag.
- **Name check (2026-12-11, public web only, not a legal opinion): medium risk, not cleared.** The official registers (TMview, EUIPO eSearch, OEPM, WIPO Brand DB) couldn't be read automatically, so no search of them was made; nothing turned up for BERLINA in classes 9, 38, 42 or 45 in what could be read (an EU mark "BERLINA Shot ESPRESSHOT", a UK pest-control mark and an Indian class-19 mark, all unrelated). The nearest clash: **berlina.app**, a Spanish/English ride app "Berlina" (women drivers, "coming soon" to the app stores, no operator named). Domains: berlina.app, .eu (for sale) and .es (parked) are taken; berlina.cloud, berlina.dev and getberlina.com looked free. The GitHub handle `Berlina` is taken (empty). To do before the public announcement: TMview (offices EM, ES, WO; classes 9, 35, 38, 42, 45) and OEPM's Localizador for BERLINA, and a trademark professional if anything is close; a qualified name ("Berlina Server") if needed.
- **Published (2026-12-11, the owner agreed to publish under the name Berlina before the register searches):** tag `v0.1.0` on main (a5e3c37) → the images workflow built `ghcr.io/phycticio/berlina-app:0.1.0`, index `sha256:8efe2254f7fc…` (amd64, arm64, provenance and SBOM) → `scripts/release.sh` signed it with the release key (public key fingerprint, SHA-256 of its DER: `a987edcc092e6ef6…`) → GitHub release v0.1.0 with the tarball (200 files, no keys or settings), install.sh, SHA256SUMS and its signature. GitHub's private vulnerability reporting switched on.
- **Checked from the public release:** a clean Ubuntu 24.04 arm64 VM (Lima) ran `curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sudo sh -s -- --answers …` (private network, one drive, Uptime Kuma): installed in 72 s with the image pulled from GHCR by digest, a rerun changed nothing, two-factor sign-in through Caddy, backup, doctor with no problems, `berlina update` says it's on the latest.
- **Still to do:** the acceptance test (someone outside the project installs it from the docs alone); the register searches for the name (TMview, OEPM) before announcing it.

### Phase 9 as built (2026-12-11)

- **Why static, from the repo (decided 2026-12-11):** the apps, prices, savings and docs on the site can't drift from the catalog and `docs/` of the release; no change to production mody.cloud (its multisite only shows its sign-up page for `berlina.mody.cloud` today). Contact is a mailto to berlina@mody.cloud (no form, so no form backend to keep).
- **`site/build.mjs`** writes `site/dist`: Spanish at `/` and English at `/en/` (home, `/apps/` with every app's fits, gaps, needs, sign-in, licence and each price with its source and date, `/ahorro/` · `/en/savings/`), the six guides of `docs/` at `/docs/<name>/` (English; links between them made site links, links to the repository made GitHub links), `sitemap.xml`, `robots.txt`, a 404, and `_redirects` with `/install.sh → the latest release's install.sh (302)`. Berlina's colours and fonts, served from the site (no cookies, no analytics, nothing from other sites). Packages: `marked`, `yaml` and the two fonts, pinned (`site/package.json`).
- **The calculator** (`site/calc.mjs`, in the browser through `assets/calculator.js` and `assets/catalog.json`) is the Market assistant's `estimate_savings` without the upkeep plan (its price is each install's); `site/test.mjs` checks the two give the same lines and figures in 628 cases (every service and plan × 1, 2, 5, 12 people, no plan, their own figure, mixes, nothing that matches; with and without the machine; both languages). The `site` workflow builds, tests and keeps the built site as an artifact on every change to the site, the catalog or the docs.
- **Checked:** 168 internal links, none broken; screenshots of the home (desktop and phone), the apps, the calculator (Dropbox Standard for 5 people: 720 €/year against Berlina's 94 €/year → 626 €) and a guide, no errors in the browser console.
- **Served by Cloudflare Workers** (static assets only; `wrangler.jsonc`, decided 2026-12-11 after Cloudflare's wizard made a Workers project): Workers read `_redirects` (external redirects included) and answer missing pages with `404.html`; checked locally with `wrangler dev` (pages 200, `/install.sh` 302 to the release, `/nope` and `/_redirects` 404). Steps in `site/README.md`.
- **Live (2026-12-11):** Worker `berlina` on the account that holds mody.cloud, built by Workers Builds on every push to `main` (deploy `npx wrangler deploy`; other branches a preview per PR, since 2026-12 with Cloudflare's beta `npx wrangler preview`, which needs the empty `previews` block in `wrangler.jsonc`), custom domain `berlina.mody.cloud`. Checked from outside: every page 200, `/nope` 404, `/install.sh` 302 to the latest release, and `curl -fsSL https://berlina.mody.cloud/install.sh` gives byte for byte the signed v0.1.0 installer. Since 2026-12-11 the docs, the README, the site, `install.sh`'s messages and the recovery kit show the short command (the kit adds the GitHub address as a fallback); `install.sh`'s own messages change with the next release.
  A first `versions upload` failed with "the name in wrangler.jsonc must match the Worker" because the Worker had never been deployed; the first deploy from `main` fixed it.
- **Legal notice and privacy (2026-12-11):** `/aviso-legal/` and `/en/legal/`, linked from every footer and from the installation offer: the provider of the installation and upkeep service (name, NIF, address, email, as Spain's LSSI art. 10 asks), what happens to an email sent to berlina@mody.cloud (GDPR art. 13), no cookies, the calculator runs in the browser, Cloudflare serves the site. **The provider's details are not in the repository:** Cloudflare's build reads them from build variables `BERLINA_LEGAL_*` (a local build from `site/legal.yaml`, which git ignores; they are also in PRIVATE.md). Without them the site shows no paid offer, and the production build fails so the live site stays as it was.
- **Dropped (2026-12-11):** the Berlina section on phycticio.com.
- **Still to do:** the acceptance test from outside the project and the name searches (phase 8).

home.local is not migrated by this plan. It keeps running as it is, deploying from the same code with its private settings; moving it to the installer (behind its existing NPM) is a separate, later step.

### Phase 10 as built: Immich (2026-12-11)

- **`modules/immich`:** Immich v3.4.2 with its Postgres (VectorChord) and Valkey, images pinned by digest as in Immich's own compose file; the machine-learning service only with `machine_learning: true` (about 1.5 GB more memory). Photos in a writable drive's folder (`library: { drive, folder }`) or a Docker volume. Address `photos.<domain>`. The database is on an internal-only network with Valkey; nothing is published.
- **Sign-in:** OIDC only. Immich's password login is off and its login page goes straight to Berlina; a first sign-in makes the account. Authelia's `immich` policy: admins with two factors, `family` and `immich` with one. Berlina's admins are Immich's admins through an `immich_role` claim. Modules can now add Authelia `definitions.user_attributes`, `claims_policies` and scopes (`render().authelia`), so the claim is worked out from groups. Immich's settings are a file (`IMMICH_CONFIG_FILE`) made from `modules/immich/generated/immich.json` plus the client secret by `hooks/secrets.sh`; Immich shows them read-only.
- **Backup:** `pg_dump` into the snapshot (`hooks/backup.sh`); restore follows Immich's own steps (Immich stopped, the database made again, the dump loaded in one transaction with the `search_path` fix). The photos are the drive's (in `backup.drives`) or the volume's.
- **Installer:** a wizard question (drive, folder, machine learning), `IMMICH_*` answers, `berlina app add immich --drive ID --folder F [--machine-learning]`, DNS check and report.
- **Two core fixes found by the test:** the installer pulled images (and Compose read the env files) before the secrets step had made a module's env file, so a module with one failed on a first install; now secrets come first. And Authelia 4.39 skips a change to its users file within 0.5 s of the last reload and doesn't look again, so two quick changes (a script creating two people) left the second out until a restart; Berlina now writes the file again after the cooldown.
- **Tested:** `tests/install/immich.sh` in a clean Ubuntu 24.04 arm64 VM (Lima), 17/17: install in 46 s; healthy; password login off; admin with two factors is Immich's admin; `family` a plain user; someone in no group refused; an upload lands in the drive's folder; backup with the dump; restore brings back the earlier photo and not the later one; install again changes nothing; doctor clean; app remove keeps the database and photos. By hand: `app add immich` brings it back with its data; `machine_learning: true` renders the ML service. The `immich-test` workflow runs it on amd64 and arm64.
- **Not tested:** the phone apps (iPhone, Android) against a real install; large videos.

### Phase 11.1 as built: connected apps, read-only (2026-12-21)

- **Decisions (owner, 2026-12-21, following the recommendations):** one file per app in `apps.d/` next to `berlina.yaml` (`/etc/berlina/apps.d` on a server), templates in the public repo (`connect/templates/`); Berlina only connects at first (it doesn't start, stop or update the apps' own projects); Jellyfin stays a program on the Mac (video hardware) and is connected; NPM gives way to Caddy in step 11.5; Charlie becomes the module with the owner's agents as extensions (needs work in the module). Then (same day): the old `phycticiocom` stack switched off (stopped, not deleted; phycticio.com is mody.cloud's multisite); NPM only at npm.mody.cloud and Navidrome only at music.mody.cloud (the phycticio.com aliases, which only redirected there, removed with their certificates; the checker now understands redirect-only addresses); Kuma may watch anything, in Berlina or not (another server's site), so those monitors are listed, not reported; the Converter becomes an app of its own in a private repository that connects like any other (later).
- **`scripts/apps.mjs`:** reads and checks the files (one problem per bad file, the others still read; two files can't claim an address), fills in templates (`vars`, `${…}`; mappings merge, lists replace), and works out each app's level 1–5 from the facts: home-page entry; proxy route to the declared upstream (container IPs mapped back to names) and the address answering; containers running, the health path answering on the upstream (with the app's address as Host) and a Kuma monitor (by address, upstream or container IP; Kuma isn't asked to watch itself); the sign-in mode in place (forward-auth/header: the proxy's Authelia hook on every address, rules covering the groups, `/` sent to the login and the public paths not; oidc: a client whose policy covers the groups) and the data in Berlina's nightly copy (never yet: step 11.4; `backup: false` = nothing to copy; `own:` is shown, not counted); a module running it.
- **`scripts/apps-facts.sh`:** the read-only facts, over ssh or on the server: containers, NPM's proxy host lines or Caddy's container, Kuma's monitors (sqlite, read-only, URLs without query or user), and probes: each address through the proxy on 127.0.0.1, health on the host, from the proxy's container or else inside the app's own container. A test checks it only runs `docker ps/inspect/info/exec` (sh, sqlite3).
- **`berlina apps check [--json] [--all]`** (bin/berlina: targets from the files, probes on the host, the rest in the app's image) and `node scripts/apps-check.mjs` where the project is edited. Both languages. Prints each app's level and what holds it back, then the running containers known (Berlina's and the apps') against all, and the running containers and proxy addresses no file describes; for information, stopped containers no file claims and what else Kuma watches.
- **home.local (2026-12-21):** 19 files in `~/berlina/apps.d/` (not in git): Charlie, Immich, Kuma, Jellyfin, Navidrome, Firefly III, Ghostfolio, Akaunting, Converter, NPM, Ofelia, and mody.cloud plus 7 WordPress sites on the `wordpress-bari` template. **72 of 72 running containers known (100%)**; by level: 4 → 1 (Ofelia), 3 → 17, 2 → 1 (Converter: no Kuma monitor). Everything at 3 stops at the copy (11.4).
- **Tested:** `tests/apps/` (14 cases, CI in catalog-check); `tests/install/apps.sh` on a fresh install in install-test (a connected container's level, 100% known, a stopped container named, a bad file exits 1).

### Phase 11.2 as built: the home page and Uptime Kuma from the files (2026-12-21)

- **Home page:** `scripts/config.mjs` reads `apps.d/` next to the settings (a bad file stops the render, like a mistake in `berlina.yaml`) and adds each app's `launcher` entry after `berlina.yaml`'s; the same id or address in `berlina.yaml` wins. New `launcher.order` (lower first, default 100, `berlina.yaml`'s entries count as 100) and `launcher.same_tab`. A connected app's `catalog:` marks that catalog app as running here (the Market's "already installed"), like `market.running`.
- **Kuma:** `monitorFor(app)` gives one monitor per app: its first address plus its health path, only when that opens without Berlina's login (own, none, oidc, or a public path: Kuma follows no redirects); else the file's `monitor: { url, expect, name }`, or `monitor: false` (a choice, shown as information by the checker). With `modules.kuma` they join Berlina's own monitors in `setup.json`; for a Kuma Berlina doesn't run, `kuma: { network, url }` in `berlina.yaml` writes `connect/generated/kuma.json` and `sudo berlina apps kuma [--dry-run]` (`scripts/kuma-sync.sh`) adds them from a throwaway container on that network, through `modules/kuma/setup.mjs` in a new monitors-only mode (refused on a Kuma that asks for its own login; never its account, alerts or settings). **Decision:** monitors are only added, matched by name or address; nothing existing is changed or removed, so hand-made monitors stay.
- **home.local (2026-12-21):** the 10 home-page entries moved from `berlina.yaml` into the app files (same names, order and options; the rendered `BERLINA_APPS` is byte-for-byte the same); `berlina.yaml` has `kuma: { network: kuma_auth, url: http://uptime_kuma:3001 }`; the files name today's hand-made monitors where they aren't the default (Immich, Navidrome's Subsonic ping, NPM, and Firefly, Ghostfolio and Akaunting on the host), Kuma and the Converter `monitor: false`. A dry run against home.local's Kuma: 16 monitors, nothing to add. `berlina apps check`: 72 of 72 running containers known; by level 4 → 2 (Ofelia, Converter), 3 → 17 (all waiting for the copy, 11.4). **Deployed on 2026-12-21** (main 8fc693f; Authelia not restarted): the same 10 entries on the home page, and `kuma-sync.sh` (fixed afterwards to load the settings before `platform.sh`, which on a Mac picks Docker by their Colima profile) finds nothing to add.
- **Tested:** `tests/apps/` (17 cases: the entries and their order, the monitors and their reasons, and `config.mjs` end to end with a connected app on the home page and in Kuma's `setup.json`); `tests/install/apps.sh` adds `berlina install` with a connected app (on the home page; a bad file stops the install and leaves the generated files as they were).

### Phase 11.3 as built: Authelia's rules and clients from the files (2026-12-21)

- **Decisions (owner, 2026-12-21, following the recommendations):** D1 `sso:` in `berlina.yaml` stays, optional, comes first and wins for the same address, client or policy (the file's part is left out with a `note:`); D2 read-only access is `sign_in.read_groups` (GET, HEAD, OPTIONS), following `tickets/per-app-read-write.md`; D3 OIDC clients come from the files too (`sign_in.oidc`), with templates, and a module with the same client or policy stops the render; D4 `sign_in.public` paths become Authelia `bypass` rules (nothing changes behind NPM, which never asks about them; Caddy in 11.5 will); D5 the `sso-*.sh` scripts stay until 11.5 (they never wrote Authelia: they set up NPM and the apps once, and hold the undo and the way back in), then leave the public tree; D6 home.local switches on its own deploy at a quiet time (one Authelia restart).
- **`scripts/apps.mjs`:** `autheliaFor(app)`: forward-auth and header apps get rules on their addresses (public paths `bypass`, admins `two_factor`, `groups` one factor or two with `two_factor`, `read_groups` the same for GET/HEAD/OPTIONS); OIDC apps with `sign_in.oidc` get a policy with the same people (named after the client, `-` as `_`) and a client with today's defaults (implicit consent, PKCE S256, code flow, `client_secret_post`). Redirect paths go on each address (host by host), full `https://` or app-scheme addresses are kept, plain `http://` is refused.
- **`scripts/config.mjs`:** after `sso:` and the modules; an address outside the sign-in domains stops the render (the login's cookie can't reach it). The clients join `BERLINA_OIDC_CLIENTS`, so `gen-secrets.sh` makes their secrets as for `sso.oidc_clients`.
- **Templates:** `connect/templates/immich.yaml`, `jellyfin-sso.yaml` (SSO-Auth plugin, provider `berlina`, `groups` scope) and `librechat.yaml`; the Jellyfin example uses its template.
- **home.local, rendered on the Mac (not deployed):** with today's `berlina.yaml` the new code writes a byte-for-byte identical `configuration.yml` (every app noted as covered by `sso:`). With `sso:` removed and five files completed (Converter `read_groups`, Kuma's public paths as NPM has them, Immich and Jellyfin on their templates, Charlie on `librechat` with only charlie.mody.cloud's return address), a comparison by meaning finds the same rules for every address in the same order, the same 4 policies and 4 clients and the same everything else; the only additions are the bypass rules for Navidrome's `/rest/`, `/share/` and Kuma's public paths (D4).
- **Tested:** `tests/apps/` (21 cases: the rules and their order for each mode, OIDC policies and clients from the templates, the new keys' mistakes, and `config.mjs` end to end with `sso:` winning, a host outside the sign-in domains and a module's client clashing); `tests/install/apps.sh` adds a connected app behind the login on a fresh install and asks Authelia as a proxy does: a public path 200, no session 401, a family member reads (200) but can't write (403).

### Phase 11.4 as built: connected apps in the nightly copy (2026-12-22)

- **`berlina backup`** (`scripts/lib/lifecycle.sh`, `backup_connected_apps`): after Berlina's own snapshot, one restic snapshot per connected app, tagged `app:<id>`, with its `backup:`: each dump run inside the running container (`docker exec … sh -c`, the container's environment expands `$POSTGRES_USER` and the like) into a staging folder, and its volumes and folders mounted read-only into restic's container (`/apps/<id>/{dumps,volumes/<v>,paths/<path>}`). Nothing of the app is stopped or changed. The same keep policy (`forget` groups by host and path, so each app keeps its own history). What to take comes from `scripts/apps-backup-plan.mjs` (in the app's image, like `apps check`); left out: `backup: false`, apps with only `own:`, and apps a module that is on runs.
- **Partial copies:** a missing volume or folder, a stopped container, a failed or empty dump, or a folder Docker can't see (on a Mac, outside Colima's shares: checked by comparing what the host and a container see, so it isn't copied empty) leave that part out, copy the rest and are reported; a file with a mistake, or a plan that can't be worked out, counts as not copied. Uptime Kuma's backups push goes `down` with how many apps weren't fully copied. `<control>/status/apps-backup.tsv` (id, last good copy, ok|partial|failed, what went wrong; the last good date is kept through failures).
- **`berlina apps check`:** the backup half of "protected" now reads that status (`apps-facts.sh --status`): backups not set up, not copied yet, partial, or the last good copy older than two days are what's missing; a copy that worked in the last two days counts (level 4).
- **Getting a copy back** (decision, following "Berlina only connects"): `berlina apps restore ID FOLDER [--snapshot S]` puts it into an empty folder and never over the app; putting it back is the app's own business (docs/connected-apps.md shows how for dumps, volumes and folders). `berlina apps backups ID` lists them. On a Mac, restic can't keep the files' owners on Colima's shares: only that error is tolerated, and said.
- **Tested:** `tests/apps/` (23 cases with 11.3's; new: the plan, what it leaves out, the status file and the levels); `tests/install/lifecycle.sh` with a connected app (a volume, a folder and a dump with a `$VARIABLE`, plus a missing volume: partial, then ok; restore into an empty folder and refused into a full one; `apps backups`; `apps check` content); and the same steps on a Mac's Colima (a harness, not in CI), including the unshared-folder case.
- **home.local:** Berlina's nightly copy isn't set up there yet (no `backup.repository`). **Decisions (owner, 2026-12-22):** D1 the repository on a second disk of the server with room to spare (not the disk the apps live on); D2 every connected app's data except the stage site's (its 49 GB of uploads); D3 the apps' own copies (money dumps, mody.cloud's, Navidrome's) stay until a restore test proves Berlina's; D4 at 03:30 (clear of Navidrome's own at 04:00 and the Tuesday DNS blip). To be turned on after this merges (HOME-LOCAL.md).

### Phase 11.5 as built: Berlina's Caddy publishes the connected apps (code, 2026-12-22)

- **Decisions (owner, 2026-12-22, following the recommendations; plan artifact "Berlina 11.5 plan: Caddy instead of NPM"):** D1 mody.cloud moves to Caddy like any site, and its custom-domain feature (mody-domains, through NPM's API) waits for its own change in mody.cloud's repo; the owner's condition: the *.mody.cloud sites must keep working (they do: the wildcard site; the one live custom domain, www.phycticio.com, is a plain site; the plugin's job only touches domains being added); D2 Berlina's own Caddy image; D3 a new Cloudflare token with DNS edit only, made by the owner; D4 a small `proxy` section in the app files plus a snippet file for what the keys can't say; D5 Berlina's pages read Caddy's logs from the start; D6 a rehearsal beside NPM, then the switch on a weeknight at 02:00 (~30 s with no site; Authelia doesn't restart; undo: stop Caddy, start NPM); D7 NPM's leftovers (`sso-*.sh`, `npm-setup.sh`, `auth-theme.sh`, `apps.d/npm.yaml`, Kuma's NPM monitor) go a week after the switch, NPM itself stays stopped and copied until the owner says.
- **Caddy image** (`caddy/Dockerfile`): Caddy 2.11.1 with `caddy-dns/cloudflare` v0.2.4 and `caddyserver/replace-response` (pinned), named `berlina-caddy:2.11.1-1`. Compose builds it from `caddy/` unless a release pins one (`CADDY_IMAGE` for `scripts/release.sh` → `BERLINA_CADDY_IMAGE` in `release.env`, passed to the render by `bin/berlina`); `.github/workflows/images.yml` builds and pushes it next to the app's, for amd64 and arm64.
- **`berlina.yaml` proxy:** `dns: cloudflare` (certificates by DNS record: wildcards, and before the domain points here; the token in `<secrets>/caddy/cloudflare.token`, read by Caddy with `{file.…}`, never in the settings or the Caddyfile), `trusted_proxies: cloudflare` (Cloudflare's published ranges, checked 2026-12-22; `client_ip_headers CF-Connecting-IP X-Forwarded-For`) or a list of ranges, `image`.
- **App files, `proxy`:** `redirect_from` (a list, to the first host, or alias → one of hosts; 301 keeping the path), `max_body`, `stream`, `allow` (methods and paths; else 405, 404), `headers` (value from `<secrets>/proxy/<name>`), `network` and `address` (Caddy joins the app's external network, with the address the app trusts), `snippet` (a file in `caddy.d/` next to `berlina.yaml`, imported inside the site after the login; its content goes into Caddy's config hash). `proxy: false` leaves an app's addresses alone. A redirect address counts as the app's own (no two files claim it).
- **`scripts/config.mjs`:** one Caddy site per app (per sign-in domain), in a `route` so the order is as written: the allow-list, the body limit, then for forward-auth and header the visitor's `Remote-User`, `-Groups`, `-Email`, `-Name` removed and `forward_auth` to Authelia with `copy_headers`, the snippet, `reverse_proxy`. Redirect sites with `redir`. Each site logs JSON to `caddy_logs` (50 MiB, 4 files, 14 days, mode 0644). The sign-in sites get Berlina's theme (`replace` before `</head>`, `/berlina-theme/*` from the app's `/auth-theme/*`, version from the files' hash), which closes the "Berlina's look on the sign-in pages with Caddy" item of phase 3. Stops the render on: an address Berlina or a module already has, a wildcard without `proxy.dns` (with ACME), a missing snippet, two apps asking for different addresses on one network. `host.docker.internal` gets `host-gateway` on Linux. Proven in a lab before writing it: `{file.…}` in headers, in a request body (with `\{`) and for the DNS token; forward_auth after `request_header -Remote-User` inside `route` (a forged header is dropped on a public path and replaced when signed in); `replace` with `header_up -Accept-Encoding`; `caddy validate` passes on a home.local-shaped render.
- **App:** the access-log reader takes Caddy's JSON lines (the visitor from `client_ip`) and its rolled-over files (`…_access-<time>.log[.gz]`) besides NPM's; `BERLINA_PROXY_LOGS` points it at `caddy_logs`; the Sites page says "the proxy"; `berlina_caddy` is protected like `proxy_app` (no stop, restart after typing the name). `apps check` reads the new Caddyfile (sites in `route`, redirects, the sign-in sites left out).
- **Tested:** `tests/apps/` (25 cases: the `proxy` keys and their mistakes; the Caddy render end to end: login order, headers, redirects, theme, trusted proxies, logs, networks, the clashes; `parseCaddy` on it); the app's tests (the Caddy log lines and a roll-over); `tests/install/apps.sh` through Caddy: a public path reaches the app without the visitor's forged `Remote-User`, no session goes to the login, a family member arrives as `Remote-User`/`Remote-Groups` and can't POST, an old address redirects with its path, the site's log reaches Berlina's app.
- **home.local (not switched yet):** NPM has 25 sites and 4 redirects (35 names), 13 with hand-written nginx; certificates are Let's Encrypt by Cloudflare DNS (wildcards `*.mody.cloud`, `*.mody.es`); 31 of the 35 names go through Cloudflare (4 point straight at the server); NPM restores the visitor's address from Cloudflare; Navidrome trusts `Remote-User` only from NPM's 10.253.53.2 (Kuma .54.2, Converter .56.2, both login-only networks). Next: the `proxy` keys in home.local's files and files for the sites without one, Ghostfolio's auto-login as a snippet, the Cloudflare token (D3), the rehearsal and the 35-name comparison, then the switch (D6).

### Prices (set by the owner on 2026-12-11)

The consultancy's prices, in `site/pricing.yaml` (the website shows them only with the seller's legal details, and its calculator counts the plan someone picks):

| | Home (families) | Office (self-employed and offices, up to 5 people) |
|---|---|---|
| Installation, once | 290 € VAT included | from 590 € + VAT (a day of moving over included) |
| Upkeep | 19 €/month VAT included, or 190 €/year | 49 €/month + VAT, + 6 €/month per extra person |
| Includes | updates, monitoring, backup checks, a restore test a year, email within 48 h, up to 30 min/month | the same + one working day, a monthly report, a restore test a quarter, up to 1 h/month |

Outside the plan: 45 €/h + VAT; an urgent visit 60 €/h + VAT and travel; the machine and disks at cost. Basis: a self-employed IT technician in Spain charges about 35–50 €/h (average about 42.6 €/h); SME upkeep runs 29–129 €/month (Cronoshare) or 140 €/month + VAT up to 20 users for full IT support (Vodafone); Dropbox Standard alone is 12 €/person/month. The Home plan only pays if upkeep stays remote and under 30 minutes a month; first clients at a launch price, logging the real hours, then adjust. Each install still sets its own figure for the Market (`MARKET_SUPPORT_EUR`, `modules.charlie.market.support`; the examples use 49).

## Risks

- **Support load.** Every client's network is different; Tunnel mode and `doctor` exist to keep that manageable. Start with a few clients on hardware the consultant chose.
- **Upstream changes.** LibreChat, Authelia and Immich change config formats between versions. Images are pinned and updates go through Berlina's releases, tested in CI, never "latest".
- **Security promises.** A box in a client's office exposed to the internet is the consultant's reputation. Defaults: 2FA required for admins, login bans, the socket proxy allowlist, automatic security updates for the OS, and a published security policy.
- **Savings claims.** The pitch rests on prices; the catalog's checked dates and sources keep them honest, and the estimate includes hardware, power and the upkeep plan.
- **Hardware for local AI.** Local models need far more RAM/GPU than a mini PC has; the default is an EU API with the client's own key, and the market says so.
