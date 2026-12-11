# Security

Berlina guards people's files and the sign-in to their apps, so security reports are welcome and handled first.

## Reporting a vulnerability

Please **don't open a public issue**. Instead:

- use GitHub's private report: **Security → Report a vulnerability** on
  [phycticio/berlina](https://github.com/phycticio/berlina/security/advisories/new), or
- email **berlina@mody.cloud** with "security" in the subject.

Say what you found, how to reproduce it, and which version (`berlina status` shows it). You'll get an answer within
7 days. A fix goes into a new release as soon as it is ready; the advisory is published with it, crediting you if you
wish. Please give us 90 days before publishing details yourself.

## Supported versions

Only the latest release gets fixes. `sudo berlina update` installs it (on a Mac, without `sudo`).

## What is in scope

Berlina's own code in this repository: the app (`app/`), the installer and its commands (`install.sh`, `bin/`,
`scripts/`), the generated configuration of Authelia and Caddy, and the modules (`modules/`).

The apps Berlina installs — Authelia, Caddy, Uptime Kuma, LibreChat, MongoDB, restic — have their own projects; report
their bugs to them. If Berlina sets one of them up in an unsafe way, that's ours.

## How releases are protected

Every release's `SHA256SUMS` is signed with Berlina's Ed25519 release key. `install.sh` and `berlina update` carry the
public key and refuse a release whose signature or checksums don't match. The app image is pinned by digest
(`ghcr.io/phycticio/berlina-app@sha256:…`), built by GitHub Actions with provenance and an SBOM.
