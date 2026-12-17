# Berlina: staying signed in, music apps, and Files polish

Written on 2026-12-04 from five requests made the same day:

1. Sessions end too often.
2. Face ID or a fingerprint should be enough to sign in on a phone.
3. Cassette (iOS) and Supersonic (desktop) can't use Navidrome.
4. The Files page looks off on desktop.
5. Drag to select several files, on every device.

The work is split into six parts, A to F, done in that order. Part A is urgent.

## Status (2026-12-04)

The owner approved the proposals on 2026-12-04: 90-day sliding sessions, and a confirmation after 12 hours for
risky admin actions.

| Part | State |
|---|---|
| A. Navidrome | **Done and live.** `scripts/fix-navidrome-db.sh`. |
| B. Music app passwords | **Built and tested** (`server/music.ts`, Account → Music apps, People → Music password). Waits for `scripts/navidrome-app-passwords.sh` and a deploy. |
| C. Long sessions + step-up | **Built and tested.** Waits for a deploy. |
| D. Face ID / passkeys | **Built.** Waits for a deploy and `scripts/auth-theme.sh`, then a test on an iPhone. |
| E. Files on desktop | **Built.** Checked in headless Chrome at 1280 px, light and dark. |
| F. Drag to select | **Built.** Checked with mouse and touch in headless Chrome. |

### Where the build differs from the plan

**A. Navidrome**
- Kuma did alert, on 2026-12-03 at 09:00 UTC, with one Telegram message. It doesn't repeat while something stays down.
- Navidrome 0.64 ignores `ND_DBPATH` in the environment, so the path is set in `navidrome.toml`.
- The repair also had to put back the `library` row.

**C. Long sessions + step-up**
- Share links don't ask for confirmation. Only the admin-only actions do: containers, images, people, app access, folder access, deleting for good, and login codes.

**D. Face ID / passkeys**
- Berlina can't read whether someone has a passkey. The phone note goes by how this login was made instead (Authelia's `amr`).

**E. Files on desktop**
- Trash and Sharing stayed in the title row.

## What was found (2026-12-04)

### Music apps

- **The problem isn't Berlina's login. Navidrome is down.**
  - `navidrome-navidrome-1` has been restarting in a loop since about 2026-12-03 10:00 UTC. That is more than 1,470 restarts.
  - Navidrome stops at startup with `database disk image is malformed` (SQLite code 11).
  - Its web UI and the Subsonic API are both down.
- **Cassette does get past the login.** In NPM's log, Cassette's `/rest/stream.view` and `/rest/getCoverArt.view` calls get **502**, which means NPM can't reach Navidrome. They don't get a redirect to the login page. `/rest/` and `/share/` skip Authelia as designed.
- **This is the second time.** `~/web/navidrome/corrupt-20261130/` holds a repair from 2026-11-30 made with `.recover`. The current `navidrome.db` is that repaired file, and it broke again three days later.
- **A copy can be repaired.**
  - Checking a copy fails at page 17.
  - `sqlite3 .recover` on the copy gives a clean database. `integrity_check` is ok, with all 3,642 songs and all 5 users.
  - The live files were not touched.
- **Likely cause:** SQLite in WAL mode on a bind mount from macOS. The `./data` bind mount goes from macOS through Colima's virtiofs. SQLite's shared-memory and sync behaviour is not reliable on that kind of mount, and Navidrome was killed or recreated several times while it was writing: the memory pass on 2026-12-03 and earlier Colima restarts. This is likely, not proven.
- **Other things to clean up:**
  - The crontab has `0/30 * * * * ~/web/navidrome/restart`. That script calls `/usr/local/bin/docker-compose`, which no longer exists, so it fails every 30 minutes (2,676 lines in `restart.log`).
  - It is harmless now. If someone fixed the binary path, though, it would force-recreate Navidrome every 30 minutes, which is the very thing that damages the database.
  - Navidrome's own backups are off ("Periodic backup is DISABLED").
- **Logins after the repair:** people whose Navidrome account was created by the Berlina header login (`ND_EXTAUTH_*`) got a random password that nobody knows. They can't type a password into a Subsonic app. `javo` keeps the password of the old `javotroya` account.

### Sessions

- **Berlina:** its own session lasts at most **12 hours** and ends after **2 hours idle** (`server/config.ts`, `session.idleMs` / `absoluteMs`).
- **Authelia:**
  - `inactivity: 2h`, `expiration: 12h`, `remember_me: 1M`.
  - "Remember me" is an unticked checkbox. Without it, the login ends after 2 hours idle.
- **The result:** someone who opens Berlina once a day logs in again almost every time. Admins also enter their second factor every time.

### Face ID / fingerprint

- **Passkeys are already switched on** (`webauthn.enable_passkey_login: true` in Authelia 4.39). The sign-in page already has a "Sign in with a passkey" button, styled by our theme.
- On an iPhone or Android phone, a passkey **is** Face ID or the fingerprint.
- **What's missing is getting people to add one.**
  - Today that means going to Account → the login service's settings page → confirming a code sent by email → registering a passkey.
  - Nobody is guided through it, and Mariana probably doesn't know it exists.

### Files on desktop (seen at 1280 px)

- **Toolbar:** "Refresh" drops onto a second line by itself. The toolbar mixes the main action, secondary actions, the filter box and the List/Grid switch, with no grouping.
- **Breadcrumb:** "Movies/ Shoot" is small, has an uneven slash, and doesn't look like a path.
- **Selection bar:** it appears **above** the table and pushes the whole list down when the first item is ticked.
- **Row actions:** there are none on hover (download, share, ⋯). Every action needs a tick first.
- **Checkboxes and columns:** the checkboxes are the browser's 13 px default. The Size and Changed columns are narrow and right-aligned in an uneven way.
- **Drive tabs:** "Trash" and "Sharing" sit far from the drive tabs, which look like cards rather than tabs.

## Plan

### A. Navidrome back up, and keep it from breaking again (urgent, about 1 hour)

1. Stop Navidrome. Copy the whole `data/` folder to `data.corrupt-20261204/`.
2. Run `sqlite3 .recover` into a new file, check it with `integrity_check`, and count songs, users and playlists against the copy.
3. **Move the database off the macOS bind mount.**
   - The database goes to a Docker named volume, `navidrome_db`, which lives on the VM's own disk.
   - `ND_DATAFOLDER` keeps pointing at it. Music stays a read-only bind mount.
   - Artwork and cache can stay on the bind mount, or move too.
4. **Turn on Navidrome's backups:**
   - `ND_BACKUP_PATH=/backup`, a bind mount to `~/web/navidrome/backup` (a plain file copy is fine there).
   - `ND_BACKUP_SCHEDULE=0 4 * * *`.
   - `ND_BACKUP_COUNT=7`.
5. **Remove the broken cron line** and the `restart` script. Keep a `.before-…` backup.
6. **Find out why Kuma didn't wake anyone up.**
   - The Music monitor checks `/rest/ping.view` and should have been red for a day.
7. **Check that it works:**
   - The web UI through Berlina.
   - `/rest/ping.view` with a real user.
   - Cassette on the iPhone.
   - Supersonic.

Who runs what: the auto-mode classifier stops me from recreating containers, so the owner runs the script with `!`.
Undo: put `data.corrupt-20261204/` back and restore the old `compose.yml`.

### B. Music app passwords (about half a day)

Subsonic apps send a username and password in every request. They can't do Berlina's login, so each person needs a
**music app password**.

1. Berlina → Account gets a **Music apps** card, shown to people in `family`, `navidrome` or `admins`.
   - It shows the server address (`https://music.mody.cloud`) and the username.
   - A "New password" button makes a random password, sets it in Navidrome, and shows it **once**, with a copy button.
2. **Setting the password:**
   - Berlina sets it through Navidrome's own API (`/api/user/<id>`), signed in as a dedicated Navidrome admin account whose password is a file in `<control_dir>/secrets/navidrome/`.
   - It goes over the internal network, never through the public host.
3. The audit log records `music.password-reset`, never the password itself.
4. A short "How to connect" section with screenshots for Cassette and Supersonic: server, username, password, "use legacy auth" off.
5. When someone is disabled in Berlina, their Navidrome password is also replaced with a random one, so their phone app stops working too.

### C. Stay signed in until you log out (about 1 day)

1. **Berlina session:**
   - Sliding, for **90 days** of inactivity, with no fixed end. Each use moves the end forward.
   - The cookie becomes persistent with the same lifetime.
   - It still ends at once on **Log out**, when the person is disabled, when their password changes, or when an admin ends it.
2. **Authelia:**
   - `remember_me: 1y`.
   - The theme ticks "Remember me" by default on the sign-in page. This needs a small script next to `theme.css`, served the same way.
   - If that can't be done safely, the sign-in page says to tick it instead.
3. **Admins keep the second factor without being asked all the time.**
   - The session is still long.
   - The risky actions ask for Face ID or a code again if the last check was more than 12 hours ago:
     - deleting for good
     - stopping, restarting or removing a container
     - managing people
     - creating or extending share links
   - This uses an OIDC `prompt=login` step-up through Authelia (not `max_age=0`, which Authelia 4.39 treats as "always ask again": the confirm page looped until 2026-12-17), so nothing new is built for second factors.
4. Account → **Your sessions**: device (from the user agent), last seen, and "End". Plus "Log out on every device".
5. **Tests:**
   - An idle session survives 3 hours and is gone after 90 days.
   - Disabling someone and logging out still end it at once.
   - A step-up is asked for, and is honoured.

### D. Face ID / fingerprint sign-in (about half a day, after C)

Passkeys already work in Authelia, so this is about setup and guidance.

1. **Account → Face ID and fingerprint:**
   - It says in one sentence what a passkey is.
   - A button opens the login service's passkey page and comes back afterwards.
   - It shows whether the person has a passkey already, if Authelia's API allows reading that.
2. **After a password login on a phone, if the person has no passkey:**
   - One banner: "Sign in faster with Face ID next time". It can be dismissed and is remembered on the device.
3. **On the sign-in page:**
   - On phones, "Sign in with a passkey" becomes the first button.
   - The password form stays as the fallback.
4. **Test the whole path on an iPhone** (Safari and the home-screen app) **and on a Mac with Touch ID:**
   - The email code arrives through Brevo.
   - The passkey registers.
   - Sign-in works without a password.
   - For admins, a passkey also counts as the second factor.

A home-screen app on iOS keeps its own cookies apart from Safari, so it signs in once on its own. After C it stays
signed in.

### E. Files on desktop (about 1 day)

1. **Header:**
   - The drive tabs become real tabs: one row, the active one underlined.
   - Trash and Sharing move to the right of that row.
   - Below it, a breadcrumb with spaced `/` or `›` separators, each part clickable, and the last part bold.
2. **Toolbar:**
   - One row: the main action (Upload ▾ with files and folder), New ▾ (folder and text file), then a growing filter box, then Refresh as an icon, then the List/Grid switch.
   - Nothing wraps at 1024 px and above.
3. **Selection:**
   - The bar **replaces the toolbar** while something is chosen, as in Google Drive. The list no longer jumps.
   - It shows "N selected · size", the actions, and ✕.
4. **Rows:**
   - On hover, quick actions appear at the end of the row: Download, Share, ⋯ (Rename, Copy or move, Delete).
   - The name column is not clipped by the actions.
   - The checkbox becomes the same custom check as on phones, at 18 px, and shows on hover or when anything is chosen.
5. **Keyboard:**
   - ↑/↓ move.
   - Space ticks.
   - Enter opens.
   - Ctrl/⌘+A selects all.
   - Esc clears.
   - Delete asks before deleting.
   - Shift+click ticks a range.
6. **Check it:**
   - Screenshots at 1024, 1280 and 1600 px, in light and dark, in list and grid.
   - The phone layout from 2026-12-03 must not change.

### F. Drag to select, on every device (about 1 day, after E)

| Device | How it starts | How it works |
|---|---|---|
| Mouse | Press on a row's check, or press on empty space beside the list | Rows the pointer passes over **take the state of the first one**. If it ticked the first, it ticks the rest; if it unticked, it unticks. A box drawn from empty space selects what it covers (list and grid). |
| Touch (selection mode) | Put a finger on a check circle and slide | It ticks or unticks every item it passes, like Google Photos. The circles use `touch-action: none` so this doesn't scroll the page; the rest of the row still scrolls normally. |
| Both | Drag near the top or bottom edge | The list scrolls on its own, faster the closer to the edge. |

1. **Hooks:**
   - `useDragSelect` uses Pointer Events: `setPointerCapture`, then `elementFromPoint` while the pointer moves, so it works in the list and the grid.
   - It adds a light vibration on touch at each new item.
2. **Range rule:**
   - It keeps a **range**, from where it started to where the pointer is now, not a trail.
   - Going back over items puts them back as they were, the way Finder does.
3. **Clicks:** a click without dragging behaves as now.
4. **Tests:**
   - The browser harness from 2026-12-03 (phone and desktop): drag across 5 rows, go back 2, and check that 3 stay chosen.
   - It must not scroll while dragging on the circles, and must scroll when swiping on a name.

## Order

`A` now (music is down) → `B` → `C` → `D` → `E` → `F`.

- B needs A.
- D is only worth doing once C keeps people signed in.
- F builds on E's selection bar.

Each part is deployed and checked before the next one starts.

## Decisions for the owner

| # | Question | Proposal |
|---|---|---|
| 1 | How long a session stays open without use | 90 days, renewed each time it's used. |
| 2 | Admins and risky actions | A long session, but Face ID or a code again for the risky actions after 12 hours. |
| 3 | Navidrome's database | Move it to a Docker volume. Keep a nightly copy on the Mac, 7 days kept. |
| 4 | Music app passwords | Each person makes their own in Account. An admin can make one for someone on the People page. |
