# After the install

The commands below are for Ubuntu; on a Mac, leave out `sudo`.

## Sign in the first time

1. Open `https://berlina.example.com` (the address the installer printed). On a private network, first install Berlina's
   certificate authority on your device: the file is `/var/lib/berlina/secrets/caddy/root.crt` (on a Mac
   `~/berlina-control/secrets/caddy/root.crt`); open it and mark it as trusted.
2. Sign in with the admin's username (or email) and password.
3. Admins need a **second factor**. Register a **passkey** (Face ID, Touch ID, Windows Hello, a security key) or an
   authenticator app. Before that, the sign-in service sends a one-time code to confirm it's you:
   - with mail set up, it arrives by email;
   - without mail, the server shows it: `sudo berlina code`.

## People

In Berlina, **People** (admins only): add a person with a username, name and email, choose their groups and give them
their first password (they change it under **Me**). The groups:

- `admins`: everything, always with a second factor;
- `family`: the apps for the household or the team, and the folders shared with them;
- app groups such as `charlie` (the AI assistant) for people who should only use one app.

Each person signs in once at `https://berlina.example.com` and then opens the apps from there, without signing in again.

## Drives and folders

Every drive you gave the installer is in **Files**. Admins choose, per folder, who may see it and who may change it;
everyone else sees only what is shared with them. Share links (with an expiry and an optional password) let someone
outside download a file or a folder.

To add or remove a drive later: edit `drives` in `/etc/berlina/berlina.yaml` (see
[berlina.example.yaml](../berlina.example.yaml)) and run `sudo berlina install`. On Ubuntu, `sudo bash
/opt/berlina/scripts/drive-marker.sh` marks a new drive's top folder so Berlina can tell the disk from an empty mount
point.

## Apps

`sudo berlina app list`, then `sudo berlina app add kuma` or `sudo berlina app add charlie`. See [Apps](apps.md).

## Change a setting

Everything is in `/etc/berlina/berlina.yaml` (on a Mac `~/berlina-control/etc/berlina.yaml`). After a change, `sudo
berlina install` applies it. Changing the sign-in settings restarts the sign-in service, which signs people out of the
apps (not out of Berlina itself).
