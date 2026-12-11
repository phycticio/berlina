# Installing Berlina on a Mac

A Mac mini (or any Mac that can stay on) makes a quiet Berlina. Everything runs as your own macOS user: never use
`sudo` with Berlina on a Mac.

## 1. Before you start

- **macOS 14 or newer**, Apple silicon (Intel Macs should work but are not tested yet), 8 GB of memory or more (Berlina's virtual machine takes half, up to 8 GB) and 20 GB free in your home folder.
- **[Homebrew](https://brew.sh).** If it is missing, the installer offers to install it (it asks for your Mac's
  password). Berlina adds Homebrew's `bash`, `openssl@3`, `colima`, `docker` and `docker-compose`.
- **A Mac that is always on and logged in.** Berlina runs while your user is logged in and starts by itself when you
  log in. In System Settings:
  - *Energy* (or *Battery > Options*): **Prevent automatic sleeping** and **Start up automatically after a power failure**;
  - *Users & Groups*: **Automatically log in as** your user. FileVault doesn't allow it: with FileVault on, someone has to
    unlock the Mac after every restart.
  The installer checks these and tells you what is missing.
- **Ports 80 and 443 free** (no other web server on the Mac).
- **Your drives** connected, under `/Volumes/<name>`. External disks you choose as drives are shared with Berlina; when one
  isn't connected, Berlina shows it as "not connected" and waits up to 10 minutes for it after a restart.
- **DNS, how people reach it, mail, AI key, backups:** as on Ubuntu — see the first section of
  [Installing on Ubuntu](install-ubuntu.md#1-before-you-start). From the internet, your router forwards ports 80 and 443
  to the Mac.

## 2. Run the installer

```sh
curl -fsSL https://github.com/phycticio/berlina/releases/latest/download/install.sh | sh
```

It checks the release's signature, puts Berlina in `~/berlina`, links the `berlina` command into Homebrew's `bin` and
runs `berlina install`: the same checks and questions as on Ubuntu, plus a virtual machine for Docker (Colima, profile
`berlina`; it doesn't touch any other Docker or Colima you have). The first time this downloads about 1 GB.

Without questions: `… | sh -s -- --answers ~/answers.env` (see [answers.example.env](../answers.example.env); on a Mac
the files go in your home folder, e.g. `ADMIN_PASSWORD_FILE=/Users/you/admin.password`).

## 3. Then

Open `https://berlina.example.com` and follow [After the install](after-install.md). On a Mac the commands are the same
without `sudo`: `berlina status`, `berlina code`, `berlina backup`, `berlina doctor`…

**Keep the recovery kit** (`~/berlina-control/RECOVERY-KIT.txt`) away from the Mac: a password manager, or printed.

## Where things are

| | |
|---|---|
| `~/berlina` | the release's code and the files generated from the settings |
| `~/berlina-control/etc/berlina.yaml` | the settings; change them and run `berlina install` again |
| `~/berlina-control` | secrets, logs, status, backups (by default), the recovery kit |
| Colima profile `berlina` | Docker's virtual machine; Berlina's data lives in its disk (`colima list`) |
| `~/Library/LaunchAgents/berlina.*.plist` | start Colima at login, write the machine's status every 5 minutes, back up every night |

## Good to know

- Berlina's virtual machine sees your home folder and the drives you chose, nothing else of the Mac.
- Behind Colima's port forwarding, Berlina sees every visitor as coming from the virtual machine's own address, so its
  logs don't show visitors' real IP addresses.
- `berlina uninstall` stops Berlina and keeps its data; `berlina uninstall --purge` deletes the virtual machine with all
  of Berlina's data (your drives are never touched).
