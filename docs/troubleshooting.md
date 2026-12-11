# When something goes wrong

Start with `sudo berlina doctor` (on a Mac, without `sudo`): it runs every check and says what is wrong, changing
nothing. Then `sudo berlina install` repairs most things: it is always safe to run again.

## The installer stops before installing

It checks the machine first and stops, changing nothing, when something is missing; the message says what. The usual
ones:

- **Port 80 or 443 is in use:** another web server runs on the machine (Apache, nginx, another Caddy). Stop it, or use
  another machine. The message names the program when it can.
- **Not enough memory or disk:** Berlina needs at least 1.5 GB of memory (4 GB with Charlie) and 10 GB free (on a Mac,
  its virtual machine gets half the Mac's memory).
- **Docker is too old:** Berlina needs Docker 27.3 or newer. Update it from Docker's repository, or remove it and let
  the installer install Ubuntu's.
- **The DNS names don't point here:** with "from the internet", `berlina.<domain>` and `auth.<domain>` must point at this
  machine's public IP (check with `dig +short berlina.example.com`). DNS changes can take a few minutes.
- **On a Mac, "Homebrew is missing":** install it from [brew.sh](https://brew.sh) and run the installer again.

The whole log is in `/var/lib/berlina/logs/install-<date>.log` (on a Mac `~/berlina-control/logs/`).

## The browser says the certificate isn't valid

- **From the internet:** Let's Encrypt needs ports 80 and 443 reachable from outside, and the names pointing here.
  `sudo docker logs berlina_caddy 2>&1 | grep -i error | tail` shows why a certificate wasn't issued. After fixing,
  wait a minute and reload.
- **Private network:** install Berlina's certificate authority on the device (see
  [After the install](after-install.md#sign-in-the-first-time)).

## Signing in

- **Five wrong passwords within 10 minutes** lock the account for 30 minutes (the sign-in service's protection against
  guessing). Wait, then try again.
- **No code by email to register a second factor:** without mail, the code is on the server: `sudo berlina code`. With
  mail, look in the spam folder, then at the mail settings in `berlina.yaml`.
- **A lost phone or passkey:** an admin can't remove another person's second factor from Berlina yet; on the server,
  `sudo docker exec berlina_authelia authelia storage user totp delete <username> --config /config/configuration.yml`
  removes the authenticator app, so the person registers a new one.
- **Signed out of the apps after a change:** adding or removing an app, or changing the sign-in settings, restarts the
  sign-in service. Sign in again.

## A drive shows "not connected"

The disk isn't mounted where the settings say. On Ubuntu, check `mount | grep /mnt/media` and the disk's line in
`/etc/fstab`; on a Mac, that it appears under `/Volumes`. On Ubuntu, Berlina also looks for the `.berlina-drive` file
in the drive's top folder, so an empty mount point is never mistaken for the disk.

## Backups

- `sudo berlina backup` shows the error when a copy fails. The usual causes: the backup disk isn't mounted, it's full,
  or (S3) the keys in `/var/lib/berlina/secrets/backup/s3.env` are wrong.
- "Wrong password" from restic: the repository was made by another install. Use the password in that install's
  recovery kit.

## Updates

If Berlina doesn't start after `sudo berlina update`, it goes back to the previous version and its data by itself and
says so. Send a support bundle (below) so the problem can be fixed in the next release.

## Asking for help

`sudo berlina support-bundle` makes a file with versions, status, recent logs and the settings (domains and emails,
never passwords or keys). Look through it, then attach it to an
[issue](https://github.com/phycticio/berlina/issues) or send it to whoever looks after your Berlina.
