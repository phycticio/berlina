# Connected apps: what already runs on the server

Most servers already run things before Berlina arrives: a website, an app in its own Docker Compose project, a
program installed on the machine itself (Jellyfin on a Mac, say), a NAS down the hall. Berlina doesn't have to
install or run them to look after them. Describe each one in a file, and Berlina can tell how far it already looks
after it and what's missing.

**Today** Berlina uses the files for three things: `berlina apps check` (how far it looks after each app; it changes
nothing), its home page (each app's entry, below) and Uptime Kuma (a monitor for each app). Next, the same files
will put its login in front, copy the apps every night and publish them through its own proxy (PLAN-product.md,
phase 11).

## Where the files go

One file per app, named after it (`<id>.yaml`: lowercase letters, digits and `-`), in `apps.d/` next to
`berlina.yaml`:

| | |
|---|---|
| Ubuntu | `/etc/berlina/apps.d/` |
| Mac | `~/berlina-control/etc/apps.d/` |
| A project edited on another machine (like home.local) | `apps.d/` next to its `berlina.yaml` (not in git) |

## Levels

Each level includes the ones before it:

| Level | Name | What it means |
|---|---|---|
| 1 | Link | It's on Berlina's home page for its groups |
| 2 | Published | The proxy sends its addresses to it, and they answer |
| 3 | Watched | It answers now (its health check, its containers running) and Uptime Kuma checks it |
| 4 | Protected and copied | Berlina's login is in front as the file says, and Berlina's nightly copy has its data |
| 5 | Managed | A Berlina module installs and updates it ([apps](apps.md)) |

A step that doesn't apply counts as done: an app with no address needs no route and no home-page link.

## An app's file

```yaml
name: Navidrome                       # required
description: Music library and playlists
catalog: navidrome                    # its entry in Berlina's catalog, if it has one
# module: navidrome                   # the Berlina module that could run it instead (level 5), when there is one
runs: compose                         # compose (its own Compose project), host (a program on the machine),
                                      # or external (another machine)
project: /srv/navidrome               # where its files are
compose_project: navidrome            # which containers are its own: a whole Compose project…
containers: [navidrome-navidrome-1]   # …and/or containers by name (two apps may share one, like a database)
upstream: navidrome-navidrome-1:4533  # where the proxy sends people: host:port or http(s)://host:port
hosts: [music.example.com]            # its addresses (*.example.com for a whole domain)
sign_in:
  mode: header                        # oidc ("Sign in with Berlina"), forward-auth (Berlina's login in front,
                                      # then the app's own), header (Berlina's login in front, the app trusts
                                      # Remote-User), own (only the app's login: a public site), none
  groups: [family]                    # who may open it (admins always may)
  two_factor: false
  public: [/rest/, /share/]           # paths that open without Berlina's login (forward-auth and header)
  client: navidrome                   # oidc: its client id in Berlina's sign-in, when it isn't found by address
launcher:                             # on Berlina's home page; by default its name and first address.
  description: Music                  # launcher: false keeps it off (clients' websites, say)
  order: 2                            # lower comes first (default 100; berlina.yaml's entries count as 100)
# name, url, groups (who sees it), sso (opens with Berlina's login), same_tab (uses Berlina's sidebar) too
health: /ping                         # checked on the upstream, sent with the app's first address as Host;
                                      # or { path: /, expect: [403] } when another answer means it's up
monitor: { url: "https://music.example.com/rest/ping.view" }   # Uptime Kuma's check (below); monitor: false: none
backup:
  volumes: [navidrome_db]             # Docker volumes
  paths: [/srv/navidrome/data]        # folders
  dumps:                              # a command run inside a container whose output is the copy
    - { container: example_db, command: pg_dumpall -U postgres, file: example.sql }
  own: its own nightly job            # how it's copied today outside Berlina (information only)
# backup: false                       # nothing worth copying (a cache, a tool that keeps nothing)
charlie:                              # what it adds to Charlie, if anything (information for now)
  mcp: [{ name: music, url: http://music-mcp:8080/mcp }]
  agents: [Music]
notes: anything worth knowing
```

Wrong or unknown keys are reported with the file and the field; that file is left out and the others are still read.
Two files can't claim the same address. More examples: `connect/examples/`.

## Templates: many apps of one shape

When several apps look the same (ten WordPress sites on one stack), put the shape in `connect/templates/<name>.yaml`
and let each app's file say only what differs. A template's `vars` lists the values each app gives (`null` = must
give one); `${name}` uses them anywhere, as do `${id}`, `${name}`, `${host}` (the first address) and `${project}`.
An app's file can change anything the template says: mappings merge, lists and the rest are replaced.

```yaml
template: wordpress-bari              # connect/templates/wordpress-bari.yaml
name: Example shop
project: /srv/shop.example.com
hosts: [shop.example.com, www.shop.example.com]
vars: { stack: shop, compose_project: shopexamplecom }
```

`wordpress-bari` is a WordPress site of nginx, PHP-FPM, MariaDB and Redis (`<stack>_server`, `_app`, `_db`, `_redis`):
public with WordPress's own login, not on the home page, the database dumped and the site's folder copied.

## On the home page

Each app with a `launcher` (the default) gets an entry on Berlina's home page, for the groups it names, after
`berlina.yaml`'s own `launcher:` list. An app listed in both shows once, as `berlina.yaml` says. After changing a
file, run `sudo berlina install` again (it renders the settings; a file with a mistake stops it before anything
changes, like a mistake in `berlina.yaml`).

## In Uptime Kuma

Each app gets a monitor named after it. By default it checks the app's first address plus its health path, from the
internet side: `https://music.example.com/ping`. Kuma follows no redirects, so that only works when the path opens
without Berlina's login: apps with their own login (`own`, `none`), OIDC apps, and paths under `sign_in.public`.
For the others, give `monitor.url` (a public path, or an address Kuma reaches inside the server, such as
`http://music:4533/ping`) or `monitor: false`. `monitor.expect` lists the answers that mean it's up (by default
`health.expect`, else 200 to 299), `monitor.name` another name.

- **With Berlina's Kuma module**, `berlina install` adds the monitors with Berlina's own (Berlina, sign-in, backups).
- **With a Kuma Berlina doesn't run**, say where it answers in `berlina.yaml`, then add them with
  `sudo berlina apps kuma` (`--dry-run` first lists what it would add):

  ```yaml
  kuma:
    network: kuma_net             # a Docker network where Kuma answers
    url: http://uptime-kuma:3001  # its address on that network
  ```

  Kuma's own login must be off, with Berlina's login in front of it (a Kuma that asks for its password is
  refused). New monitors get the alerts Kuma gives new monitors.

Either way a monitor is only added: Kuma's monitors with the same name or address are left as they are, and none is
ever changed or removed, so monitors made by hand stay. `berlina apps check` says which apps still lack one.

## berlina apps check

```sh
sudo berlina apps check            # on the server (on a Mac without sudo)
sudo berlina apps check --json     # the same for a script
sudo berlina apps check --all      # also "no module yet" for each app
```

It prints each app with its level and what holds it back, then how many of the running containers Berlina knows
(its own and the apps'), the running ones no file describes and the proxy's addresses no file claims. It also lists,
for information, stopped containers no file claims (a stack switched off on purpose) and what else Uptime Kuma
watches: Kuma may check anything, in Berlina or outside it. It exits 1 when a file has a problem.

What it reads, all without changing anything: the containers (`docker ps`, `docker inspect`), the proxy's routes
(Caddy's from Berlina's own Caddyfile; Nginx Proxy Manager's from its configuration files), Uptime Kuma's monitors
(its database, read-only; addresses without their query), Berlina's sign-in rules, and answers from each app:
its health path on the upstream, and each address through the proxy on the machine itself (never out to the
internet). It never prints environment values or secrets.

Where the project is edited on another machine, run it there: `node scripts/apps-check.mjs` reaches the server
over ssh (`server.ssh` in `berlina.yaml`) and reads Berlina's sign-in rules from the generated files next to it.
