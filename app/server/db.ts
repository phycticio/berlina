import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';

const MIGRATIONS: string[] = [
  `CREATE TABLE users (
     username      TEXT PRIMARY KEY,
     display_name  TEXT NOT NULL,
     email         TEXT NOT NULL,
     groups_json   TEXT NOT NULL DEFAULT '[]',
     password_hash TEXT NOT NULL,
     disabled      INTEGER NOT NULL DEFAULT 0,
     created_at    TEXT NOT NULL,
     updated_at    TEXT NOT NULL
   );
   CREATE TABLE sessions (
     id           TEXT PRIMARY KEY,           -- sha256 of the cookie value
     username     TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
     csrf         TEXT NOT NULL,
     amr          TEXT NOT NULL DEFAULT '[]',
     ip           TEXT,
     user_agent   TEXT,
     created_at   INTEGER NOT NULL,
     last_seen_at INTEGER NOT NULL,
     expires_at   INTEGER NOT NULL
   );
   CREATE INDEX sessions_username ON sessions(username);
   CREATE TABLE login_states (
     state      TEXT PRIMARY KEY,
     verifier   TEXT NOT NULL,
     nonce      TEXT NOT NULL,
     next       TEXT NOT NULL,
     expires_at INTEGER NOT NULL
   );
   CREATE TABLE audit (
     id      INTEGER PRIMARY KEY AUTOINCREMENT,
     at      TEXT NOT NULL,
     actor   TEXT,
     ip      TEXT,
     action  TEXT NOT NULL,
     target  TEXT,
     ok      INTEGER NOT NULL,
     details TEXT
   );
   CREATE INDEX audit_at ON audit(at);`,
  // Files (phase 4)
  `ALTER TABLE users ADD COLUMN elements_name TEXT;   -- the person's name in Charlie's Elements policy.json
   CREATE TABLE folder_rules (                        -- who can see (read) or change (write) a folder; subject '*' = everyone
     root       TEXT NOT NULL,
     path       TEXT NOT NULL,
     subject    TEXT NOT NULL,
     access     TEXT NOT NULL CHECK (access IN ('read', 'write')),
     updated_by TEXT,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (root, path, subject)
   );
   CREATE TRIGGER users_delete_folder_rules AFTER DELETE ON users BEGIN
     DELETE FROM folder_rules WHERE subject = old.username;
   END;
   CREATE TABLE trash (
     id         TEXT PRIMARY KEY,
     root       TEXT NOT NULL,
     original   TEXT NOT NULL,
     is_dir     INTEGER NOT NULL,
     size       INTEGER,
     deleted_by TEXT NOT NULL,
     deleted_at INTEGER NOT NULL
   );
   CREATE INDEX trash_deleted_at ON trash(deleted_at);
   CREATE TABLE uploads (
     id         TEXT PRIMARY KEY,
     username   TEXT NOT NULL,
     root       TEXT NOT NULL,
     dir        TEXT NOT NULL,
     rel        TEXT NOT NULL,   -- path below dir: the file name, or sub/folders/name for a folder upload
     length     INTEGER NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );`,
  // Share links (shares.ts): virtual folders of references to files and folders, opened without an account.
  `CREATE TABLE shares (
     id             TEXT PRIMARY KEY,           -- shown to the owner and in the activity log
     token          TEXT NOT NULL UNIQUE,       -- the secret part of the link; a new link replaces it
     owner          TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
     title          TEXT NOT NULL,
     message        TEXT NOT NULL DEFAULT '',
     password_hash  TEXT,                       -- argon2id; NULL = no password
     expires_at     INTEGER NOT NULL,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER NOT NULL,
     opens          INTEGER NOT NULL DEFAULT 0,
     downloads      INTEGER NOT NULL DEFAULT 0,
     last_opened_at INTEGER
   );
   CREATE INDEX shares_owner ON shares(owner);
   CREATE TABLE share_items (                   -- references only: the files stay where they are
     id       INTEGER PRIMARY KEY AUTOINCREMENT,
     share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
     root     TEXT NOT NULL,
     path     TEXT NOT NULL,
     is_dir   INTEGER NOT NULL,
     added_at INTEGER NOT NULL,
     UNIQUE (share_id, root, path)
   );
   CREATE TABLE share_unlocks (                 -- browsers that gave a link's password
     id         TEXT PRIMARY KEY,               -- sha256 of the cookie value
     share_id   TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
     expires_at INTEGER NOT NULL
   );
   CREATE INDEX share_unlocks_share ON share_unlocks(share_id);
   CREATE TABLE share_emails (
     id       INTEGER PRIMARY KEY AUTOINCREMENT,
     share_id TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
     email    TEXT NOT NULL,
     sent_by  TEXT NOT NULL,
     sent_at  INTEGER NOT NULL,
     ok       INTEGER NOT NULL,
     error    TEXT
   );
   CREATE INDEX share_emails_sent ON share_emails(sent_by, sent_at);`,
  // 2026-12-04: long sessions with a step-up for risky admin actions
  `ALTER TABLE sessions ADD COLUMN auth_at INTEGER;          -- when the person last signed in at the login service
   ALTER TABLE login_states ADD COLUMN reauth INTEGER NOT NULL DEFAULT 0;  -- 1 = the login service must ask again
   UPDATE sessions SET expires_at = created_at + 315360000000;               -- open sessions get the new, long life`,
  // 2026-12-05: bookmarks (bookmarks.ts), private to their owner unless shared with everyone
  `CREATE TABLE bookmarks (
     id          TEXT PRIMARY KEY,
     owner       TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
     title       TEXT NOT NULL,
     url         TEXT NOT NULL,                 -- http(s) only
     description TEXT NOT NULL DEFAULT '',
     shared      INTEGER NOT NULL DEFAULT 0,    -- 1 = everyone sees it
     icon        BLOB,                          -- 64x64 PNG made by Berlina from the site's favicon; NULL = a letter
     created_at  INTEGER NOT NULL,
     updated_at  INTEGER NOT NULL
   );
   CREATE INDEX bookmarks_owner ON bookmarks(owner);
   CREATE INDEX bookmarks_shared ON bookmarks(shared) WHERE shared = 1;`,
  // 2026-12-10: install requests from Charlie's market (market.ts), a copy of each whether or not it was emailed
  `CREATE TABLE leads (
     id        TEXT PRIMARY KEY,
     at        INTEGER NOT NULL,
     email     TEXT NOT NULL,              -- who asked (their Charlie account, signed in through Berlina)
     name      TEXT NOT NULL DEFAULT '',
     apps_json TEXT NOT NULL,              -- catalog app ids
     note      TEXT NOT NULL DEFAULT '',
     phone     TEXT,
     sent_to   TEXT,                       -- the consultant's addresses, or NULL when not emailed
     sent_ok   INTEGER                     -- 1 sent, 0 failed, NULL not set up
   );
   CREATE INDEX leads_email_at ON leads(email, at);`,
];

export function openDb(path = config.dbPath): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return db;
}

let shared: DatabaseSync | undefined;
export function db(): DatabaseSync {
  shared ??= openDb();
  return shared;
}
/** Tests use an in-memory database. */
export function useDb(instance: DatabaseSync): void {
  shared = instance;
}
