# Contributing

Thanks for helping. Issues and pull requests are welcome, in English or Spanish.

## Before you start

- For anything bigger than a fix, open an issue first and say what you want to change: [PLAN-product.md](PLAN-product.md)
  explains what Berlina is meant to be, and what it deliberately isn't.
- Security problems go to [SECURITY.md](SECURITY.md), not to issues.
- Contributions are under the project's licence, the [GNU AGPL-3.0](LICENSE).

## The layout

| | |
|---|---|
| `app/` | Berlina's web app: Fastify and TypeScript on Node 24 (`app/server`), the browser side in `app/web` |
| `install.sh`, `bin/berlina`, `scripts/` | the installer and the `berlina` command; `scripts/lib/platform.sh` holds what differs between Ubuntu and macOS |
| `scripts/config.mjs` | reads `berlina.yaml` and writes the generated files (Compose override, Authelia's and Caddy's configuration) |
| `modules/<id>/` | the optional apps (Uptime Kuma, Charlie); each a `module.mjs` and its Compose file |
| `catalog/` | what each app does and which paid services it replaces, with checked prices |
| `tests/install/` | whole installs on a clean machine |
| `site/`, `wrangler.jsonc` | the website (served by Cloudflare Workers), generated from `catalog/` and `docs/` (`cd site && npm ci && node build.mjs`; `node test.mjs` checks its calculator against the Market's) |

## Checks

- **The app:** `docker build --target build app` runs the type checks and the unit tests.
- **The catalog:** `node scripts/catalog-check.mjs` (fails on a price older than six months).
- **The shell scripts:** `bash -n` and [ShellCheck](https://www.shellcheck.net); the Mac's `/bin/bash` is 3.2 and its
  `sed` is BSD's, so use `scripts/lib/platform.sh`'s helpers for anything that differs.
- **Whole installs:** on a clean Ubuntu 24.04 machine (a VM: [Lima](https://lima-vm.io) or Multipass), see the header
  of each script in `tests/install/`: `lifecycle.sh` (install, update, rollback, backup, restore), `modules.sh` (the
  apps), and the install job in `.github/workflows/install-test.yml`. On a Mac, `tests/install/macos.sh` runs
  everything in folders and a Colima profile of its own. GitHub Actions runs the Ubuntu ones on every pull request, on
  amd64 and arm64.

## Pull requests

- One change per pull request, with tests for what it changes.
- Messages people see are in Spanish and English (`t 'es' 'en'` in the scripts); keep them short and plain.
- Never commit secrets, real domains, people's names or addresses: use `example.com` and `example.test`.
- Note user-visible changes in [CHANGELOG.md](CHANGELOG.md) under "Unreleased".
