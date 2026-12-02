# Ticket: read and write permissions for every app, granted per person

**Status:** to do. Written 2026-12-01.
**Asked for by the owner (2026-11-30):** "each app has its own permissions, all of them should have read and write permissions, and they can be added per user."
**First app done:** Converter (converter.mody.es), on 2026-11-30. It is the pattern to copy (see "Converter" in README.md).

## Today

- Groups are one fixed list in `app/server/users.ts`:
  `admins, family, charlie, jellyfin, navidrome, converter-read, converter-write`.
- `app/server/apps.ts` says which groups see each app in the launcher.
- Who gets in is decided separately, in `authelia/configuration.yml`:
  - `access_control` rules for forward-auth sites;
  - `authorization_policies` for the OIDC clients (Charlie, Immich, Jellyfin).
- The People page shows one checkbox per group.
- `family` is a bundle: every home app plus shared folders.
- `jellyfin`, `navidrome` and `charlie` are "can use this app" groups, with no read/write split.

These three places (groups, launcher, Authelia) are kept in sync by hand.

## Goal

1. Every app has two permissions: **read** and **write**.
2. An admin grants them per person on the People page, with one control per app: **None / Read / Write**. Write includes read.
3. Each app enforces them on the server, not just in the UI.
4. `admins` keep everything, with 2FA.

## Proposed design

### One source of truth in `apps.ts`

```ts
{ id: 'converter', name: 'Converter', url: 'https://converter.mody.es',
  access: { read: 'converter-read', write: 'converter-write' }, ... }
```

- `GROUPS` = `admins`, `family`, plus every app's read and write groups, generated from `APPS`. No more hand-kept list.
- The launcher shows an app to anyone holding its read or write group, or `admins`.
- Group names follow `<app>-read` / `<app>-write`.

### People page

- Replace the group checkboxes with a table: rows = apps, choice = None / Read / Write.
- Show `admins` and `family` separately, as "roles".
- `cli.ts set-groups` keeps working with raw group names. Add `cli.ts grant <user> <app> none|read|write`.

### Authelia rules

Today the rules are written by hand. Two options:

- **Simple:** keep hand-written rules, and add a test that fails if an app in `APPS` has no rule for its read and write groups.
- **Generated:** Berlina writes the rules into the config. More moving parts:
  - the config is a single-file bind mount;
  - a change needs `validate-config` and then a recreate of Authelia;
  - the recreate logs everyone out, because sessions are in memory.

**Recommendation:** start with the simple option (rules by hand plus the test).

## What read and write can mean in each app

Only apps we write ourselves can enforce exactly what we want. Third-party apps can enforce only what their own role model offers. **Each row needs the owner's decision.**

| App | How login works | Read could be | Write could be | Notes |
|---|---|---|---|---|
| Converter | forward-auth + `Remote-Groups` | view playlists and matches | import, pick, edit tags, download | **Done.** Authelia allows only GET/HEAD/OPTIONS for read, and the app checks the groups again. |
| Charlie | OIDC (`charlie` policy) | see agents and their output | start or stop agents, change things | Our app: it can read the `groups` claim and enforce this exactly. |
| Berlina Files | Berlina session | — | — | Already per folder ("can see" / "can change" on Sharing). Leave as is. |
| Jellyfin | OIDC + SSO plugin | watch | Jellyfin admin (libraries, users) | The plugin maps groups to **Roles** and **AdminRoles**. Jellyfin has no "write but not admin" level, so write = admin. Or decide there is no write. |
| Navidrome | forward-auth (reverse-proxy user header) | listen, own playlists | Navidrome admin, or upload to the music folder | Navidrome has no read-only users, and its admin flag isn't set from a header. Write probably means "can change the music folder" (Berlina Files). |
| Immich | OIDC | — | — | Every Immich user can upload, so there's no read-only level. The **role claim** can make someone admin: read = user, write = admin? |
| Uptime Kuma | forward-auth | the status page only | the dashboard | Kuma has one built-in user. Its dashboard uses websockets, so an HTTP-method rule can't split read from write. Read could be limited to `/status/*`. |
| NPM admin | its own login (no SSO) | — | — | Admins only. Probably stays that way. |
| Akaunting | its own login (no SSO) | — | — | Admins only, until it has SSO. |

## Migration

- `family` → read on every home app. Decide whether family also gets write on some apps, such as Immich uploads.
- `jellyfin` → `jellyfin-read`; `navidrome` → `navidrome-read`; `charlie` → `charlie-read` or `charlie-write` (decide).
- Keep the old groups working until every Authelia rule and OIDC policy uses the new names. Then remove them.
- People are logged out once, when Authelia is recreated.

## Steps

1. Agree on the table above, app by app.
2. Change `apps.ts` and `users.ts`: generate groups from `APPS`, and migrate the stored `groups_json`. Add the Authelia rule coverage test.
3. People page: None / Read / Write per app. Add `cli.ts grant`.
4. Authelia: rules and policies per app. Then `validate-config` and recreate (see the deploy notes in README.md).
5. Make each app enforce it (Charlie code, Jellyfin plugin roles, Immich role claim, Kuma path rule).
6. Update the README groups table.

## Before deploying

The server copy is sometimes edited directly, and `scripts/deploy.sh` rsyncs with `--delete`. Before deploying:

- diff local against `/Volumes/Extreme/berlina.mody.es` (`rsync -an --delete --itemize-changes` with the deploy's excludes);
- merge any server-only changes first.
