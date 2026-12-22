# Connected apps: what already runs on the server

Most servers already run things before Berlina arrives: a website, an app in its own Docker Compose project, a
program installed on the machine itself (Jellyfin on a Mac, say), a NAS down the hall. Berlina doesn't have to
install or run them to look after them. Describe each one in a file, and Berlina can tell how far it already looks
after it and what's missing.

**Today** Berlina uses the files for six things: `berlina apps check` (how far it looks after each app; it changes
nothing), its home page (each app's entry, below), Uptime Kuma (a monitor for each app), its sign-in (who may open
each app, below), its nightly copy (each app's data, below) and, with Berlina's own proxy (`proxy.type: caddy`),
the app's addresses (below).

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
# proxy:                              # how Berlina's Caddy publishes it (below); proxy: false leaves it alone
#   redirect_from: [old-music.example.com]   # addresses that send people on (301) to the first host
#   network: navidrome_net            # a Docker network the app is on; Caddy joins it…
#   address: 10.0.53.2                # …with this address, when the app trusts only that one
#   max_body: 25MB                    # the biggest upload (no limit by default)
#   stream: true                      # pass answers on as they come (live events)
#   allow: { methods: [GET, HEAD], paths: [/api/embed] }   # everything else is refused (405, 404)
#   headers: { X-Gate: { secret: music-gate } }            # a header with a secret value (below)
#   snippet: music.caddy              # Caddyfile lines of your own (below)
sign_in:
  mode: header                        # oidc ("Sign in with Berlina"), forward-auth (Berlina's login in front,
                                      # then the app's own), header (Berlina's login in front, the app trusts
                                      # Remote-User), own (only the app's login: a public site), none
  groups: [family]                    # who may open it (admins always may, with a second factor)
  two_factor: false                   # true: these groups need a second factor too
  public: [/rest/, /share/]           # paths that open without Berlina's login (forward-auth and header)
# read_groups: [music-read]           # forward-auth and header: groups that may only read (GET, HEAD, OPTIONS)
# client: navidrome                   # oidc: its client id in Berlina's sign-in (default: the app id)
# oidc:                               # oidc: the client Berlina's sign-in keeps for it (below)
#   name: Navidrome                   # shown on the sign-in page (default: the app's name)
#   redirect_uris: [/auth/callback]   # a path goes on each of its addresses; or full https:// addresses
#   scopes: [groups]                  # beyond openid, profile and email
#   token_endpoint_auth_method: client_secret_post   # or client_secret_basic, as the app sends its secret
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
# (all three go in Berlina's nightly copy: below)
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

The templates in the project:

| Template | What it is |
|---|---|
| `wordpress-bari` | A WordPress site of nginx, PHP-FPM, MariaDB and Redis (`<stack>_server`, `_app`, `_db`, `_redis`): public with WordPress's own login, not on the home page, the database dumped and the site's folder copied |
| `immich` | Immich with "Sign in with Berlina": client `immich`, the web login, Account settings and the phone app as return addresses |
| `jellyfin-sso` | Jellyfin with the SSO-Auth plugin, provider `berlina`: client `jellyfin`, the plugin's two return addresses on each address, and the `groups` scope |
| `librechat` | LibreChat run on its own with "Sign in with Berlina": client `librechat`, `/oauth/openid/callback` on each address |

## Berlina's login

`berlina install` writes who may open each app into Berlina's sign-in (Authelia), from `sign_in`:

- **forward-auth and header:** rules on the app's addresses. Its `public` paths open to anyone; admins need a
  second factor; `groups` need one factor (two with `two_factor: true`); `read_groups` the same, but only to read.
  Anyone else is refused. The addresses must be on one of the sign-in domains (`site.sign_in` in `berlina.yaml`):
  the login's cookie only works inside its domain.
- **oidc with `sign_in.oidc`:** a policy with the same people and a client for the app. Its secret is made by the
  install: the app gets the plain one from `<secrets>/<client>/oidc-client-<client>.secret`, the sign-in only a
  digest. Without `sign_in.oidc` the file adds nothing, and the client must come from `berlina.yaml` or a module.

`sso:` in `berlina.yaml` can still add rules, policies and clients of its own. It comes first and wins: an address,
client or policy it names leaves the file's out, and the install says so (`note:`). A Berlina module with a client or
policy of the same name stops the install, since only one of them can sign people in.

Changing who may open an app restarts the sign-in when you run `sudo berlina install`: it keeps sessions in memory,
so everyone signs in again on the apps behind Berlina's login (the apps with "Sign in with Berlina" keep their own).

## Published by Berlina's proxy

With `proxy.type: caddy` in `berlina.yaml`, `berlina install` gives each app with `hosts` a site in Berlina's Caddy:
its addresses go to `upstream`, with a certificate for each. With `sign_in.mode` forward-auth or header, Caddy asks
Berlina's sign-in first (the rules above), and the app gets `Remote-User`, `Remote-Groups`, `Remote-Email` and
`Remote-Name` from that answer only: whatever a visitor sends under those names is removed, on public paths too.

- **Its network.** Caddy reaches an app in a container through a Docker network the app is on: name it in
  `proxy.network` (it must exist; its own project makes it). An app that trusts a fixed address (Navidrome's
  `ND_REVERSEPROXYWHITELIST`, say) gets it with `proxy.address`. A program on the machine itself is
  `host.docker.internal:<port>`.
- **A whole domain** (`*.example.com` in `hosts`) needs a certificate from a DNS record: `proxy.dns: cloudflare`
  in `berlina.yaml` and the provider's API token (DNS edit on those zones only) in
  `<secrets>/caddy/cloudflare.token`. The same lets Caddy get every certificate before the domain points at it.
- **A visitor's real address** behind Cloudflare: `proxy.trusted_proxies: cloudflare`. Without it Caddy sees
  Cloudflare's addresses, and the sign-in's ban after failed attempts would land on everyone.
- **Secret headers:** `proxy.headers` take their value from `<secrets>/proxy/<name>`, a file you make
  (`chmod 600`). The value never goes into the settings or the Caddyfile.
- **Snippets:** for what the keys can't say, `proxy.snippet` names a file in `caddy.d/` next to `berlina.yaml`.
  Its lines go inside the site, after the login and before the app (`handle` blocks, `respond`, `request_body`…).
  Caddy reads it as written: keep it small, and check it with `berlina apps check` and the site itself.
- **Logs:** each site writes its access log (JSON, two weeks) where Berlina's Sites page reads it.

An address can belong to only one app, Berlina's own addresses to none. Berlina's look on the sign-in pages comes
with Caddy too.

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

## In the nightly copy

With Berlina's backups set up (`backup.repository` in `berlina.yaml`, [maintenance](maintenance.md)), each app's
`backup:` goes in the nightly copy, after Berlina's own, as a snapshot of its own (tagged `app:<id>`), kept like the
rest (7 daily, 4 weekly, 12 monthly):

- `dumps`: the command runs inside the running container (`docker exec`, with that container's environment, so
  `$POSTGRES_USER` and the like work) and its output is the copy. Use the database's own dump tool: copying a
  database's files while it runs can give a copy that doesn't open.
- `volumes` and `paths`: read as they are, mounted read-only. Nothing of the app is stopped or changed.

Apps with `backup: false`, and apps a Berlina module runs (its own backup has them), are left out. A missing volume
or folder, a stopped container or a dump that fails makes that app's copy *partial*: the rest is still copied,
`berlina backup` says what's wrong, Uptime Kuma's backups monitor turns red, and `berlina apps check` shows it until
a copy works. `berlina apps check` counts a copy that worked in the last two days.

On a Mac, Docker only sees the folders Colima shares (your home folder, and the disks given to it at install): a
folder outside them is reported as "not visible to Docker" rather than copied empty.

To get a copy back, into an empty folder (Berlina never touches the app itself):

```sh
sudo berlina apps backups navidrome                    # its copies
sudo berlina apps restore navidrome /srv/restore       # the latest; --snapshot ID for another
```

The folder then holds `dumps/` (each dump file), `volumes/<volume>/` and `paths/<the folder's own path>/`. Putting
them back is the app's business, with the app stopped: load the dump with the database's own tool (for example
`docker exec -i example_db psql -U postgres < /srv/restore/dumps/example.sql`), copy a volume back with
`docker run --rm -v navidrome_db:/dst -v /srv/restore/volumes/navidrome_db:/src alpine cp -a /src/. /dst/`, and
copy folders back with `cp -a` or `rsync -a`.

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
