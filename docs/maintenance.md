# Backups, updates and help

On a Mac, leave out `sudo` and read `/var/lib/berlina` as `~/berlina-control`.

## Backups

Every night (at `backup.time`, 03:30 by default) Berlina makes an encrypted copy with [restic](https://restic.net):
its settings, secrets and data (people, sign-in devices, activity, certificates, the apps' databases), and the files of
the drives listed in `backup.drives`, each in its own snapshot. It keeps 7 daily, 4 weekly and 12 monthly copies.

- Where: `backup.repository` in the settings, a folder (best on another disk) or an S3 bucket
  (`s3:https://host/bucket/path`, with the keys in `/var/lib/berlina/secrets/backup/s3.env`).
- `sudo berlina backup` makes one now. The Server page and `sudo berlina status` show the last one; Uptime Kuma, if
  installed, alerts when a night's copy is missing.
- **The recovery kit** (`/var/lib/berlina/RECOVERY-KIT.txt`) holds the backups' password. Keep it away from the
  machine: without it nobody can read the backups.

## Restoring

- Berlina's data from a copy, on the same machine: `sudo berlina restore` (the latest) or `--snapshot ID`; add
  `--with-settings` to bring back the settings and secrets too.
- A drive's files: `sudo berlina restore-drive ID /path/to/an/empty/folder`.
- A connected app's copy (an app Berlina doesn't run, [connected apps](connected-apps.md#in-the-nightly-copy)):
  `sudo berlina apps restore ID /path/to/an/empty/folder`.
- **A new machine** (the old one is gone): follow the recovery kit. In short, put the backups' password in a file and run
  the installer with `--restore <repository> --restore-password-file <file>`; it brings back the settings, secrets and
  data, then the drives with `restore-drive`.

## Updates

`sudo berlina update` checks for a newer release, verifies its signature, makes a copy of everything, installs it and
checks that Berlina starts. If it doesn't, it goes back to the previous version and its data by itself. `--version X`
picks a version.

## When you need help

- `sudo berlina doctor`: every check (the machine, the services, certificates, drives, backups), changing nothing.
- `sudo berlina status`: services, versions, the last backup.
- `sudo berlina support-bundle`: a file with versions, status, recent logs and the settings (domains and emails, never
  secrets) to send to whoever helps you. Look through it first.

## Uninstalling

`sudo berlina uninstall` stops Berlina and keeps its data and settings (`sudo /opt/berlina/bin/berlina install` brings it
back). `--purge` deletes Berlina's data, settings and secrets too (the backups stay unless `--purge-backups`). Your
drives' files are never touched.
