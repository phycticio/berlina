# Changelog

Versions follow [semantic versioning](https://semver.org). Before 1.0, a minor version (0.x) may change settings; the
release notes say how, and `berlina update` handles it.

## Unreleased

- **Connected apps**: describe what already runs on the server outside Berlina — its own Compose project, a program
  on the machine, another machine — in one file each (`/etc/berlina/apps.d/<id>.yaml`, with templates for many apps
  of one shape), and `sudo berlina apps check` says how far Berlina already looks after each one (on the home page,
  published, watched, protected and copied, managed), what's missing, and what on the server no file describes yet;
  it changes nothing. Each app also gets its entry on Berlina's home page (`launcher`, with `order` and `same_tab`)
  and a monitor in Uptime Kuma: Berlina's own Kuma at install, or a Kuma Berlina doesn't run (`kuma:` in
  `berlina.yaml`) with `sudo berlina apps kuma`. Monitors are only added, never changed or removed. And each app's
  `backup:` (database dumps made inside its container, Docker volumes, folders) goes in Berlina's nightly copy as a
  snapshot of its own; `sudo berlina apps restore ID FOLDER` gets one back into an empty folder, never over the app.
  A partial copy turns Uptime Kuma's backups monitor red. See [docs/connected-apps.md](docs/connected-apps.md).
- Connected apps behind Berlina's login: each file's `sign_in` writes the app's rules into Berlina's sign-in
  (public paths, groups, read-only groups with `read_groups`) and, with `sign_in.oidc`, its "Sign in with Berlina"
  client (templates for Immich, Jellyfin and LibreChat). `sso:` in `berlina.yaml` is optional now.
- With Berlina's Caddy (`proxy.type: caddy`), the connected apps are published too: each address to the app, Berlina's
  login in front as `sign_in` says (headers a visitor sends under the user's names are dropped), redirects, upload
  limits, allowed methods and paths, a header from a secret file, the app's Docker network (`proxy:` in its file).
  New in `berlina.yaml`: `proxy.dns: cloudflare` (certificates by DNS record, for whole domains) and
  `proxy.trusted_proxies: cloudflare` (the visitor's real address). Caddy is now Berlina's own image (Caddy plus
  those modules), Berlina's look comes to the sign-in pages with Caddy, and the Sites page reads Caddy's logs.
- Fixed: an admin's "Confirm it's you" before a risky change (people, app access, containers…) asked for the
  password or passkey again and again and never came back. Berlina asked Authelia for `max_age=0`, which Authelia
  4.39 treats as "always sign in again"; it now asks with `prompt=login` only.
- `market:` in `berlina.yaml`: Berlina's catalog and savings estimates for a LibreChat that Berlina doesn't run (its
  own Market agent), with the upkeep plan's price and the apps that already run on the server.
- **Immich** (photos and videos, backed up from the phones) as a Berlina app: `sudo berlina app add immich`, or in the
  installer. Sign in with Berlina only (Berlina's admins are Immich's admins), the photos in a drive's folder,
  Immich's database in the nightly backup and back with `berlina restore`. Smart search and faces optional.
- Apps can add claims to Berlina's sign-in (OpenID Connect), worked out from people's groups.
- Fixed: two quick changes to people (a script creating two, say) could leave the second out of the sign-in service
  until it restarted; and a first install with an app that keeps settings in a secret file could stop before
  starting.
- The install command is now `curl -fsSL https://berlina.mody.cloud/install.sh | sudo sh` (on a Mac `| sh`): the website
  sends it to the latest release's signed installer. The recovery kit also prints the GitHub address, in case the
  short one ever stops answering.

## 0.1.0 — 2026-12

The first public release.

- **Install with one command** on Ubuntu 24.04 (amd64, arm64) or on a Mac (macOS 14+, Apple silicon): a signed
  release, a check of the machine first, questions in Spanish or English or an answers file, Docker installed if
  missing (Colima on a Mac), the first admin, a first backup. Running it again repairs and changes nothing that is
  right.
- **Sign-in:** Authelia 4.39 in front of everything, passkeys and TOTP, second factor required for admins, single
  sign-on (OpenID Connect) for the apps, groups per app. Caddy with Let's Encrypt certificates, or Berlina's own
  certificate authority for a private network.
- **Files:** drives and folders in the browser, uploads (resumable), downloads and zips, photo previews (JPEG, Sony and
  Fuji RAW; no location leaves with them), trash, share links with an expiry and a password, who may see or change each folder.
- **The machine:** containers and images (status, logs, resources, start, stop and restart), drives
  connected or not, disk health, the status page.
- **Looking after it:** encrypted nightly backups with restic (a folder or S3, the drives' files too), restore on the
  same or a new machine, updates with a copy first and an automatic rollback, `doctor`, a support
  bundle, a recovery kit, uninstall that keeps the data unless asked.
- **Apps:** Uptime Kuma (checks and email alerts, behind Berlina's login) and Charlie (LibreChat with the AI provider
  you choose: Mistral, OpenAI, Anthropic, any OpenAI-compatible API, Ollama).
- **The market:** a catalog of apps and the paid services they replace, with prices checked on the vendors' pages, and
  a Market assistant in Charlie that only answers from it and can send an install request.
