# Berlina

Berlina is a small server for a home or an office that you own: one web page for your files and drives, one sign-in
(with passkeys or a second factor) for every app on it, and a few apps that replace subscriptions you pay for today.
It runs on a machine of yours — a mini PC with Ubuntu 24.04, or a Mac — and your data stays on it.

- **Files:** your drives and folders in the browser: upload, download, preview photos (RAW too), trash, share links with an
  expiry, and who may see or change each folder.
- **One sign-in:** [Authelia](https://www.authelia.com) in front of everything, with passkeys, TOTP and single sign-on
  (OpenID Connect) for the apps. People get only the apps and folders they need.
- **Apps** (optional, added with one command): [Uptime Kuma](https://uptime.kuma.pet) (is everything up? alerts by
  email) and **Charlie**, an AI assistant ([LibreChat](https://www.librechat.ai)) with the AI provider you choose —
  Mistral, OpenAI, Anthropic, any OpenAI-compatible API, or models on your own machine with Ollama.
- **Looking after it:** encrypted nightly backups ([restic](https://restic.net)) to another disk or S3, updates with a
  copy first and an automatic rollback, a health check, a recovery kit, and a status page for the machine and its drives.
- **The market:** Charlie can tell you which of Berlina's apps could replace the services you pay for, with prices
  checked against the vendors' own pages (`catalog/`), and what it doesn't do.

## Install

On **Ubuntu 24.04** (amd64 or arm64), as root:

```sh
curl -fsSL https://berlina.mody.cloud/install.sh | sudo sh
```

On a **Mac** with macOS 14 or newer and [Homebrew](https://brew.sh), as your own user (no sudo):

```sh
curl -fsSL https://berlina.mody.cloud/install.sh | sh
```

The installer checks the release's signature before it installs anything, asks a few questions (your domain, the first
admin, your drives, backups, mail, apps) and starts Berlina. Read it first if you like: download it, `less install.sh`,
then run it. Step by step:

- [Installing on Ubuntu](docs/install-ubuntu.md) · [Installing on a Mac](docs/install-mac.md)
- [After the install](docs/after-install.md): signing in, people, drives, apps
- [Backups, updates and help](docs/maintenance.md)
- [Apps: Uptime Kuma, Charlie and Immich](docs/apps.md) · [Connected apps: what already runs on the server](docs/connected-apps.md)
- [When something goes wrong](docs/troubleshooting.md)

## What you need

- A machine that stays on: 2 GB of memory for Berlina alone, 4 GB with Charlie; 10 GB free (20 GB is better); drives for your files.
- A domain whose DNS you can change (`berlina.example.com`, `auth.example.com`, …), and either ports 80 and 443 reachable
  from the internet, or only your office network or VPN (then Berlina uses its own certificate authority).
- Optional: an SMTP server for emails (sign-in codes, share links, alerts), an AI provider's API key for Charlie, and a
  second disk or an S3 bucket for backups.

## Help and installation service

Berlina is free software under the [GNU AGPL-3.0](LICENSE). If you'd rather have it installed, moved from your current
services and looked after, write to **berlina@mody.cloud**.

- Security problems: see [SECURITY.md](SECURITY.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Changes:
  [CHANGELOG.md](CHANGELOG.md).
- How it is built and why: [PLAN-product.md](PLAN-product.md). `HOME-LOCAL.md` and the other `PLAN-*.md` files are the
  notes of the first Berlina, the author's own home server.
