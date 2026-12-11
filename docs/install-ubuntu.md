# Installing Berlina on Ubuntu 24.04

About 15 minutes, most of it waiting. You need root on the machine (`sudo`).

## 1. Before you start

- **The machine:** Ubuntu 24.04 LTS, amd64 or arm64, with 2 GB of memory (4 GB if you want Charlie, the AI assistant),
  10 GB free under `/var/lib` at the very least (20 GB is better) and the clock in sync (`timedatectl` says `System clock synchronized: yes`).
  Docker is installed for you if it isn't there; an existing Docker must be 27.3 or newer.
- **Your drives:** mounted where they will stay, e.g. `/mnt/media` (an `/etc/fstab` line, so they come back after a
  restart). Berlina shows each one as a drive in its file manager; you decide which ones people may change.
- **Two names in your DNS** pointing at the machine: `berlina.example.com` (Berlina) and `auth.example.com` (sign-in).
  Add `status.example.com` for Uptime Kuma and `chat.example.com` for Charlie if you want them. Use your own domain.
- **How people reach it:**
  - *From the internet:* the names point at your public IP and your router forwards ports 80 and 443 to this machine.
    Berlina gets certificates from Let's Encrypt by itself.
  - *Only on the office network or a VPN:* the names point at the machine's local IP (your router's DNS, or each
    device's hosts file). Berlina uses its own certificate authority; you install its certificate on each device.
- **Optional:** an SMTP server (host, port, user, password, sender) for sign-in codes, share links and alerts; an API
  key from your AI provider for Charlie; another disk or an S3 bucket for the backups.

## 2. Run the installer

```sh
curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sudo sh
```

To read it first: `curl -fsSLO https://github.com/phycticio/berlina/releases/latest/download/install.sh`, `less install.sh`,
then `sudo sh install.sh`. It downloads the release, checks its signature and checksum (nothing is installed if they
don't match), puts it in `/opt/berlina` and starts `berlina install`, which:

1. **Checks the machine** and stops, changing nothing, if something is missing (memory, disk, ports 80/443 in use…).
2. **Installs Docker** from Ubuntu's packages if needed.
3. **Asks** (in Spanish if your `LANG` is Spanish, otherwise in English; `--lang es|en` to choose): your domain and
   the two addresses, internet or private network, the time zone, the first admin (username, name, email), the drives,
   where the backups go, mail, and the apps (Uptime Kuma, Charlie and its AI provider). Press Enter to take the answer
   in brackets.
4. **Starts Berlina**, asks for the admin's password (12 characters or more), makes a first backup and prints the
   address to open.

Everything it did is logged in `/var/lib/berlina/logs/install-<date>.log` (no passwords in it).

### Without questions

For repeatable installs, put the answers in a file (every key is explained in
[answers.example.env](../answers.example.env)) and pass passwords and keys as files:

```sh
sudo install -m 600 /dev/null /root/admin.password && sudo nano /root/admin.password   # the admin's password only
curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sudo sh -s -- --answers /root/answers.env
```

Delete the password and key files afterwards; Berlina keeps its own copies under `/var/lib/berlina/secrets`.

## 3. Then

Open `https://berlina.example.com` and follow [After the install](after-install.md).

**Keep the recovery kit:** `/var/lib/berlina/RECOVERY-KIT.txt` has the backups' password and the commands to rebuild
Berlina on a new machine. Copy it to a password manager or print it, away from this machine: without it the backups
can't be read, by anyone.

## Where things are

| | |
|---|---|
| `/opt/berlina` | the release's code and the files generated from the settings |
| `/etc/berlina/berlina.yaml` | the settings (every key in [berlina.example.yaml](../berlina.example.yaml)); change them and run `sudo berlina install` again |
| `/etc/berlina/answers.env` | your answers, without passwords: `sudo berlina install --answers /etc/berlina/answers.env` repeats the install |
| `/var/lib/berlina` | secrets, logs, status, backups (by default), previews, the recovery kit |
| Docker volumes `berlina_*` | Berlina's data: people, sessions, activity, sign-in devices, certificates, the apps' data |

Running `sudo berlina install` again is always safe: it repairs what is wrong and changes nothing that is right.
